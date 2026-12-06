import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { holdPlanFixtureLock } from "../../../src/shared/testing/plan-state-fixture.ts";
import { seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { makeReadOnlyDirectoryFixture } from "../../../src/testing/read-only-directory-fixture.ts";
import { collectProcessOutput } from "../../../src/testing/subprocess-output.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { runtimeSourceArgs } from "../../../src/testing/runtime-source-args.ts";
import { test } from "node:test";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodeProcess from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { fileURLToPath as fromFileUrl } from "node:url";
import { dirname, join } from "node:path";

import { hashPlanBody } from "@runwield/plans/format";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { updatePlanCollaborationMetadata } from "@runwield/plans/testing/checkout-plan-mutations";

import { archivePlan, restoreArchivedPlan } from "@runwield/plans/testing/checkout-archive";

import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { getCwd } from "../../../src/constants.ts";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { runPlansArchiveCommand } from "../../../apps/cli/cmd/plans/archive.ts";

const fixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n" });

async function withDocument(run: (root: string, tree: string) => Promise<void>) {
    const root = await fixture.checkout();
    const container = await fsMkdtemp(join(tmpdir(), "rw-document-authority-"));
    const tree = join(container, "execution");
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "demo", "# Demo\n\n## Context\n\nOriginal.\n", {
                planId: "document-plan",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                targetBranch: "main",
            });
            await git(root, ["add", "docs"]);
            await git(root, ["commit", "-m", "Plan"]);
            await git(root, ["worktree", "add", "-b", "worktree/demo", tree]);
            await addEntry(root, {
                id: "document-attempt",
                planId: "document-plan",
                planName: "demo",
                path: tree,
                branch: "worktree/demo",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                baseTree: await git(root, ["rev-parse", "HEAD^{tree}"]),
                status: "completed",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
            const plan = await checkoutPlanDocuments.open(tree).load("demo");
            assert(plan);
            await seedPlanState(tree, "demo", { status: "verified" }, {}, { expectedRevision: plan.revision });
            await run(root, tree);
        });
    } finally {
        await git(root, ["worktree", "remove", "--force", tree]);
        await fsRm(container, { recursive: true });
        await fsRm(root, { recursive: true });
    }
}

test("Workspace body save waits for the execution document lock in another process", async () => {
    await withDocument(async (root, tree) => {
        const before = await checkoutPlanDocuments.open(root).load("demo");
        assert(before);
        const startChild = () =>
            spawnNativeProcess(nodeProcess.execPath, {
                cwd: getCwd(),
                stdin: "null",
                args: runtimeSourceArgs([
                    "run",
                    "-A",
                    fromFileUrl(new URL("./testing/plan-document-writer.ts", import.meta.url)),
                    root,
                    "document-plan",
                ]),
                stdout: "piped",
                stderr: "piped",
            });
        let finishedWhileLocked = false;
        const process = await holdPlanFixtureLock(tree, "demo", async () => {
            const process = startChild();
            const reader = process.stdout.getReader();
            try {
                const ready = await reader.read();
                assert(new TextDecoder().decode(ready.value).includes("ready"));
            } finally {
                reader.releaseLock();
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            finishedWhileLocked = await Promise.race([
                process.status.then(() => true),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(false), 500);
                }),
            ]);
            clearTimeout(timer);
            return process;
        });
        const result = await collectProcessOutput(process);
        assert(result.success, new TextDecoder().decode(result.stderr));
        assertEquals(finishedWhileLocked, false, "writer bypassed the selected document lock");
        assert((await checkoutPlanDocuments.open(tree).load("demo"))?.body.includes("Workspace edit."));
        assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.markdown, before.markdown);
    });
});

for (const target of ["demo", "document-plan"]) {
    test(`archive and restore ${target} use the listed execution document without changing primary`, async () => {
        await withDocument(async (root, tree) => {
            const primary = await checkoutPlanDocuments.open(root).load("demo");
            assert(primary);
            assertEquals(
                (await checkoutPlanDocuments.open(root).list()).find((plan) => plan.name === "demo")?.attrs.status,
                "verified",
            );
            const archived = await archivePlan(root, target);
            assertEquals(archived.attrs.status, "verified");
            assertEquals(archived.fromPath, join(tree, "docs/plans/demo.md"));
            assertEquals(archived.toPath, join(tree, "docs/plans/archived/demo.md"));
            assertEquals(
                (await checkoutPlanDocuments.open(root).list()).some((plan) => plan.name === "demo"),
                false,
            );
            assertEquals((await checkoutPlanLocations.resolve(root, "demo")).plan, null);
            const history = await checkoutPlanDocuments.open(root).archives();
            assertEquals(history.filter((plan) => plan.planId === "document-plan").length, 1);
            await restoreArchivedPlan(root, target);
            assertEquals(
                (await checkoutPlanDocuments.open(root).list()).find((plan) => plan.name === "demo")?.path,
                archived.fromPath,
            );
            assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.markdown, primary.markdown);
        });
    });
}

test("archive rejects an explicit primary revision without changing the execution document", async () => {
    await withDocument(async (root, tree) => {
        const primary = await checkoutPlanDocuments.open(root).load("demo");
        const execution = await checkoutPlanDocuments.open(tree).load("demo");
        assert(primary && execution);
        assert(primary.revision !== execution.revision);
        const observed = await checkoutPlanLifecycle.observe(root, { ...primary, planName: "demo" });
        await assertRejects(
            () => checkoutPlanArchive.archiveObserved(root, observed),
            Error,
            "changed after this operation read it",
        );
        assertEquals((await checkoutPlanDocuments.open(tree).load("demo"))?.revision, execution.revision);
        assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.revision, primary.revision);
        assertEquals(await checkoutPlanDocuments.open(root).archives(), []);
    });
});

for (const mode of ["single", "bulk"]) {
    test(`archive CLI ${mode} resolves execution evidence and restores from the primary checkout`, async () => {
        await withProcessGlobalTestLock(async () => {
            await withDocument(async (root, tree) => {
                const previousCwd = getCwd();
                const primary = await checkoutPlanDocuments.open(root).load("demo");
                assert(primary);
                try {
                    process.chdir(root);
                    await runPlansArchiveCommand(
                        mode === "single" ? ["document-plan"] : ["--all", "--status", "verified"],
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(root).list()).some((plan) => plan.name === "demo"),
                        false,
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(root).archives())[0]?.path,
                        join(tree, "docs/plans/archived/demo.md"),
                    );
                    await runPlansArchiveCommand(["restore", "document-plan"]);
                    assertEquals((await checkoutPlanLocations.resolve(root, "demo")).plan?.attrs.status, "verified");
                    assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.markdown, primary.markdown);
                } finally {
                    process.chdir(previousCwd);
                }
            });
        });
    });
}

test("failed collaboration document write rolls back controller revision and hash, then retries", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "rw-collaboration-rollback-"));
    const original = "# Demo\n\n## Context\n\nOriginal.\n";
    const revised = "# Demo\n\n## Context\n\nRevised.\n";
    let restorePermissions: (() => Promise<void>) | undefined;
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "demo", original, { planId: "demo-id", status: "draft" });
            await updatePlanCollaborationMetadata(
                root,
                "demo",
                {
                    collaborationState: "remote_canonical",
                    collaborationServerUrl: "https://example.test",
                    collaborationSpaceId: "space-1",
                    collaborationRevision: 1,
                },
                COLLABORATION_LOCK_BYPASS.pull,
                { body: original },
            );
            const before = await checkoutPlanDocuments.open(root).load("demo");
            assert(before);
            restorePermissions = await makeReadOnlyDirectoryFixture(dirname(before.path));
            await assertRejects(() =>
                updatePlanCollaborationMetadata(
                    root,
                    "demo",
                    {
                        collaborationRevision: 2,
                    },
                    COLLABORATION_LOCK_BYPASS.pull,
                    { body: revised },
                ),
            );
            const after = await checkoutPlanDocuments.open(root).load("demo");
            assertEquals(after?.body, before.body);
            assertEquals(after?.attrs.collaborationRevision, 1);
            assertEquals(after?.attrs.collaborationBodyHash, await hashPlanBody(original));
            await restorePermissions?.();
            await updatePlanCollaborationMetadata(
                root,
                "demo",
                {
                    collaborationRevision: 2,
                },
                COLLABORATION_LOCK_BYPASS.pull,
                { body: revised },
            );
            assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.body, revised);
            assertEquals(
                (await checkoutPlanDocuments.open(root).load("demo"))?.attrs.collaborationBodyHash,
                await hashPlanBody(revised),
            );
        });
    } finally {
        await restorePermissions?.();
        await fsRm(root, { recursive: true });
    }
});
