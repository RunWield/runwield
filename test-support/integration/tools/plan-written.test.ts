import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { projects } from "@runwield/projects";
import { ok } from "node:assert/strict";
import { recordPlanEvent, seedPlan } from "../plans/testing/plan-state-fixture.ts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";
import { capturePlanReviewInput } from "@runwield/plans/testing/retained-review";
import { importUnfinishedPlanFixture, withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { importPlans } from "@runwield/plans/plan-import";
import process from "node:process";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { rejects } from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { createPlanWrittenTool } from "@runwield/session-runtime/host/plan-submission";
import { dirname, join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { inspectWorktreeRegistry } from "@runwield/project-runtime/test-fixtures";
import { existsSync } from "node:fs";
import { WORKTREE_REGISTRY_FILE } from "@runwield/project-runtime/legacy-paths";

const LINKED_REVIEW_GIT = defineCommittedGitFixture();

const EXTENSION_CONTEXT = {} as ExtensionToolContext;

async function acceptCurrentReview(cwd: string, planName: string) {
    const plan = await checkoutPlanDocuments.open(cwd).load(planName);
    if (!plan) throw new Error("Plan unavailable");
    const evidence = await loadPlanActionEvidence(cwd, plan.attrs.planId!);
    if (evidence.kind !== "success") throw new Error(evidence.message);
    return await applySharedPlanReviewDecision({
        cwd,
        planName,
        planPath: plan.path,
        planWithFrontMatter: plan.markdown,
        planRevision: plan.revision,
        originalAttrs: plan.attrs,
        trustedClassification: plan.attrs.classification,
        reviewEvidence: evidence.evidence,
        packageInput: await capturePlanReviewInput(cwd, planName, plan.revision),
        decision: {
            approved: true,
            approvalAction: "later",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        },
    });
}

test("plan_written reviews an explicitly imported legacy Plan after controller migration", async () => {
    await withRuntimeCommandFixture("plan-written-old-runtime-", async ({ projectRoot }) => {
        const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        delete process.env["WLD_TEST_SANDBOX_HOME"];
        const hostedSession = new HostedSession({ id: "plan-written-recovery", cwd: projectRoot });
        try {
            const admitted = await projects.checkout.admit(projectRoot);
            if (admitted.kind !== "existing") throw new Error("Project admission failed");
            await withRetainedPlanFixture(projectRoot, () =>
                seedPlan(projectRoot, "demo", "# Demo\n\nKeep the implementation.", {
                    planId: "demo",
                    classification: "PLANNED_CHANGE",
                    status: "approved",
                }),
            );
            await enterProjectRuntime(projectRoot);
            const layout = resolveProjectRuntimeLayout(projectRoot);
            const current = await fsReadFile(join(layout.primary.controllerPlansDir, "demo.json"), "utf8");
            const legacyDirectory = join(projectRoot, ".wld", "controller", "plans");
            await fsMkdir(legacyDirectory, { recursive: true });
            await fsWriteFile(join(legacyDirectory, "demo.json"), current);
            await fsWriteFile(join(projectRoot, ".wld", "worktrees.json"), '{"version":2,"entries":[]}');
            await fsMkdir(join(projectRoot, ".wld", "plan-locks"), { recursive: true });
            const imported = await importPlans(projectRoot, join(projectRoot, "docs/plans/demo.md"));
            assertEquals(imported.kind, "committed");
            let reviews = 0;
            hostedSession.setInteractionAdapter({
                requestInteraction: async (request) => {
                    assertEquals(request.type, "plan_review");
                    reviews++;
                    await checkoutPlanDocuments.open(projectRoot).load("demo");
                    return {
                        outcome: "accepted",
                        _meta: { ...(await acceptCurrentReview(projectRoot, "demo")) },
                    };
                },
            });
            const result = await createPlanWrittenTool({ hostedSession }).execute(
                "review-after-migration",
                { planName: "demo" },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            assertEquals(reviews, 1, resultText(result));
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("demo"))?.attrs.status,
                "ready_for_work",
                resultText(result),
            );
            assertEquals((result.details as { outcome: string }).outcome, "saved");
        } finally {
            hostedSession.dispose();
            if (sandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
            else process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
        }
    });
});

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
    const item = result.content[0];
    return item?.type === "text" ? item.text || "" : "";
}

test("plan_written rejects the reserved Epic Artifact name before review", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "plan-written-artifact-"));
    try {
        const hostedSession = new HostedSession({ id: "plan-written-artifact", cwd });
        const tool = createPlanWrittenTool({ hostedSession });

        const result = await tool.execute(
            "call",
            {
                planName: "epic/manual-qa",
            },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );

        const details = result.details as { outcome?: string; reason?: string } | null;
        assertEquals(details?.outcome, "repair_required");
        assertEquals(details?.reason, "reserved_epic_artifact");
        assertStringIncludes(resultText(result), "reserved for an Epic Artifact");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("direct Plan retains explicit verification through skipped Init, reload, and deliberate changes", async () => {
    await withRuntimeCommandFixture("plan-command-", async ({ projectRoot }) => {
        const { setExactProjectCustomSetting } = await import("@runwield/pi-ai/settings");
        const { getExactProjectCustomSetting } = await import("@runwield/pi-ai/settings");
        const { sessionMechanicalValidation } = await import("@runwield/session-runtime/mechanical-validation");
        const session = new HostedSession({ id: "plan-command", cwd: projectRoot });
        try {
            await seedPlan(projectRoot, "demo", "# Demo", { classification: "PLANNED_CHANGE", status: "draft" });
            session.setInteractionAdapter({
                requestInteraction: (request) => {
                    assertEquals(request.type, "plan_review");
                    return Promise.resolve({ outcome: "canceled" });
                },
            });
            const tool = createPlanWrittenTool({ hostedSession: session });
            const submit = (command: string, intent: "discovered" | "user_selected") =>
                tool.execute(
                    crypto.randomUUID(),
                    {
                        planName: "demo",
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                        verificationCommand: { command, intent },
                    },
                    undefined,
                    undefined,
                    EXTENSION_CONTEXT,
                );
            const command =
                process.platform === "win32"
                    ? `  (echo whole suite-ok) && (exit /b 0)  `
                    : `  CHECK='whole suite' sh -c 'printf "%s" "$CHECK"' && printf '%s' '-ok'  `;
            await submit(command, "user_selected");
            assertEquals(getExactProjectCustomSetting("verification_command", projectRoot), command);
            const reloaded = new HostedSession({ id: "command-reloaded", cwd: projectRoot });
            reloaded.setInteractionAdapter({
                requestInteraction: () => Promise.reject(new Error("must not ask again")),
            });
            try {
                const result = await sessionMechanicalValidation.run({
                    hostedSession: reloaded,
                    cwd: projectRoot,
                    settingsPolicy: "exact-project",
                });
                assertEquals(result.kind, "completed");
                if (result.kind === "completed") {
                    assertEquals(result.exitCode, 0);
                    assertStringIncludes(result.output, "whole suite-ok");
                }
                const escapedSpace = process.platform === "win32" ? "echo verify^ " : "printf '%s' verify\\ ";
                await submit(escapedSpace, "user_selected");
                assertEquals(getExactProjectCustomSetting("verification_command", projectRoot), escapedSpace);
                const escapedResult = await sessionMechanicalValidation.run({
                    hostedSession: reloaded,
                    cwd: projectRoot,
                    settingsPolicy: "exact-project",
                });
                if (escapedResult.kind !== "completed") throw new Error("Expected command to run");
                assertStringIncludes(escapedResult.output, "verify ");
                setExactProjectCustomSetting("verification_command", "printf repaired", projectRoot);
                await submit("printf discovered", "discovered");
                assertEquals(getExactProjectCustomSetting("verification_command", projectRoot), "printf repaired");
                await submit("printf replacement", "user_selected");
                assertEquals(getExactProjectCustomSetting("verification_command", projectRoot), "printf replacement");
            } finally {
                reloaded.dispose();
            }
        } finally {
            session.dispose();
        }
    });
});

test("plan_written returns a conversation outcome and the reply-or-revise rule without changing the Plan", async () => {
    await withRuntimeCommandFixture("plan-written-conversation-", async ({ projectRoot }) => {
        await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nKeep this scope.\n", {
            classification: "PLANNED_CHANGE",
            status: "ready_for_work",
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        const { ensurePlanIdentity } = await import("@runwield/plans/checkout-plan-identity");
        const before = await ensurePlanIdentity(projectRoot, "target");
        const session = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
        try {
            session.setInteractionAdapter({
                requestInteraction: () => ({
                    outcome: "selected",
                    _meta: {
                        approved: false,
                        conversationTurn: true,
                        feedback: "Why this scope?",
                    },
                }),
            });
            const result = await createPlanWrittenTool({ hostedSession: session }).execute(
                "conversation",
                { planName: "target" },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            assertEquals((result.details as { outcome: string }).outcome, "conversation");
            assertStringIncludes(resultText(result), "Why this scope?");
            assertStringIncludes(resultText(result), "Reply in chat");
            assertStringIncludes(resultText(result), "scope, behavior, a decision, or verification");
            assertStringIncludes(resultText(result), "When in doubt, revise.");
            assertStringIncludes(resultText(result), "do not call plan_written for an unchanged Plan");
            assertEquals(await fsReadFile(before.path, "utf8"), before.markdown);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                "ready_for_work",
            );
        } finally {
            await session.dispose();
        }
    });
});

test("plan_written reviews a canonical Plan from an unregistered linked checkout", async () => {
    await withRuntimeCommandFixture("plan-written-linked-", async ({ homeDir, alternateRoot }) => {
        const primary = await LINKED_REVIEW_GIT.checkout();
        const linked = join(alternateRoot, "linked");
        await git(primary, ["worktree", "add", "-b", "linked-review", linked]);
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot: linked });
        const handle = fixture.openRuntime("test", "linked-review-writer");
        try {
            await seedPlan(linked, "linked-only", "# Linked only\n\nReview the selected checkout.\n", {
                planId: "linked-only-id",
                classification: "PLANNED_CHANGE",
                status: "approved",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                affectedPaths: [],
            });
            const plan = await checkoutPlanDocuments.open(linked).load("linked-only");
            if (!plan) throw new Error("Linked Plan missing");
            assertEquals(existsSync(join(primary, "docs", "plans")), false);
            assertEquals((await inspectWorktreeRegistry(linked)).entries, []);
            const primaryHead = await git(primary, ["rev-parse", "HEAD"]);
            const primaryStatus = await git(primary, ["status", "--porcelain"]);
            let reviewed = false;
            handle.runtime.setInteractionAdapter(handle.adoptedSessionId, {
                requestInteraction: async (request) => {
                    if (request.type !== "plan_review") return { outcome: "canceled" };
                    assertEquals(request._meta?.planId, "linked-only-id");
                    assertEquals(request._meta?.planPath, plan.path);
                    assertEquals(request._meta?.expectedRevision, plan.revision);
                    assertEquals(request._meta?.displayedVersion, {
                        planId: "linked-only-id",
                        revision: plan.revision,
                    });
                    reviewed = true;
                    return {
                        outcome: "accepted",
                        _meta: { ...(await acceptCurrentReview(linked, "linked-only")) },
                    };
                },
            });
            const result = await handle.runtime.reviewSavedPlan(handle.adoptedSessionId, "linked-only-id");
            assertEquals(reviewed, true, JSON.stringify(result));
            assertEquals(result.kind, "saved");
            assertEquals(
                handle.runtime.getSessionSnapshot(handle.adoptedSessionId)?.workflowContext?.canReopenPlanReview,
                true,
            );
            const reference = fixture.store.getLastPlanReview(
                fixture.session.runwieldSessionId,
                fixture.project.projectId,
            );
            assertEquals(reference?.planId, "linked-only-id");
            assertEquals(reference?.planName, "linked-only");
            assertEquals(reference?.planningAgentName, "planner");
            assertEquals(
                fixture.store.listSessionArtifacts(fixture.session.runwieldSessionId).map((artifact) => artifact.path),
                ["plans/linked-only-id/context.md"],
            );
            assertEquals(
                (await checkoutPlanDocuments.open(linked).load("linked-only"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(existsSync(join(primary, "docs", "plans")), false);
            assertEquals(await git(primary, ["rev-parse", "HEAD"]), primaryHead);
            assertEquals(await git(primary, ["status", "--porcelain"]), primaryStatus);
            assertEquals((await inspectWorktreeRegistry(primary)).entries, []);
            assertEquals((await inspectWorktreeRegistry(linked)).entries, []);
            const layout = resolveProjectRuntimeLayout(linked);
            assertEquals(
                layout.primary.worktreeRegistryPath,
                resolveProjectRuntimeLayout(primary).primary.worktreeRegistryPath,
            );
            assertEquals(existsSync(join(layout.selected.internalRoot, WORKTREE_REGISTRY_FILE)), false);
        } finally {
            await handle.close();
            await fixture.cleanup();
            await fsRm(primary, { recursive: true, force: true });
        }
    });
});

test("submitting plain Plan text assigns identity before review", async () => {
    await withRuntimeCommandFixture("plain-plan-review-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: "plain-plan-review", cwd: projectRoot });
        let reviewed = false;
        session.setInteractionAdapter({
            requestInteraction: async (request) => {
                assertEquals(request.type, "plan_review");
                const plan = await checkoutPlanDocuments.open(projectRoot).load("plain");
                assertEquals(Boolean(plan?.attrs.planId), true);
                reviewed = true;
                return { outcome: "canceled" };
            },
        });
        try {
            await createPlanWrittenTool({ hostedSession: session }).execute(
                "submit-plain",
                { planName: "plain", contextMarkdown: "# Plain Plan\n\nImplement the change.\n" },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            assertEquals(reviewed, true);
        } finally {
            session.dispose();
        }
    });
});

import { renamePlan } from "@runwield/plans/checkout-plan-rename";

test("plan_written reviews the exact policy revision in the unfinished import without editing its checkout", async () => {
    const root = await LINKED_REVIEW_GIT.checkout();
    const session = new HostedSession({ id: "retained-policy-review", cwd: root });
    try {
        const fixture = await importUnfinishedPlanFixture(root, "legacy");
        const retained = await fsReadFile(fixture.checkoutPath);
        const documents = checkoutPlanDocuments.open(root);
        const before = await documents.evidenceById(fixture.planId);
        assertEquals(before.attrs.collaborationRecommendation, "autonomous");
        let review;
        session.setInteractionAdapter({
            requestInteraction: (request) => {
                if (request.type === "plan_review") {
                    review = {
                        planId: request._meta?.planId,
                        path: request._meta?.planPath,
                        revision: request._meta?.expectedRevision,
                    };
                }
                return { outcome: "canceled" };
            },
        });
        const result = await createPlanWrittenTool({ hostedSession: session }).execute(
            "legacy-policy",
            { planName: "legacy", collaborationRecommendation: "pair" },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        const plan = await documents.evidenceById(fixture.planId);
        assertEquals(review, { planId: fixture.planId, path: plan.path, revision: plan.revision }, resultText(result));
        assertEquals(plan.path, join(dirname(fixture.packagePath), "context.md"));
        assertEquals(plan.attrs.collaborationRecommendation, "pair");
        assertEquals(plan.body, before.body);
        ok(plan.revision !== before.revision);
        assertEquals(await fsReadFile(fixture.checkoutPath), retained);
    } finally {
        session.dispose();
        await fsRm(root, { recursive: true, force: true });
    }
});

test("hosted plan_written prepares the first review of a retained anonymous Sequence", async () => {
    await withRuntimeCommandFixture("retained-anonymous-sequence-", async ({ projectRoot }) => {
        await projects.checkout.admit(projectRoot);
        await withRetainedPlanFixture(projectRoot, async () => {
            const parentName = "sequence";
            const first = "sequence/first";
            const second = "sequence/second";
            const secondId = crypto.randomUUID();
            const directory = join(projectRoot, "docs/plans");
            await fsMkdir(join(directory, parentName), { recursive: true });
            await fsWriteFile(
                join(directory, `${parentName}.md`),
                "---\nclassification: PROJECT\ntype: sequence\nstatus: draft\n---\n# Sequence\n",
            );
            await fsWriteFile(
                join(directory, `${first}.md`),
                "---\nclassification: PLANNED_CHANGE\nparentPlan: sequence\norder: 1\nstatus: draft\n---\n# First\n",
            );
            const sibling = `---\nplanId: ${secondId}\nclassification: PLANNED_CHANGE\nparentPlan: sequence\norder: 2\nstatus: draft\n---\n# Second\n`;
            await fsWriteFile(join(directory, `${second}.md`), sibling);
            const documents = checkoutPlanDocuments.open(projectRoot);
            const session = new HostedSession({ id: "retained-anonymous-sequence", cwd: projectRoot });
            try {
                let reviews = 0;
                session.setInteractionAdapter({
                    requestInteraction: (request) => {
                        if (request.type === "plan_review") reviews++;
                        return { outcome: "canceled" };
                    },
                });
                const result = await createPlanWrittenTool({ hostedSession: session }).execute(
                    "first-retained-review",
                    {
                        planName: parentName,
                        plans: [{ planName: first, collaborationRecommendation: "pair" }, { planName: second }],
                    },
                    undefined,
                    undefined,
                    EXTENSION_CONTEXT,
                );
                assertEquals(reviews, 1, resultText(result));
                const parent = await documents.load(parentName);
                const child = await documents.load(first);
                assertEquals(Boolean(parent?.attrs.planId && child?.attrs.planId), true);
                assertEquals(new Set([parent?.attrs.planId, child?.attrs.planId, secondId]).size, 3);
                assertEquals(child?.attrs.collaborationRecommendation, "pair");
                assertEquals((await documents.load(second))?.markdown, sibling);
            } finally {
                session.dispose();
            }
        });
    });
});

test("plan_written reopens the changed approved child during Sequence review", async () => {
    await withRuntimeCommandFixture("sequence-child-reopen-", async ({ projectRoot }) => {
        const parentName = "sequence";
        const childName = "sequence/first";
        const siblingName = "sequence/second";
        const names = [parentName, childName, siblingName];
        await authorCheckoutPlan(projectRoot, {
            planName: parentName,
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        for (const [index, name] of [childName, siblingName].entries()) {
            await authorCheckoutPlan(projectRoot, {
                planName: name,
                parentPlan: parentName,
                contextMarkdown: `# Child ${index + 1}\n`,
                definition: { classification: "PLANNED_CHANGE", order: index + 1, executionAgent: "engineer" },
            });
        }
        for (const planName of names) await recordPlanEvent({ cwd: projectRoot, planName, event: "review_approved" });
        const child = (await checkoutPlanDocuments.open(projectRoot).load(childName))!;
        const session = new HostedSession({ id: "sequence-child-reopen", cwd: projectRoot });
        try {
            let reviews = 0;
            session.setInteractionAdapter({
                requestInteraction: (request) => {
                    if (request.type === "plan_review") reviews++;
                    return { outcome: "canceled" };
                },
            });
            const tool = createPlanWrittenTool({ hostedSession: session });
            const submit = () =>
                tool.execute(crypto.randomUUID(), { planName: parentName }, undefined, undefined, EXTENSION_CONTEXT);
            await submit();
            const revisedBody = "Revised child requirements\n=======\n";
            await fsWriteFile(child.path, revisedBody);
            const reopened = await submit();

            const updated = (await checkoutPlanDocuments.open(projectRoot).load(childName))!;
            assertEquals(reviews, 2, JSON.stringify(reopened));
            assertEquals(updated.attrs.planId, child.attrs.planId);
            assertEquals(updated.attrs.status, "draft");
            assertEquals(updated.body, revisedBody);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load(parentName))?.attrs.status, "approved");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load(siblingName))?.attrs.status, "approved");
        } finally {
            session.dispose();
        }
    });
});

test("plan_written prose revision preserves PROJECT metadata without planType or triage defaults", async () => {
    await withRuntimeCommandFixture("prose-plan-review-", async ({ projectRoot }) => {
        await authorCheckoutPlan(projectRoot, {
            planName: "epic",
            contextMarkdown: "# Epic\n",
            definition: {
                classification: "PROJECT",
                type: "epic",
                summary: "Saved summary",
                targetBranch: "main",
                order: 4,
            },
        });
        const before = (await checkoutPlanDocuments.open(projectRoot).load("epic"))!;
        const session = new HostedSession({ id: "prose-plan-review", cwd: projectRoot });
        let reviewed = false;
        session.setInteractionAdapter({
            requestInteraction: async (request) => {
                assertEquals(request.type, "plan_review");
                const plan = (await checkoutPlanDocuments.open(projectRoot).load("epic"))!;
                assertEquals(plan.attrs.classification, "PROJECT");
                assertEquals(plan.attrs.type, "epic");
                assertEquals(plan.attrs.summary, "Saved summary");
                assertEquals(plan.attrs.targetBranch, "main");
                assertEquals(plan.attrs.order, 4);
                assertEquals(plan.markdown, "# Revised Epic\n");
                reviewed = true;
                return { outcome: "canceled" };
            },
        });
        try {
            await createPlanWrittenTool({
                hostedSession: session,
                triageMeta: { classification: "PLANNED_CHANGE", summary: "Old triage" },
            }).execute(
                "revise-prose",
                { planName: "epic", contextMarkdown: "# Revised Epic\n", expectedRevision: before.revision },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            assertEquals(reviewed, true);
        } finally {
            session.dispose();
        }
    });
});

test("plan_written reads the saved prose and write token without opening review", async () => {
    await withRuntimeCommandFixture("plan-revision-token-", async ({ projectRoot }) => {
        const planName = "proposal";
        const initial = "# Original Plan\n";
        const ownerEdit = "# Original Plan\n\nKeep this owner edit.\n";
        await authorCheckoutPlan(projectRoot, { planName, contextMarkdown: initial });
        const session = new HostedSession({ id: "plan-revision-token", cwd: projectRoot });
        let reviews = 0;
        session.setInteractionAdapter({
            requestInteraction: (request) => {
                if (request.type === "plan_review") reviews++;
                return { outcome: "canceled" };
            },
        });
        const tool = createPlanWrittenTool({ hostedSession: session });
        const call = (params: Omit<Parameters<typeof tool.execute>[1], "planName">) =>
            tool.execute(crypto.randomUUID(), { planName, ...params }, undefined, undefined, EXTENSION_CONTEXT);
        async function readRevision(body: string) {
            const snapshot = resultText(await call({ readForRevision: true }));
            assertStringIncludes(snapshot, body);
            const token = snapshot.match(/^expectedRevision: "([^"]+)"$/m)?.[1];
            if (!token) throw new Error("Plan read did not return a write token.");
            return token;
        }
        try {
            const guessed = await call({ contextMarkdown: "# Wrong draft\n", expectedRevision: "5" });
            assertStringIncludes(resultText(guessed), "Plan changed on disk");
            assertStringIncludes(resultText(guessed), "readForRevision");
            assertStringIncludes(resultText(await call({ expectedRevision: "5" })), "contextMarkdown");
            const firstToken = await readRevision(initial);
            assertEquals(reviews, 0);

            await authorCheckoutPlan(projectRoot, {
                planName,
                contextMarkdown: ownerEdit,
                expectedRevision: firstToken,
            });
            const stale = await call({ contextMarkdown: "# Outdated draft\n", expectedRevision: firstToken });
            assertStringIncludes(resultText(stale), "Plan changed on disk");
            const freshToken = await readRevision(ownerEdit);
            assertEquals(reviews, 0);

            const revised = ownerEdit + "\nAdd the revised scope.\n";
            await call({ contextMarkdown: revised, expectedRevision: freshToken });
            assertEquals(reviews, 1);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load(planName))?.body, revised);
        } finally {
            session.dispose();
        }
    });
});

test("plan_written cannot revise a replacement for the Session's bound Plan", async () => {
    await withRuntimeCommandFixture("bound-plan-review-", async ({ projectRoot }) => {
        const draft = "# Original Plan\n";
        await authorCheckoutPlan(projectRoot, { planName: "proposal", contextMarkdown: draft });
        const original = (await checkoutPlanDocuments.open(projectRoot).load("proposal"))!;
        const session = new HostedSession({ id: "bound-plan-review", cwd: projectRoot });
        try {
            session.setWorkflowExecutionContext({ planName: "proposal", triageMeta: original.attrs });
            await renamePlan(projectRoot, original.attrs.planId!, "renamed", original.revision);
            await authorCheckoutPlan(projectRoot, { planName: "proposal", contextMarkdown: draft });
            const replacement = (await checkoutPlanDocuments.open(projectRoot).load("proposal"))!;
            assertEquals(replacement.revision, original.revision);
            await rejects(
                createPlanWrittenTool({ hostedSession: session }).execute(
                    "revise-bound",
                    { planName: "proposal", contextMarkdown: "# Changed\n", expectedRevision: original.revision },
                    undefined,
                    undefined,
                    EXTENSION_CONTEXT,
                ),
                /bound Plan identity changed/,
            );
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("proposal"))?.body, draft);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("renamed"))?.body, draft);
        } finally {
            session.dispose();
        }
    });
});

test("hosted plan_written refuses a retained Plan from another Session Project before review", async () => {
    await withRuntimeCommandFixture("retained-session-project-", async ({ projectRoot, alternateRoot }) => {
        const foreign = await projects.checkout.admit(alternateRoot);
        if (foreign.kind !== "existing") throw new Error("Expected an admitted second Project.");
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "proposal", "# Retained\n", {
                planId: crypto.randomUUID(),
                status: "draft",
                classification: "PLANNED_CHANGE",
            });
            const previous = (await checkoutPlanDocuments.open(projectRoot).load("proposal"))!;
            const session = new HostedSession({ id: "retained-session", cwd: projectRoot });
            session.setManagedMetadata({
                runwieldSessionId: session.id,
                projectId: foreign.identity.projectId,
                piSessionId: session.id,
                transcriptPath: join(alternateRoot, "session.jsonl"),
                generation: null,
                name: null,
                activeAgent: "planner",
                workflowContext: null,
            });
            try {
                await rejects(
                    createPlanWrittenTool({ hostedSession: session }).execute(
                        "foreign-retained-submission",
                        { planName: "proposal", executionAgent: "engineer", collaborationRecommendation: "autonomous" },
                        undefined,
                        undefined,
                        EXTENSION_CONTEXT,
                    ),
                    /another Session Project/,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("proposal"))?.revision,
                    previous.revision,
                );
                assertEquals(await fsReadFile(previous.path, "utf8"), previous.markdown);
            } finally {
                await session.dispose();
            }
        });
    });
});
