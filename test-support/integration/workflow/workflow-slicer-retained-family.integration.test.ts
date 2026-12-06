import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { join } from "node:path";
import { readFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { projects } from "@runwield/projects";
import { addEntry, listEntries } from "@runwield/project-runtime/test-fixtures";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { resolvePlanWithPrimaryRecovery } from "@runwield/plans/checkout-plan-resolution";
import { injectFrontMatter, parsePlanFrontMatter } from "@runwield/plans/format";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { createSlicerFinalizeTool, runSlicerAgent } from "@runwield/session-runtime/slicer";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import {
    checkoutFixture,
    saveEpic,
    createSessionFixture,
    childDescriptor,
    executeFinalizeTool,
} from "./workflow-slicer-test-fixture.ts";

test("Slicer keeps a target-only started child authoritative and avoids a duplicate", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        const epic = await saveEpic(root, "ready_for_decomposition");
        const epicMarkdown = await readFile(epic, "utf8");
        await git(root, ["switch", "-c", "feature-base"]);
        await seedPlan(root, "epic-a/99-working", "# Published child", {
            classification: "PLANNED_CHANGE",
            planId: "target-working",
            parentPlan: "epic-a",
            status: "implemented",
            targetBranch: "feature-base",
        });
        await git(root, ["add", "docs/plans"]);
        await git(root, ["commit", "-m", "Publish child fixture"]);
        await git(root, ["switch", "-"]);
        await saveEpic(root, "ready_for_decomposition");
        await fsWriteFile(epic, epicMarkdown);
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const rejected = await executeFinalizeTool(tool, {
            confirmation: "Finalize",
            children: [childDescriptor("Working")],
        });
        assertStringIncludes(rejected.details.error, "non-draft child");
        const documents = checkoutPlanDocuments.open(root);
        assertEquals(await documents.load("epic-a/working"), null);
        const retried = await executeFinalizeTool(tool, { confirmation: "Finalize saved children" });
        assertEquals(retried.details.children, ["epic-a/99-working"]);
        assertStringIncludes(
            await git(root, ["show", "feature-base:docs/plans/epic-a/99-working.md"]),
            "# Published child",
        );
    });
});

test("Slicer uses the registered child status when the primary copy is a stale draft", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        await seedPlan(root, "epic-a/working", "# Stale primary draft", {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "registered-working",
            status: "draft",
        });
        const worktree = join(root, "registered-checkout");
        const baseCommit = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["worktree", "add", "-b", "registered-child", worktree]);
        const admitted = await projects.checkout.admit(worktree);
        assert(admitted.kind === "existing");
        const checkedPath = await seedPlan(worktree, "epic-a/working", "# Started authoritative child", {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "registered-working",
            status: "in_progress",
        });
        await addEntry(root, {
            id: "registered-working-attempt",
            checkoutId: admitted.identity.checkoutId,
            planId: "registered-working",
            planName: "epic-a/working",
            baseBranch: "main",
            baseRef: "main",
            baseCommit,
            branch: "registered-child",
            path: worktree,
            status: "active",
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
        });
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const rejected = await executeFinalizeTool(tool, {
            confirmation: "Finalize",
            children: [childDescriptor("Working")],
        });
        assertStringIncludes(rejected.details.error, "non-draft child");
        assertStringIncludes(await readFile(checkedPath, "utf8"), "# Started authoritative child");
        const finalized = await executeFinalizeTool(tool, { confirmation: "Finalize saved children" });
        assertEquals(finalized.details.status, "ready_for_work");
        assertEquals(finalized.details.children, ["epic-a/working"]);
    });
});

test("Slicer displays the accepted registered Epic and existing default-branch child evidence", async () => {
    await withRuntimeCommandFixture("slicer-authoritative-registered-", async ({ setModelResponseFactory }) => {
        const root = await checkoutFixture.checkout();
        await withRetainedPlanFixture(root, async () => {
            const attrs = {
                classification: "PROJECT",
                type: "epic",
                status: "ready_for_decomposition",
                planId: "registered-epic",
            } as const;
            await seedPlan(root, "epic-a", "# Stale primary Epic body", attrs);
            await git(root, ["switch", "-c", "epic/epic-a"]);
            await seedPlan(root, "epic-a/default-branch-child", "# Target-only child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic-a",
                status: "draft",
                planId: "target-child",
            });
            await git(root, ["add", "docs/plans"]);
            await git(root, ["commit", "-m", "Publish default branch child"]);
            await git(root, ["switch", "-"]);
            await seedPlan(root, "epic-a", "# Stale primary Epic body", attrs);
            const worktree = join(root, "registered-epic-checkout");
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            await git(root, ["worktree", "add", "-b", "registered-epic-branch", worktree]);
            const admitted = await projects.checkout.admit(worktree);
            assert(admitted.kind === "existing");
            await seedPlan(worktree, "epic-a", "# Accepted registered Epic body", attrs);
            await addEntry(root, {
                id: "registered-epic-attempt",
                checkoutId: admitted.identity.checkoutId,
                planId: attrs.planId,
                planName: "epic-a",
                baseBranch: "main",
                baseRef: "main",
                baseCommit,
                branch: "registered-epic-branch",
                path: worktree,
                status: "active",
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-01T00:00:00Z",
            });
            const accepted = await checkoutPlanDocuments.open(worktree).load("epic-a");
            assert(accepted);
            let modelRequest = "";
            setModelResponseFactory((context) => {
                modelRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Ready to discuss these child Plans."));
            });
            const fixture = createSessionFixture(root);
            try {
                const result = await runSlicerAgent({
                    planName: "epic-a",
                    hostedSession: fixture.hostedSession,
                    sessionManager: fixture.sessionManager,
                    decompositionApproval: { planId: attrs.planId, revision: accepted.revision },
                });
                assertEquals(result.ok, true, result.error);
                assertStringIncludes(modelRequest, "# Accepted registered Epic body");
                assertStringIncludes(modelRequest, "epic-a/default-branch-child");
                assertEquals(modelRequest.includes("# Stale primary Epic body"), false);
            } finally {
                fixture.hostedSession.dispose();
            }
        });
    });
});

test("retained branch preparation preserves a materialized null branch across finalize and retry", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "epic-a", "# Epic with default target", {
            classification: "PROJECT",
            type: "epic",
            status: "ready_for_decomposition",
        });
        await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [
            { ...childDescriptor("Independent"), targetBranch: null },
            { ...childDescriptor("Inherits default"), order: 2 },
            { ...childDescriptor("Remains independent"), order: 3, targetBranch: null },
        ]);
        const occupied = join(root, "occupied-target");
        await git(root, ["worktree", "add", "-b", "epic/epic-a", occupied]);
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const confirmation = { confirmation: "Finalize the saved drafts" };
        const result = await executeFinalizeTool(tool, confirmation);
        assertEquals(result.details.status, "ready_for_work");
        assertStringIncludes(result.content[0].text, "The Epic branch is not ready yet");
        const documents = checkoutPlanDocuments.open(root);
        const independent = await documents.load("epic-a/independent");
        assert(independent);
        assertEquals(independent.attrs.targetBranch, undefined);
        assertEquals(independent.attrs.inheritEpicTargetBranch, false);
        assertEquals((await documents.load("epic-a/inherits-default"))?.attrs.targetBranch, "epic/epic-a");
        await checkoutPlanUpdates.saveDefinition(
            root,
            "epic-a/independent",
            { targetBranch: "deliberate-target" },
            {
                expectedRevision: independent.revision,
                expectedPlanId: independent.attrs.planId,
            },
        );
        await git(root, ["worktree", "remove", occupied]);
        const retried = await executeFinalizeTool(tool, confirmation);
        assertEquals(retried.details.status, "ready_for_work");
        assertStringIncludes(retried.content[0].text, "Epic branch: epic/epic-a");
        assertEquals((await documents.load("epic-a/independent"))?.attrs.targetBranch, "deliberate-target");
        const opened = await checkoutPlanLocations.inspect(root, "epic-a/remains-independent", {
            loadFromTarget: true,
        });
        assertStringIncludes(opened.plan?.body ?? "", "Remains independent");
        assertEquals(opened.plan?.attrs.targetBranch, undefined);
        assertEquals(opened.plan?.attrs.inheritEpicTargetBranch, false);
        assertEquals(opened.publishedSnapshot, undefined);
        const resolved = await resolvePlanWithPrimaryRecovery(root, "epic-a/remains-independent");
        assertEquals(resolved.plan?.attrs.planId, opened.plan?.attrs.planId);
        assertEquals(resolved.plan?.body, opened.plan?.body);
        await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [childDescriptor("Independent")]);
        const regenerated = await resolvePlanWithPrimaryRecovery(root, "epic-a/independent");
        assertEquals(regenerated.plan?.attrs.planId, independent.attrs.planId);
        assertEquals(regenerated.plan?.attrs.targetBranch, "deliberate-target");
        assertEquals(regenerated.plan?.attrs.inheritEpicTargetBranch, false);

        const branchFiles = await git(root, ["ls-tree", "-r", "--name-only", "epic/epic-a"]);
        assertStringIncludes(branchFiles, "docs/plans/epic-a/inherits-default.md");
        assertEquals(branchFiles.includes("docs/plans/epic-a/independent.md"), false);
        assertEquals(branchFiles.includes("docs/plans/epic-a/remains-independent.md"), false);
    });
});

test("branch preparation refuses an Epic replaced during Git seeding", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        const documents = checkoutPlanDocuments.open(root);
        const original = await documents.load("epic-a");
        assert(original);
        await fsWriteFile(join(root, ".gitattributes"), "docs/plans/epic-a.md filter=replace-epic\n");
        await fsWriteFile(
            join(root, ".git", "replace-epic.sh"),
            [
                "#!/bin/sh",
                "if [ -f .git/replacement-epic.md ]; then",
                "  mv docs/plans/epic-a.md docs/plans/renamed-epic.md",
                "  mv .git/replacement-epic.md docs/plans/epic-a.md",
                "fi",
                "cat",
                "",
            ].join("\n"),
        );
        await fsWriteFile(
            join(root, ".git", "replacement-epic.md"),
            injectFrontMatter("# Replacement Epic", {
                planId: "replacement-epic",
                classification: "PROJECT",
                status: "ready_for_decomposition",
            }),
        );
        await git(root, ["config", "filter.replace-epic.clean", "sh .git/replace-epic.sh"]);
        const result = await executeFinalizeTool(createSlicerFinalizeTool({ cwd: root, planName: "epic-a" }), {
            confirmation: "Finalize the original Epic",
            children: [childDescriptor("Original child")],
        });
        assertEquals(result.details.status, "ready_for_work");
        assertStringIncludes(result.content[0].text, "The saved Epic changed before branch preparation");
        const replacement = await documents.load("epic-a");
        assertEquals(replacement?.attrs.planId, "replacement-epic");
        assertEquals(replacement?.attrs.status, "ready_for_decomposition");
        assertEquals(replacement?.attrs.targetBranch, undefined);
        assertEquals((await documents.load("renamed-epic"))?.attrs.planId, original.attrs.planId);
        const branchFiles = await git(root, ["ls-tree", "-r", "--name-only", "feature-base"]);
        assertEquals(branchFiles.includes("docs/plans/epic-a"), false);
    });
});

for (const replacementId of ["different-branch-epic", undefined]) {
    test(`Slicer excludes the children of a same-named ${replacementId ? "identified" : "anonymous"} branch Epic`, async () => {
        const root = await checkoutFixture.checkout();
        await withRetainedPlanFixture(root, async () => {
            await saveEpic(root, "ready_for_decomposition");
            const target = join(root, "target-checkout");
            await git(root, ["worktree", "add", "-b", "feature-base", target]);
            const admitted = await projects.checkout.admit(target);
            assert(admitted.kind === "existing");
            const foreign = await seedPlan(target, "epic-a", "# Epic A", {
                classification: "PROJECT",
                status: "ready_for_decomposition",
                planId: replacementId,
            });
            const foreignMarkdown = await readFile(foreign, "utf8");
            await seedPlan(target, "epic-a/foreign-child", "# Someone else's child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic-a",
                planId: "foreign-child",
                status: "draft",
                targetBranch: "feature-base",
            });
            await git(target, ["add", "docs/plans"]);
            await git(target, ["commit", "-m", "Prepare unrelated Epic branch"]);
            await git(root, ["worktree", "remove", target, "--force"]);
            const head = await git(root, ["rev-parse", "feature-base"]);
            const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
            const documents = checkoutPlanDocuments.open(root);
            assertEquals((await checkoutEpicDecomposition.observe(root, "epic-a")).children, []);
            const rejected = await executeFinalizeTool(tool, { confirmation: "Finalize saved children" });
            assertStringIncludes(rejected.details.error, "At least one child planned change");
            assertEquals((await documents.load("epic-a"))?.attrs.status, "ready_for_decomposition");
            for (const request of [
                { confirmation: "Finalize", children: [childDescriptor("Original child")] },
                { confirmation: "Retry branch setup" },
            ]) {
                const result = await executeFinalizeTool(tool, request);
                assertEquals(result.details.status, "ready_for_work");
                assertEquals(result.details.children, ["epic-a/original-child"]);
                assertStringIncludes(result.content[0].text, "contains a different Epic");
                assertEquals(await git(root, ["rev-parse", "feature-base"]), head);
            }
            assertEquals(
                (await git(root, ["show", "feature-base:docs/plans/epic-a.md"])).trimEnd(),
                foreignMarkdown.trimEnd(),
            );
        });
    });
}

test("Slicer accepts an anonymous branch Epic with a shared committed authoring generation", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        const legacy = await seedPlan(root, "epic-a", "# Legacy Epic", {
            classification: "PROJECT",
            status: "ready_for_decomposition",
            targetBranch: "feature-base",
            createdAt: "2024-05-15T10:00:00.000Z",
        });
        const legacyMarkdown = await readFile(legacy, "utf8");
        assertEquals((await checkoutPlanDocuments.open(root).load("epic-a"))?.attrs.planId, undefined);
        await git(root, ["add", "docs/plans/epic-a.md"]);
        await git(root, ["commit", "-m", "Publish legacy Epic before creating its branch"]);
        const target = join(root, "legacy-target");
        await git(root, ["worktree", "add", "-b", "feature-base", target]);
        const admitted = await projects.checkout.admit(target);
        assert(admitted.kind === "existing");
        await seedPlan(target, "epic-a/published-child", "# Published child", {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "legacy-branch-child",
            status: "draft",
            targetBranch: "feature-base",
        });
        await git(target, ["add", "docs/plans"]);
        await git(target, ["commit", "-m", "Publish a child of the legacy Epic"]);
        await git(root, ["worktree", "remove", target]);
        const observed = await checkoutEpicDecomposition.observe(root, "epic-a");
        assert(observed.identity.planId);
        assertEquals(
            observed.children.map(({ name }) => name),
            ["epic-a/published-child"],
        );
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const result = await executeFinalizeTool(tool, { confirmation: "Finalize saved child" });
        assertEquals(result.details.status, "ready_for_work");
        assertEquals(result.details.children, ["epic-a/published-child"]);
        const seeded = await executeFinalizeTool(tool, {
            confirmation: "Add another child",
            children: [childDescriptor("New child")],
        });
        assertEquals(seeded.details.status, "ready_for_work");
        assertStringIncludes(seeded.content[0].text, "Epic branch: feature-base");
        assertEquals(
            (await git(root, ["show", "feature-base:docs/plans/epic-a.md"])).trimEnd(),
            legacyMarkdown.trimEnd(),
        );
        assertStringIncludes(await git(root, ["show", "feature-base:docs/plans/epic-a/new-child.md"]), "New child");
    });
});

test("a parentless Epic branch cannot adopt an unrelated child on finalization retry", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await git(root, ["switch", "-c", "feature-base"]);
        await seedPlan(root, "legacy-orphan", "# Orphan child", {
            classification: "PLANNED_CHANGE",
            planId: "unrelated-orphan",
            status: "draft",
            parentPlan: "epic-a",
            targetBranch: "feature-base",
        });
        await git(root, ["add", "docs/plans"]);
        await git(root, ["commit", "-m", "Publish orphan without owning Epic"]);
        const before = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["switch", "-"]);
        await saveEpic(root, "ready_for_decomposition");
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        for (const request of [
            { confirmation: "Finalize local child", children: [childDescriptor("Local child")] },
            { confirmation: "Retry with saved children" },
        ]) {
            const result = await executeFinalizeTool(tool, request);
            assertEquals(result.details.status, "ready_for_work");
            assertEquals(result.details.children, ["epic-a/local-child"]);
            assertStringIncludes(result.content[0].text, "unverified Epic membership");
            assertEquals(await git(root, ["rev-parse", "feature-base"]), before);
            assertEquals(await git(root, ["ls-tree", "--name-only", "feature-base", "docs/plans/epic-a.md"]), "");
        }
        assertEquals(
            (await checkoutEpicDecomposition.observe(root, "epic-a")).children.map(({ name }) => name),
            ["epic-a/local-child"],
        );
    });
});

for (const [branch, linked, registered] of [
    ["feature-base", false, false],
    ["epic/epic-a", false, false],
    ["feature-base", true, false],
    ["feature-base", true, true],
] as const) {
    test(`checked-out ${registered ? "registered" : linked ? "linked" : "primary"} target ${branch} cannot make a committed orphan count`, async () => {
        const primary = await checkoutFixture.checkout();
        await withRetainedPlanFixture(primary, async () => {
            const orphanName = "epic-a/orphan";
            const root = linked ? join(primary, "linked-epic") : primary;
            let checkoutId;
            if (linked) {
                await git(primary, ["worktree", "add", "-b", branch, root]);
                const admitted = await projects.checkout.admit(root);
                assert(admitted.kind === "existing");
                checkoutId = admitted.identity.checkoutId;
            } else {
                await git(root, ["switch", "-c", branch]);
            }
            const orphanPath = await seedPlan(root, orphanName, "# Published orphan", {
                classification: "PLANNED_CHANGE",
                planId: branch === "feature-base" ? "published-orphan" : undefined,
                status: "draft",
                parentPlan: "epic-a",
            });
            await git(root, ["add", "docs/plans"]);
            await git(root, ["commit", "-m", "Publish a child before an Epic owns the branch"]);
            const orphan = await readFile(orphanPath, "utf8");
            const head = await git(root, ["rev-parse", "HEAD"]);
            await seedPlan(root, "epic-a", "# Newly authored Epic", {
                classification: "PROJECT",
                planId: "new-earlier-epic",
                status: "ready_for_decomposition",
                targetBranch: branch,
            });
            if (registered) {
                assert(checkoutId);
                await addEntry(primary, {
                    id: "registered-target-epic",
                    checkoutId,
                    planId: "new-earlier-epic",
                    planName: "epic-a",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    baseCommit: head,
                    branch,
                    path: root,
                    status: "active",
                    createdAt: "2026-12-01T00:00:00Z",
                    updatedAt: "2026-12-01T00:00:00Z",
                });
            }
            const launchRoot = registered ? primary : root;
            const documents = checkoutPlanDocuments.open(root);
            const tool = createSlicerFinalizeTool({ cwd: launchRoot, planName: "epic-a" });
            assertEquals((await checkoutEpicDecomposition.observe(launchRoot, "epic-a")).children, []);
            const missing = await executeFinalizeTool(tool, { confirmation: "Finalize existing children" });
            assertStringIncludes(missing.details.error, "At least one child planned change");
            assertEquals((await documents.load("epic-a"))?.attrs.status, "ready_for_decomposition");
            const collision = await executeFinalizeTool(tool, {
                confirmation: "Finalize collision",
                children: [childDescriptor("Orphan")],
            });
            assertStringIncludes(collision.details.error, "unverified Epic membership");
            assertEquals(await readFile(orphanPath, "utf8"), orphan);
            const result = await executeFinalizeTool(tool, {
                confirmation: "Finalize locally authored child",
                children: [childDescriptor("Local child")],
            });
            assertEquals(result.details.status, "ready_for_work");
            assertEquals(result.details.children, ["epic-a/local-child"]);
            const retry = await executeFinalizeTool(tool, { confirmation: "Retry with saved children" });
            assertEquals(retry.details.children, ["epic-a/local-child"]);
            assertEquals(await git(root, ["rev-parse", "HEAD"]), head);
            assertEquals(await readFile(orphanPath, "utf8"), orphan);
        });
    });
}

for (const newName of ["new", "New"]) {
    test(`Slicer refuses a stale name and preserves published name ${newName} while seeding a distinct child`, async () => {
        const root = await checkoutFixture.checkout();
        await withRetainedPlanFixture(root, async () => {
            await saveEpic(root, "ready_for_decomposition");
            const documents = checkoutPlanDocuments.open(root);
            const epic = await documents.load("epic-a");
            assert(epic);
            const originalPath = await seedPlan(root, "epic-a/old", "# Local approved changes to the draft", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic-a",
                planId: "renamed-child-id",
                targetBranch: "feature-base",
                status: "draft",
                order: 1,
            });
            const originalText = await readFile(originalPath, "utf8");
            const publishedName = `epic-a/${newName}`;
            const target = join(root, "publish-rename");
            await git(root, ["worktree", "add", "-b", "feature-base", target]);
            assert((await projects.checkout.admit(target)).kind === "existing");
            await seedPlan(target, "epic-a", epic.body, epic.attrs);
            await seedPlan(target, publishedName, "# Published rename, with newer prose", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic-a",
                planId: "renamed-child-id",
                targetBranch: "feature-base",
                status: "draft",
                order: 1,
            });
            await git(target, ["add", "docs/plans"]);
            await git(target, ["commit", "-m", "Publish the renamed Plan"]);
            await git(root, ["worktree", "remove", target]);
            const branchHead = await git(root, ["rev-parse", "feature-base"]);
            const renamedText = await git(root, ["show", `feature-base:docs/plans/${publishedName}.md`]);
            const observed = await checkoutEpicDecomposition.observe(root, "epic-a");
            assertEquals(
                observed.children.map(({ name }) => name),
                [publishedName],
            );
            const proposals = [childDescriptor("Distinct child"), { ...childDescriptor("Old"), order: 2 }];
            await rejects(
                checkoutEpicDecomposition.materializeDrafts(root, "epic-a", proposals),
                new RegExp(`now named ${publishedName}`),
            );
            const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
            const failed = await executeFinalizeTool(tool, {
                confirmation: "Finalize stale name",
                children: proposals,
            });
            assertStringIncludes(failed.details.error, `now named ${publishedName}`);
            assertEquals(await documents.load("epic-a/distinct-child"), null);
            assertEquals((await documents.load("epic-a"))?.attrs.status, "ready_for_decomposition");
            assertEquals(await git(root, ["rev-parse", "feature-base"]), branchHead);

            const finalized = await executeFinalizeTool(tool, {
                confirmation: "Finalize the authority and a distinct child",
                children: [{ ...childDescriptor("Distinct child"), order: 2 }],
            });
            assertEquals(finalized.details.status, "ready_for_work");
            assertEquals(finalized.details.children, [publishedName, "epic-a/distinct-child"]);
            assertStringIncludes(finalized.content[0].text, "Epic branch: feature-base");
            const retry = await executeFinalizeTool(tool, { confirmation: "Retry saved family" });
            assertEquals(retry.details.children, finalized.details.children);
            assertEquals(await git(root, ["show", `feature-base:docs/plans/${publishedName}.md`]), renamedText);
            assertStringIncludes(
                await git(root, ["show", "feature-base:docs/plans/epic-a/distinct-child.md"]),
                "Distinct child",
            );
            assertEquals(await git(root, ["ls-tree", "--name-only", "feature-base", "docs/plans/epic-a/old.md"]), "");
            assertEquals(await readFile(originalPath, "utf8"), originalText);
        });
    });
}

test("Slicer prepares and retries the Epic branch from its selected unregistered linked checkout", async () => {
    const primary = await checkoutFixture.checkout();
    await withRetainedPlanFixture(primary, async () => {
        const linked = join(primary, "linked-authoring");
        const primaryHead = await git(primary, ["rev-parse", "HEAD"]);
        await git(primary, ["worktree", "add", "-b", "epic-authoring", linked]);
        assert((await projects.checkout.admit(linked)).kind === "existing");
        await saveEpic(linked, "ready_for_decomposition");
        await checkoutEpicDecomposition.materializeDrafts(linked, "epic-a", [childDescriptor("Linked child")]);
        const observed = await checkoutEpicDecomposition.observe(linked, "epic-a");
        const tool = createSlicerFinalizeTool({ cwd: linked, planName: "epic-a" });
        for (const confirmation of ["Finalize the linked Epic", "Retry the linked Epic"]) {
            const result = await executeFinalizeTool(tool, { confirmation });
            assertEquals(result.details.status, "ready_for_work");
            assertEquals(result.details.children, ["epic-a/linked-child"]);
            assertStringIncludes(result.content[0].text, "Epic branch: feature-base");
            const published = await git(primary, ["show", "feature-base:docs/plans/epic-a.md"]);
            assertEquals(parsePlanFrontMatter(published).attrs.planId, observed.identity.planId);
            assertStringIncludes(
                await git(primary, ["show", "feature-base:docs/plans/epic-a/linked-child.md"]),
                "Linked child",
            );
        }
        assertEquals(await checkoutPlanDocuments.open(primary).load("epic-a"), null);
        assertEquals(await checkoutPlanDocuments.open(primary).load("epic-a/linked-child"), null);
        assertEquals(await git(primary, ["rev-parse", "HEAD"]), primaryHead);
        assertEquals(await git(linked, ["branch", "--show-current"]), "epic-authoring");
    });
});

test("Slicer does not claim another Epic's retained draft when its path matches a proposed child", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        await seedPlan(root, "other-epic", "# Other Epic", {
            classification: "PROJECT",
            status: "ready_for_work",
            planId: "other-epic-id",
        });
        const foreign = await seedPlan(root, "epic-a/collision", "# Other Epic's local draft", {
            classification: "PLANNED_CHANGE",
            parentPlan: "other-epic",
            status: "draft",
            planId: "other-epic-child-id",
        });
        const before = await readFile(foreign, "utf8");
        const proposals = [childDescriptor("New child"), { ...childDescriptor("Collision"), order: 2 }];
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const result = await executeFinalizeTool(tool, {
            confirmation: "Finalize the proposed children",
            children: proposals,
        });
        assertStringIncludes(result.details.error, "does not belong to Epic epic-a");
        assertEquals((await checkoutPlanDocuments.open(root).load("epic-a"))?.attrs.status, "ready_for_decomposition");
        assertEquals(await checkoutPlanDocuments.open(root).load("epic-a/new-child"), null);
        assertEquals(await readFile(foreign, "utf8"), before);
    });
});

test("Slicer descriptor-free finalization uses the published name over retained aliases with the same ID", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        const epic = await checkoutPlanDocuments.open(root).load("epic-a");
        assert(epic);
        const child = {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "renamed-registered-child",
            targetBranch: "feature-base",
            status: "draft",
            order: 1,
        } as const;
        const oldName = "epic-a/old";
        const publishedName = "epic-a/new";
        const target = join(root, "published");
        await git(root, ["worktree", "add", "-b", "feature-base", target]);
        assert((await projects.checkout.admit(target)).kind === "existing");
        await seedPlan(target, "epic-a", epic.body, epic.attrs);
        await seedPlan(target, oldName, "# Published rename", child);
        await git(target, ["add", "docs/plans"]);
        await git(target, ["commit", "-m", "Publish the original child name"]);
        const baseCommit = await git(target, ["rev-parse", "HEAD"]);
        await git(target, ["mv", `docs/plans/${oldName}.md`, `docs/plans/${publishedName}.md`]);
        await git(target, ["commit", "-m", "Publish the canonical child name"]);
        await git(root, ["worktree", "remove", target]);

        const primaryOld = await seedPlan(root, oldName, "# Older primary draft", child);
        const primaryNew = await seedPlan(root, publishedName, "# Current primary draft", child);
        const primaryOldMarkdown = await readFile(primaryOld, "utf8");
        const primaryNewMarkdown = await readFile(primaryNew, "utf8");
        const planning = join(root, "save-older-planning");
        await git(root, ["worktree", "add", "-b", "older-planning", planning, baseCommit]);
        const admitted = await projects.checkout.admit(planning);
        assert(admitted.kind === "existing");
        const oldPath = join(planning, "docs/plans", `${oldName}.md`);
        await fsWriteFile(oldPath, (await readFile(oldPath, "utf8")) + "\nUnpublished editor changes.\n");
        const oldMarkdown = await readFile(oldPath, "utf8");
        await addEntry(root, {
            id: "older-planning",
            checkoutId: admitted.identity.checkoutId,
            planId: child.planId,
            planName: oldName,
            baseBranch: "feature-base",
            baseRef: "feature-base",
            baseCommit,
            branch: "older-planning",
            path: planning,
            status: "planning",
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
        });

        const observed = await checkoutEpicDecomposition.observe(root, "epic-a");
        assertEquals(
            observed.children.map(({ name }) => name),
            [publishedName],
        );
        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        for (const confirmation of ["Finalize published name", "Retry published name"]) {
            const finalized = await executeFinalizeTool(tool, { confirmation });
            assertEquals(finalized.details.status, "ready_for_work");
            assertEquals(finalized.details.children, [publishedName]);
            assertStringIncludes(finalized.content[0].text, "Epic branch: feature-base");
        }
        assertEquals((await listEntries(root)).find(({ id }) => id === "older-planning")?.planName, oldName);
        assertEquals(await readFile(oldPath, "utf8"), oldMarkdown);
        assertEquals(await readFile(primaryOld, "utf8"), primaryOldMarkdown);
        assertEquals(await readFile(primaryNew, "utf8"), primaryNewMarkdown);
        assertEquals(await git(root, ["ls-tree", "--name-only", "feature-base", `docs/plans/${oldName}.md`]), "");
        await rejects(checkoutPlanLocations.inspect(root, oldName), /now named epic-a\/new/);
        const prepared = await checkoutPlanning.prepareSession({ projectRoot: root, planName: publishedName });
        assertEquals(prepared.documentRoot, planning);
        assertEquals(prepared.plan?.attrs.planId, child.planId);
        assertStringIncludes(prepared.plan?.body || "", "# Published rename");
        assertStringIncludes(prepared.plan?.body || "", "Unpublished editor changes.");
        assertEquals(
            (await listEntries(root)).map(({ planName }) => planName),
            [publishedName],
        );
        assertEquals(await readFile(primaryOld, "utf8"), primaryOldMarkdown);
        assertEquals(await readFile(primaryNew, "utf8"), primaryNewMarkdown);
    });
});

test("Slicer refuses a published Epic family with two committed names for one child ID", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        const documents = checkoutPlanDocuments.open(root);
        const epic = await documents.load("epic-a");
        assert(epic);
        const target = join(root, "ambiguous-target");
        await git(root, ["worktree", "add", "-b", "feature-base", target]);
        assert((await projects.checkout.admit(target)).kind === "existing");
        await seedPlan(target, "epic-a", epic.body, epic.attrs);
        const child = {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "duplicate-committed-child",
            targetBranch: "feature-base",
            status: "draft",
        } as const;
        const first = "epic-a/first";
        const second = "epic-a/second";
        await seedPlan(target, first, "# First authored draft", child);
        await seedPlan(target, second, "# Second authored draft", child);
        await git(target, ["add", "docs/plans"]);
        await git(target, ["commit", "-m", "Publish two paths with one child identity"]);
        const head = await git(target, ["rev-parse", "HEAD"]);
        await git(root, ["worktree", "remove", target]);

        const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
        const result = await executeFinalizeTool(tool, { confirmation: "Finalize the saved drafts" });
        assertEquals(result.details.status, "error");
        assertStringIncludes(result.details.error, "same Plan ID");
        assertStringIncludes(result.details.error, first);
        assertStringIncludes(result.details.error, second);
        assertEquals(await readEpicDeliveryState(root, "epic-a"), null);
        await rejects(checkoutPlanning.prepareSession({ projectRoot: root, planName: first }), /same Plan ID/);
        assertEquals(await listEntries(root), []);
        assertEquals((await documents.load("epic-a"))?.markdown, epic.markdown);
        assertEquals(await git(root, ["rev-parse", "feature-base"]), head);
        assertStringIncludes(await git(root, ["show", `${head}:docs/plans/${first}.md`]), "# First authored draft");
        assertStringIncludes(await git(root, ["show", `${head}:docs/plans/${second}.md`]), "# Second authored draft");
    });
});

test("Slicer refuses a foreign committed child at a proposed path before writing any drafts", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await saveEpic(root, "ready_for_decomposition");
        const documents = checkoutPlanDocuments.open(root);
        const epic = await documents.load("epic-a");
        assert(epic);
        const target = join(root, "occupied-target");
        await git(root, ["worktree", "add", "-b", "feature-base", target]);
        assert((await projects.checkout.admit(target)).kind === "existing");
        await seedPlan(target, "epic-a", epic.body, epic.attrs);
        await seedPlan(target, "epic-a/mine", "# Foreign draft", {
            classification: "PLANNED_CHANGE",
            parentPlan: "other-epic",
            planId: "foreign-child",
            status: "draft",
        });
        await git(target, ["add", "docs/plans"]);
        await git(target, ["commit", "-m", "Publish an unrelated Plan at the proposed path"]);
        await git(root, ["worktree", "remove", target]);
        const originalHead = await git(root, ["rev-parse", "feature-base"]);
        const proposals = [
            { ...childDescriptor("Safe sibling"), order: 1 },
            { ...childDescriptor("Mine"), order: 2 },
        ];
        assertEquals((await checkoutEpicDecomposition.observe(root, "epic-a")).children, []);
        await rejects(
            checkoutEpicDecomposition.materializeDrafts(root, "epic-a", proposals),
            /Target child Plan epic-a\/mine has a different or unverified Epic identity/,
        );
        const result = await executeFinalizeTool(createSlicerFinalizeTool({ cwd: root, planName: "epic-a" }), {
            confirmation: "Finalize the occupied family",
            children: proposals,
        });
        assertStringIncludes(
            result.details.error,
            "Target child Plan epic-a/mine has a different or unverified Epic identity",
        );
        assertEquals((await documents.load("epic-a"))?.revision, epic.revision);
        assertEquals(await documents.load("epic-a/mine"), null);
        assertEquals(await documents.load("epic-a/safe-sibling"), null);
        const contender = await seedPlan(root, "epic-a/mine", "# Local draft at the occupied path", {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            planId: "local-contender",
            status: "draft",
        });
        const before = await readFile(contender, "utf8");
        const mismatch = "Target child Plan epic-a/mine has a different or unverified Epic identity.";
        await rejects(checkoutEpicDecomposition.observe(root, "epic-a"), { message: mismatch });
        await rejects(checkoutEpicDecomposition.identify(root, "epic-a"), { message: mismatch });
        const fixture = createSessionFixture(root);
        try {
            const startup = await runSlicerAgent({ planName: "epic-a", ...fixture });
            assertEquals(startup, { ok: false, error: mismatch });
            assertEquals(fixture.hostedSession.getRootAgentName(), "architect");
        } finally {
            fixture.hostedSession.dispose();
        }
        const savedOnly = await executeFinalizeTool(createSlicerFinalizeTool({ cwd: root, planName: "epic-a" }), {
            confirmation: "Finalize saved drafts at the occupied path",
        });
        assertStringIncludes(savedOnly.details.error, mismatch);
        assertEquals((await documents.load("epic-a"))?.revision, epic.revision);
        assertEquals(await readFile(contender, "utf8"), before);
        assertEquals(await git(root, ["rev-parse", "feature-base"]), originalHead);
    });
});
