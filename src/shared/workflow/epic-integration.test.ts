import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import {
    inspectPlanFixtureController,
    seedPlan,
    seedPlanController,
    seedPlanState,
} from "../testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";
import { join } from "node:path";
import { setCustomSetting } from "@runwield/pi-ai/settings";

import { git } from "../git-test-fixture.ts";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";
import type { SemanticReviewPort } from "./validation-session-adapter.ts";
import { parseDiffFiles } from "@runwield/workflow/review";
import { createWorkRecordMnemotecaFixture } from "../work-records/test-fixtures/mnemoteca-port.ts";
import { buildPlanEventUpdates } from "@runwield/plans/lifecycle";
import { HostedSession } from "@runwield/session-runtime/host";
import { createPlanDeviationTool } from "../../tools/plan-deviation.ts";
import { addEntry, checkpointExecutionWorktree, listEntries } from "@runwield/project-runtime/test-fixtures";
import { projects } from "@runwield/projects";
import { recordIntegrationNotes, syncEpicChildPlanDeviations } from "@runwield/plans/epic-review-context";
import { readEpicDeliveryState, reconcileEpicDelivery, runEpicIntegrationGate } from "./epic-integration.ts";
import {
    type ReviewerCall,
    writePlan,
    childAttrs,
    repoFixture,
    epicWithPendingSecondChild,
    deliverSecondChild,
    scriptedReviewer,
    scriptedChecks,
    PASSING_CHECKS,
    gateSession,
} from "./epic-integration-test-fixture.ts";

type TaggedReviewDiffTool = NonNullable<IsolatedAgentSessionOptions["customTools"]>[number] & {
    __runwieldReviewDiffs: { full: string };
};

test("a validated child with pending publication does not complete the Epic", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        const state = await readEpicDeliveryState(repo, "epic");
        const reconciled = await reconcileEpicDelivery(repo, "epic");

        assertEquals(
            state?.children.map((child) => [child.name, child.settled]),
            [
                ["epic/01-first", true],
                ["epic/02-second", false],
            ],
        );
        assertEquals(reconciled.gateReady, false);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "ready_for_work");
        const { hostedSession } = gateSession();
        try {
            const result = await runEpicIntegrationGate({
                hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                semanticReviewPort: scriptedReviewer({ approved: true }),
                localCIPort: scriptedChecks(PASSING_CHECKS),
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            });
            assertEquals(result, {
                kind: "not_ready",
                reason: "Not every child of the Epic is delivered to the Epic branch yet.",
            });
        } finally {
            hostedSession.dispose();
        }
    });
});

test("delivering the last child to the Epic branch makes the Epic implemented", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);

        const reconciled = await reconcileEpicDelivery(repo, "epic");

        assertEquals(reconciled.gateReady, true);
        const epic = await checkoutPlanDocuments.open(repo).load("epic");
        assertEquals(epic?.attrs.status, "implemented");
        assert(epic?.attrs.implementedAt);
    });
});

for (const scenario of [
    { label: "controller", source: "controller" },
    { label: "committed Plan", source: "document" },
    { label: "controller alongside a contained validation stamp", source: "controller", stamp: "contained" },
    { label: "controller alongside an uncontained validation stamp", source: "controller", stamp: "uncontained" },
    { label: "committed Plan alongside an uncontained validation stamp", source: "document", stamp: "uncontained" },
] as const) {
    test(`Epic dependency preparation requires delivery evidence from the ${scenario.label} to reach the Epic branch`, async () => {
        const { repo, secondCommit } = await epicWithPendingSecondChild();
        await withRetainedPlanFixture(repo, async () => {
            await setCustomSetting("codereview", "none", "project", repo);
            const branch = "epic/epic";
            const child = "epic/02-second";
            const identity = { planId: "plan-child-2", planName: child };
            const path = `docs/plans/${child}.md`;
            const deps = ["02-second"];
            const read = async () => (await checkoutPlanDocuments.open(repo).siblingDependencies("epic", deps))[0];
            const prepare = async () =>
                (await checkoutWorkflowPreparation.prepareSelectedDependencies(repo, "epic", deps))[0];
            await git(repo, ["switch", branch]);
            const contained = await git(repo, ["rev-parse", "HEAD"]);
            const attrs = childAttrs(2);
            if ("stamp" in scenario) {
                attrs.validatedCommit = scenario.stamp === "contained" ? contained : secondCommit;
            }
            const evidence = {
                version: 1,
                mode: "worktree_merge",
                executionCommit: "stamp" in scenario && scenario.stamp === "uncontained" ? contained : secondCommit,
                targetBranch: branch,
                targetHeadBeforeMerge: contained,
            } as const;
            await writePlan(
                repo,
                child,
                attrs,
                "# Legacy child claims delivery",
                scenario.source === "document" ? `deliveryEvidence: ${JSON.stringify(evidence)}` : undefined,
            );
            await git(repo, ["add", "--", path]);
            await git(repo, ["commit", "-m", "Record the child Plan before its implementation lands"]);
            if (scenario.source === "controller")
                await seedPlanController(repo, identity, { deliveryEvidence: evidence });

            const committed = await fsReadFile(join(repo, path), "utf8");
            assertEquals((await read())?.state, "unverified");
            assertEquals((await prepare())?.state, "unverified");
            assertEquals((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt, undefined);
            if (scenario.source === "document") {
                await git(repo, ["remote", "add", "origin", join(repo, "unavailable-epic-origin.git")]);
                assertEquals((await prepare())?.state, "unverified");
                assertEquals((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt, undefined);
                await git(repo, ["remote", "remove", "origin"]);
            }

            const calls: ReviewerCall[] = [];
            const { hostedSession } = gateSession();
            const runGate = () =>
                runEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }, calls),
                    localCIPort: scriptedChecks(PASSING_CHECKS),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
            try {
                assertEquals((await runGate()).kind, "not_ready");
                assertEquals(calls, []);
                await git(repo, ["merge", "--no-ff", "-m", "Deliver implementation", "side"]);
                assertEquals((await read())?.state, "verified");
                assertEquals((await prepare())?.state, "verified");
                assertEquals((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt, undefined);
                assertEquals((await runGate()).kind, "passed");
                assertEquals(calls.length, 1);
                assertEquals(await fsReadFile(join(repo, path), "utf8"), committed);
            } finally {
                hostedSession.dispose();
            }
        });
    });
}

for (const scenario of [
    { status: "reviewed", stamp: "none", gate: "not_ready" },
    { status: "reviewed", stamp: "unpublished", gate: "not_ready" },
    { status: "validated", stamp: "unpublished", gate: "not_ready" },
    { status: "validated", stamp: "contained", gate: "passed" },
    { status: "validated", stamp: "none", gate: "passed", anonymous: true },
] as const) {
    const identity = "anonymous" in scenario ? "anonymous " : "";
    test(`Epic gate reads ${identity}${scenario.status} children with ${scenario.stamp} publication stamps`, async () => {
        const { repo, secondCommit } = await epicWithPendingSecondChild();
        await withRetainedPlanFixture(repo, async () => {
            await setCustomSetting("codereview", "none", "project", repo);
            await git(repo, ["switch", "epic/epic"]);
            const child = "epic/02-second";
            const document = `docs/plans/${child}.md`;
            const attrs = childAttrs(2, { status: scenario.status });
            if (scenario.stamp === "contained") attrs.validatedCommit = await git(repo, ["rev-parse", "HEAD"]);
            if (scenario.stamp === "unpublished") attrs.validatedCommit = secondCommit;
            if ("anonymous" in scenario) delete attrs.planId;
            await writePlan(repo, child, attrs, "# Second child requirements");
            await git(repo, ["add", "--", document]);
            await git(repo, ["commit", "-m", "Record second child state"]);

            const calls: ReviewerCall[] = [];
            const { hostedSession } = gateSession();
            const runGate = () =>
                runEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }, calls),
                    localCIPort: scriptedChecks(PASSING_CHECKS),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
            try {
                if ("anonymous" in scenario) {
                    await writePlan(repo, child, attrs, "# Unpublished anonymous requirements");
                    assertEquals(await readEpicDeliveryState(repo, "epic"), null);
                    const conflict = await runGate();
                    assertEquals(conflict.kind, "not_ready");
                    if (conflict.kind === "not_ready")
                        assertStringIncludes(conflict.reason, `Published Epic child ${child}`);
                    assertEquals(calls, []);
                    await writePlan(repo, child, attrs, "# Second child requirements");
                }
                const expectedDelivered = scenario.gate === "passed";
                const state = await readEpicDeliveryState(repo, "epic");
                assertEquals(state?.children.find(({ name }) => name === child)?.settled, expectedDelivered);
                if (expectedDelivered) {
                    assertEquals(state?.children.find(({ name }) => name === child)?.status, "verified");
                }
                assertEquals((await runGate()).kind, scenario.gate);
                assertEquals(calls.length, expectedDelivered ? 1 : 0);
            } finally {
                hostedSession.dispose();
            }
        });
    });
}

for (const collision of [
    {
        label: "a different Plan ID and parent",
        publishedId: "plan-child-2",
        localId: "unrelated-plan",
        parent: "other",
    },
    { label: "a different Plan ID and no parent", publishedId: "plan-child-2", localId: "unrelated-plan" },
    { label: "anonymous Plans with different parents", parent: "other" },
    {
        label: "a different Plan ID under the same Epic",
        publishedId: "plan-child-2",
        publishedStatus: "user_verified",
        localId: "unrelated-plan",
        parent: "epic",
    },
    { label: "distinct anonymous Plans under the same Epic", parent: "epic" },
] as const) {
    test(`an Epic gate reports a child identity conflict when primary has ${collision.label}`, async () => {
        const { repo } = await epicWithPendingSecondChild();
        await withRetainedPlanFixture(repo, async () => {
            await setCustomSetting("codereview", "none", "project", repo);
            const branch = "epic/epic";
            const child = "epic/02-second";
            const document = `docs/plans/${child}.md`;
            const target = join(repo, "published-family");
            await git(repo, ["worktree", "add", target, branch]);
            const status =
                "publishedStatus" in collision && collision.publishedStatus ? collision.publishedStatus : "draft";
            const pending = childAttrs(2, { status });
            if ("publishedId" in collision && collision.publishedId) pending.planId = collision.publishedId;
            else delete pending.planId;
            await writePlan(target, child, pending, "# Pending committed Epic child");
            await git(target, ["add", "--", document]);
            await git(target, ["commit", "-m", "Publish an unfinished child alongside its settled sibling"]);
            const head = await git(target, ["rev-parse", "HEAD"]);
            const published = await fsReadFile(join(target, document), "utf8");
            await git(repo, ["worktree", "remove", target]);

            const foreign = childAttrs(2, { status: "user_verified" });
            if ("localId" in collision && collision.localId) foreign.planId = collision.localId;
            else delete foreign.planId;
            if ("parent" in collision && collision.parent) foreign.parentPlan = collision.parent;
            else delete foreign.parentPlan;
            await writePlan(repo, child, foreign, "# Unrelated local Plan and user edits");
            const local = await fsReadFile(join(repo, document), "utf8");
            const state = await readEpicDeliveryState(repo, "epic");
            assertEquals(state, null);

            const { hostedSession } = gateSession();
            const calls: ReviewerCall[] = [];
            try {
                const result = await runEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }, calls),
                    localCIPort: scriptedChecks(PASSING_CHECKS),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
                assertEquals(result.kind, "not_ready");
                if (result.kind === "not_ready") assertStringIncludes(result.reason, `Published Epic child ${child}`);
                assertEquals(calls, []);
            } finally {
                hostedSession.dispose();
            }
            assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "ready_for_work");
            assertEquals(await fsReadFile(join(repo, document), "utf8"), local);
            assertEquals(await git(repo, ["rev-parse", branch]), head);
            assertEquals(await git(repo, ["show", `${head}:${document}`]), published);
        });
    });
}

for (const lifecycle of [
    { published: "user_verified", active: "in_progress", gate: "not_ready" },
    { published: "draft", active: "user_verified", gate: "passed" },
] as const) {
    test(`Epic gate reads a renamed child's active ${lifecycle.active} state over published ${lifecycle.published}`, async () => {
        const { repo } = await epicWithPendingSecondChild();
        await withRetainedPlanFixture(repo, async () => {
            await deliverSecondChild(repo);
            await setCustomSetting("codereview", "none", "project", repo);
            const oldName = "epic/02-second";
            const publishedName = "epic/02-renamed";
            const branch = "epic/epic";
            const checkout = join(repo, "running-child");
            const baseCommit = await git(repo, ["rev-parse", "HEAD"]);
            await git(repo, ["switch", branch]);
            await writePlan(repo, publishedName, childAttrs(2, { status: lifecycle.published }), "# Published child");
            await git(repo, ["add", "--", `docs/plans/${publishedName}.md`]);
            await git(repo, ["commit", "-m", "Publish the new child name"]);
            const targetHead = await git(repo, ["rev-parse", "HEAD"]);
            await git(repo, ["switch", "main"]);
            await git(repo, ["worktree", "add", "-b", "running-child", checkout, baseCommit]);
            const binding = await projects.checkout.admit(checkout);
            assert(binding.kind === "existing");
            await writePlan(checkout, oldName, childAttrs(2, { status: lifecycle.active }), "# Active child edits");
            await addEntry(repo, {
                id: "running-alias",
                checkoutId: binding.identity.checkoutId,
                path: checkout,
                branch: "running-child",
                baseBranch: branch,
                baseRef: `refs/heads/${branch}`,
                baseCommit,
                planName: oldName,
                planId: "plan-child-2",
                status: "active",
                createdAt: "2026-01-01",
                updatedAt: "2026-01-01",
            });
            const savedPath = join(checkout, "docs/plans", `${oldName}.md`);
            const original = await fsReadFile(savedPath, "utf8");
            const state = await readEpicDeliveryState(repo, "epic");
            assertEquals(
                state?.children.map(({ name, status, settled }) => [name, status, settled]),
                [
                    ["epic/01-first", "verified", true],
                    [publishedName, lifecycle.active, lifecycle.gate === "passed"],
                ],
            );
            assertEquals(state?.allSettled, lifecycle.gate === "passed");
            const calls: ReviewerCall[] = [];
            const { hostedSession } = gateSession();
            try {
                const result = await runEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }, calls),
                    localCIPort: scriptedChecks(PASSING_CHECKS),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
                assertEquals(result.kind, lifecycle.gate);
                assertEquals(calls.length, lifecycle.gate === "passed" ? 1 : 0);
            } finally {
                hostedSession.dispose();
            }
            assertEquals(await git(repo, ["rev-parse", branch]), targetHead);
            assertEquals(await fsReadFile(savedPath, "utf8"), original);
            assertEquals((await listEntries(repo)).find(({ id }) => id === "running-alias")?.planName, oldName);
        });
    });
}

test("the mixed Epic gate requires independent delivery proof on the child's recorded target", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);
        await setCustomSetting("codereview", "none", "project", repo);
        const epicHead = await git(repo, ["rev-parse", "epic/epic"]);
        const independentBase = await git(repo, ["rev-parse", "main"]);
        await git(repo, ["switch", "-c", "child-target"]);
        await fsWriteFile(join(repo, "separate.js"), "export const separate = true;\n");
        await git(repo, ["add", "separate.js"]);
        await git(repo, ["commit", "-m", "Deliver independently of the Epic"]);
        const independentCommit = await git(repo, ["rev-parse", "HEAD"]);
        await git(repo, ["switch", "main"]);

        const child = "epic/03-independent";
        const documents = checkoutPlanDocuments.open(repo);
        await seedPlan(repo, child, "# Independent child", {
            classification: "PLANNED_CHANGE",
            planId: "independent-child",
            status: "verified",
            parentPlan: "epic",
            order: 3,
            targetBranch: "child-target",
            inheritEpicTargetBranch: false,
        });
        for (const recordedCommit of [undefined, epicHead, independentCommit]) {
            const existing = await documents.load(child);
            assert(existing);
            if (recordedCommit) {
                await seedPlanState(
                    repo,
                    child,
                    {
                        deliveryEvidence: {
                            version: 1,
                            mode: "worktree_merge",
                            targetBranch: "child-target",
                            executionCommit: recordedCommit,
                            targetHeadBeforeMerge: independentBase,
                        },
                    },
                    {},
                    { expectedRevision: existing.revision },
                );
            }
            const reconciliation = await reconcileEpicDelivery(repo, "epic");
            assertEquals(
                reconciliation.state?.children.map(({ name, settled }) => [name, settled]),
                [
                    ["epic/01-first", true],
                    ["epic/02-second", true],
                    [child, recordedCommit === independentCommit],
                ],
            );
            assertEquals(reconciliation.gateReady, recordedCommit === independentCommit);
        }

        const { hostedSession } = gateSession();
        const reviewerCalls: ReviewerCall[] = [];
        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }, reviewerCalls),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result, { kind: "passed", commit: epicHead });
        assertStringIncludes(reviewerCalls[0].userRequest, "independent target child-target");
        assertEquals(reviewerCalls[0].userRequest.includes("separate.js"), false);
        assertEquals(await git(repo, ["rev-parse", "epic/epic"]), epicHead);
    });
});

for (const historicalStatus of ["verified", "validated"] as const) {
    test(`independent Epic delivery keeps current claims when the target has an older same-ID ${historicalStatus} Plan`, async () => {
        const { repo } = await epicWithPendingSecondChild();
        await withRetainedPlanFixture(repo, async () => {
            await deliverSecondChild(repo);
            const child = "epic/03-independent";
            const branch = "child-target";
            const path = `docs/plans/${child}.md`;
            const identity = { planId: "independent-current", planName: child };
            const attrs = childAttrs(3, {
                planId: identity.planId,
                targetBranch: branch,
                inheritEpicTargetBranch: false,
            });

            await git(repo, ["switch", "-c", branch]);
            const baseline = await git(repo, ["rev-parse", "HEAD"]);
            await writePlan(
                repo,
                child,
                { ...attrs, status: historicalStatus, validatedCommit: baseline },
                "# Older Plan",
            );
            await git(repo, ["add", "--", path]);
            await git(repo, ["commit", "-m", "Publish previous Plan generation"]);
            const origin = join(repo, "independent-origin.git");
            await git(repo, ["init", "--bare", origin]);
            await git(repo, ["remote", "add", "origin", origin]);
            await git(repo, ["push", "origin", branch, "epic/epic"]);
            await git(repo, ["commit", "--allow-empty", "-m", "Validate the current generation locally"]);
            const current = await git(repo, ["rev-parse", "HEAD"]);
            await git(repo, ["switch", "main"]);
            await writePlan(repo, child, { ...attrs, validatedCommit: current }, "# Current owner document");
            await seedPlanController(repo, identity, {
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: baseline,
                    targetBranch: branch,
                    targetHeadBeforeMerge: baseline,
                },
            });

            const owner = await fsReadFile(join(repo, path), "utf8");
            const documents = checkoutPlanDocuments.open(repo);
            const dependencies = ["03-independent"];
            const prepare = async () =>
                (await checkoutWorkflowPreparation.prepareSelectedDependencies(repo, "epic", dependencies))[0];
            const unsettled = async () =>
                (await readEpicDeliveryState(repo, "epic"))?.children.find(({ name }) => name === child)?.settled;
            assertEquals(await unsettled(), false);

            // Even a local branch and cached upstream ref with both commits cannot prove a fresh remote delivery.
            await git(repo, ["update-ref", `refs/remotes/origin/${branch}`, current]);
            const location = await checkoutPlanLocations.inspect(repo, child);
            assertEquals(location.plan?.markdown, owner);
            assertEquals(location.planningNotStarted ?? false, historicalStatus === "validated");
            assertEquals((await prepare())?.state, "unverified");
            assertEquals((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt, undefined);
            const pending = await reconcileEpicDelivery(repo, "epic");
            assertEquals(pending.state?.children.find(({ name }) => name === child)?.settled, false);
            assertEquals(pending.gateReady, false);
            assertEquals((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt, undefined);
            assertEquals((await documents.load(child))?.markdown, owner);

            await git(repo, ["push", "origin", branch]);
            assertEquals((await prepare())?.state, "verified");
            assert((await inspectPlanFixtureController(repo, identity))?.state.verifiedAt);
            const delivered = await reconcileEpicDelivery(repo, "epic");
            assertEquals(delivered.state?.children.find(({ name }) => name === child)?.settled, true);
            assertEquals(delivered.gateReady, true);
            assertEquals((await documents.load(child))?.markdown, owner);
        });
    });
}

test("the integration gate validates the exact Epic branch head", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        await deliverSecondChild(repo);
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        const { hostedSession } = gateSession();
        const reviewerCalls: ReviewerCall[] = [];
        const checkCwds: string[] = [];

        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }, reviewerCalls),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS, checkCwds),
        });

        assertEquals(result, { kind: "passed", commit: head });
        const epic = await checkoutPlanDocuments.open(repo).load("epic");
        assertEquals(epic?.attrs.status, "reviewed");
        assertEquals(epic?.attrs.validatedCommit, head);
        // Checks and review ran in the gate's own checkout of that commit, which is gone afterwards.
        assertEquals(checkCwds.length, 1);
        assertEquals(reviewerCalls[0].cwd, checkCwds[0]);
        assertStringIncludes(reviewerCalls[0].userRequest, "Ship first and second together.");
        assertStringIncludes(reviewerCalls[0].userRequest, "epic/02-second");
        assertEquals((await git(repo, ["worktree", "list"])).split("\n").length, 1);
        // RunWield does not merge the Epic into the primary branch.
        assertEquals(
            await git(repo, ["merge-base", "--is-ancestor", head, "main"]).catch(() => "not merged"),
            "not merged",
        );
    });
});

test("an integration review nudge keeps one controller request identity and a new gate gets another", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        const controllerRequestIds: Array<string | undefined> = [];
        const accepted = scriptedReviewer({ approved: true });
        let calls = 0;
        const port: SemanticReviewPort = {
            runIsolatedAgentSession: async (options: IsolatedAgentSessionOptions) => {
                calls += 1;
                controllerRequestIds.push(options.controllerRequestId);
                // The first attempt returns without review_complete, so the gate regenerates its nudge.
                if (calls === 1) return [];
                return await accepted.runIsolatedAgentSession(options);
            },
        };

        const first = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: port,
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(first.kind, "passed");
        assertEquals(calls, 2);
        assertEquals(typeof controllerRequestIds[0], "string");
        assertEquals((controllerRequestIds[0] || "").length > 0, true);
        assertEquals(controllerRequestIds[1], controllerRequestIds[0]);

        // A later commit makes the gate stale, and the next review is a different review.
        await git(repo, ["switch", "epic/epic"]);
        await fsWriteFile(join(repo, "late.js"), "export const late = true;\n");
        await git(repo, ["add", "late.js"]);
        await git(repo, ["commit", "-m", "late change"]);
        await git(repo, ["switch", "main"]);
        await reconcileEpicDelivery(repo, "epic");
        const second = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: port,
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(second.kind, "passed");
        assertEquals(controllerRequestIds.length, 3);
        assertEquals(controllerRequestIds[2] === controllerRequestIds[0], false);
    });
});

test("a new commit on the Epic branch makes a passed gate stale", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        await git(repo, ["switch", "epic/epic"]);
        await fsWriteFile(join(repo, "late.js"), "export const late = true;\n");
        await git(repo, ["add", "late.js"]);
        await git(repo, ["commit", "-m", "late change"]);
        await git(repo, ["switch", "main"]);

        const reconciled = await reconcileEpicDelivery(repo, "epic");

        assertEquals(reconciled.status, "implemented");
        assertEquals(reconciled.gateReady, true);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.validatedCommit, undefined);
    });
});

test("integration findings produce a report and a draft repair child on the Epic branch", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);
        // This child exists only on the target branch. Its filename must not allocate order 100.
        await git(repo, ["switch", "epic/epic"]);
        await writePlan(repo, "epic/99-target-only", childAttrs(40, { status: "user_verified" }), "# Target only");
        await git(repo, ["add", "docs/plans/epic/99-target-only.md"]);
        await git(repo, ["commit", "-m", "target-only child"]);
        await git(repo, ["switch", "main"]);
        assertEquals(
            (await readEpicDeliveryState(repo, "epic"))?.children.find((child) => child.name === "epic/99-target-only")
                ?.order,
            40,
        );
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        const { hostedSession } = gateSession();

        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({
                approved: false,
                findings: [
                    {
                        title: "second.js never calls first.js",
                        requirement: "Ship first and second together.",
                        evidence: "second.js:1",
                        status: "new",
                    },
                ],
            }),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks({ kind: "completed", exitCode: 1, output: "1 test failed" }),
        });

        if (result.kind !== "findings") throw new Error(`Expected findings, got ${result.kind}`);
        assertEquals(result.commit, head);
        const epic = await checkoutPlanDocuments.open(repo).load("epic");
        assertEquals(epic?.attrs.status, "implemented");
        assertEquals(epic?.attrs.epicIntegrationReport, "docs/plans/epic/integration-report.md");
        const report = await fsReadFile(join(repo, "docs/plans/epic/integration-report.md"), "utf8");
        assertStringIncludes(report, "second.js never calls first.js");
        assertStringIncludes(report, "1 test failed");
        // The repair child is an ordinary draft under the Epic, already on the Epic branch for Planner.
        const repairName = result.repairChild.childPlanName || "";
        assertEquals(result.repairChild.kind, "plan");
        const repair = await checkoutPlanDocuments.open(repo).load(repairName);
        assertEquals(repair?.attrs.status, "draft");
        assertEquals(repair?.attrs.parentPlan, "epic");
        assertEquals(repair?.attrs.targetBranch, "epic/epic");
        assertEquals(repair?.attrs.order, 41);
        assertEquals(repairName, "epic/repair-integration-findings");
        assertStringIncludes(repair?.markdown || "", "second.js never calls first.js");
        const onBranch = await git(repo, ["ls-tree", "-r", "--name-only", "epic/epic", "docs/plans/epic"]);
        assertStringIncludes(onBranch, `${repairName}.md`.replace(/^/, "docs/plans/"));
        // The automatic gate still waits for delivery of the repair child.
        assertEquals((await reconcileEpicDelivery(repo, "epic")).gateReady, false);
    });
});

test("the gate does not run before every child is delivered", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        const { hostedSession } = gateSession();

        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });

        assertEquals(result.kind, "not_ready");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "ready_for_work");
    });
});

test("Epic gate events apply only to Epics and a pass must name the checked commit", async () => {
    const epic = { classification: "PROJECT" as const, status: "implemented" as const };
    assertEquals(
        buildPlanEventUpdates("epic_integration_passed", "implemented", { triageMeta: epic, integrationCommit: "abc" })
            .validatedCommit,
        "abc",
    );
    await assertRejects(
        () =>
            Promise.resolve().then(() =>
                buildPlanEventUpdates("epic_integration_passed", "implemented", { triageMeta: epic }),
            ),
        Error,
        "requires integrationCommit",
    );
    await assertRejects(
        () =>
            Promise.resolve().then(() =>
                buildPlanEventUpdates("epic_children_delivered", "ready_for_work", {
                    triageMeta: { classification: "PLANNED_CHANGE", status: "ready_for_work" },
                }),
            ),
        Error,
        "can only apply to PROJECT Epic plans",
    );
});

test("review_complete carries an Epic child's Integration Notes without blocking approval", async () => {
    const { createReviewCompletedTool } = await import("../../tools/review-complete.ts");
    const { hostedSession } = gateSession();
    const tool = createReviewCompletedTool({ hostedSession });
    type Details = { outcome?: string; integrationNotes?: Array<{ check: string; where: string }> };
    const execute = tool.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
    ) => Promise<{ details: Details }>;

    const { details } = await execute("review-1", {
        approved: true,
        integrationNotes: [{ check: "  Child 3 must read the new index  ", where: "index.ts" }, { check: "   " }],
    });

    assertEquals(details.outcome, "approved");
    assertEquals(details.integrationNotes, [{ check: "Child 3 must read the new index", where: "index.ts" }]);
});

test("a reviewed Epic becomes verified only after its checked work reaches the final target", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals((await reconcileEpicDelivery(repo, "epic")).status, "reviewed");
        // The user's external merge is the boundary; the integration gate never merges it.
        await git(repo, ["merge", "--no-ff", "epic/epic", "-m", "Deliver Epic"]);
        assertEquals((await reconcileEpicDelivery(repo, "epic")).status, "verified");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "verified");
    });
});

test("the gate installs fresh-checkout dependencies before checks and review", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        // Project setup can be configured after the Epic branch was created.
        await setCustomSetting("worktree_setup_command", "printf installed > dependency.txt", "project", repo);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        const accepted = scriptedReviewer({ approved: true });
        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: {
                runIsolatedAgentSession: async (options) => {
                    assertEquals(await fsReadFile(join(options.cwd, "dependency.txt"), "utf8"), "installed");
                    return accepted.runIsolatedAgentSession(options);
                },
            },
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: {
                run: async ({ cwd }) => {
                    assertEquals(await fsReadFile(join(cwd, "dependency.txt"), "utf8"), "installed");
                    return PASSING_CHECKS;
                },
            },
        });
        assertEquals(result.kind, "passed");
        assertEquals((await git(repo, ["worktree", "list"])).split("\n").length, 1);
    });
});

test("the gate initializes submodules before running project setup", async () => {
    await withProcessGlobalTestLock(async () => {
        const previous = process.env.GIT_ALLOW_PROTOCOL;
        process.env.GIT_ALLOW_PROTOCOL = "file";
        try {
            const { repo } = await epicWithPendingSecondChild();
            await withRetainedPlanFixture(repo, async () => {
                const vendor = await repoFixture.checkout();
                await git(repo, ["switch", "epic/epic"]);
                await git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", vendor, "third_party/vendor"]);
                await git(repo, ["add", ".gitmodules", "third_party/vendor"]);
                await git(repo, ["commit", "-m", "vendor dependency"]);
                await git(repo, ["switch", "main"]);
                await setCustomSetting("codereview", "none", "project", repo);
                await setCustomSetting(
                    "worktree_setup_command",
                    "cat third_party/vendor/README.md > dependency.txt",
                    "project",
                    repo,
                );
                await deliverSecondChild(repo);
                const { hostedSession } = gateSession();
                const result = await runEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                    localCIPort: {
                        run: async ({ cwd }) => {
                            assertEquals(await fsReadFile(join(cwd, "dependency.txt"), "utf8"), "# Fixture\n");
                            return PASSING_CHECKS;
                        },
                    },
                });
                assertEquals(result.kind, "passed");
                assertEquals((await git(repo, ["worktree", "list"])).split("\n").length, 1);
            });
        } finally {
            if (previous === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
            else process.env.GIT_ALLOW_PROTOCOL = previous;
        }
    });
});

test("failed gate setup pauses without checks, review, or a repair child", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("worktree_setup_command", "echo setup-failed >&2; exit 7", "project", repo);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        const reviewerCalls: ReviewerCall[] = [];
        const checkCwds: string[] = [];
        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }, reviewerCalls),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS, checkCwds),
        });
        assertEquals(result.kind, "paused");
        if (result.kind === "paused") assertStringIncludes(result.reason, "setup-failed");
        assertEquals(checkCwds, []);
        assertEquals(reviewerCalls, []);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "implemented");
        assertEquals(await checkoutPlanDocuments.open(repo).load("epic/03-repair-integration-findings"), null);
        assertEquals((await git(repo, ["worktree", "list"])).split("\n").length, 1);
    });
});

test("integration review uses Epic requirements from the checked branch, not primary", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        const epicPath = join(repo, "docs/plans/epic.md");
        await fsWriteFile(
            epicPath,
            (await fsReadFile(epicPath, "utf8")).replace(
                "Ship first and second together.",
                "Stale primary requirements.",
            ),
        );
        await git(repo, ["add", "docs/plans/epic.md"]);
        await git(repo, ["commit", "-m", "stale primary requirements"]);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        const calls: ReviewerCall[] = [];
        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }, calls),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result.kind, "passed");
        assertStringIncludes(calls[0].userRequest, "Ship first and second together.");
        assertEquals(calls[0].userRequest.includes("Stale primary requirements."), false);
    });
});

test("a missing branch Epic pauses rather than reviewing the primary document", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "epic/epic"]);
        await git(repo, ["rm", "docs/plans/epic.md"]);
        await git(repo, ["commit", "-m", "remove branch Epic"]);
        await git(repo, ["switch", "main"]);
        await deliverSecondChild(repo);
        const { hostedSession } = gateSession();
        const calls: ReviewerCall[] = [];
        const cwds: string[] = [];
        const result = await runEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }, calls),
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            localCIPort: scriptedChecks(PASSING_CHECKS, cwds),
        });
        assertEquals(result.kind, "paused");
        if (result.kind === "paused") assertStringIncludes(result.reason, "Epic document is missing");
        assertEquals(calls, []);
        assertEquals(cwds, []);
        assertEquals((await git(repo, ["worktree", "list"])).split("\n").length, 1);
    });
});

test("child deviations and Integration Notes travel through delivery to the branch-head integration review", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await setCustomSetting("codereview", "none", "project", repo);
        await deliverSecondChild(repo);
        const primaryBefore = (await checkoutPlanDocuments.open(repo).load("epic"))!.markdown;
        const executionRoot = `${repo}-child`;
        await git(repo, ["worktree", "add", "-b", "worktree/deviation", executionRoot, "epic/epic"]);
        await enterProjectRuntime(executionRoot);
        const session = new HostedSession({
            id: "epic-child-deviation",
            cwd: repo,
            interactionAdapter: {
                supportsInteraction: () => true,
                requestInteraction: () => ({ outcome: "accepted", value: true }),
            },
        });
        session.setActiveExecutionWorkflow({
            planName: "epic/01-first",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            projectRoot: repo,
            executionCwd: executionRoot,
            executionMode: "worktree",
            worktreeBranch: "worktree/deviation",
            worktreeId: "child-deviation-attempt",
        });
        try {
            const tool = createPlanDeviationTool({ hostedSession: session });
            type DeviationContext = Parameters<typeof tool.execute>[4];
            const result = await tool.execute(
                "child-scope-change",
                {
                    supersededRequirement: "Ship first and second together.",
                    replacementRequirement: "Ship first only; omit the second outcome.",
                    reason: "The user removed the second outcome.",
                },
                undefined,
                undefined,
                {} as DeviationContext,
            );
            assertEquals(result.details?.decision, "recorded");
            await fsRm(join(executionRoot, "second.js"));
            await recordIntegrationNotes(executionRoot, "epic", "epic/01-first", [
                { check: "First is usable without second", where: "first.js" },
            ]);
            assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.markdown, primaryBefore);
            // A lost projection is rebuilt before checkpointing, just as publication does.
            const epic = (await checkoutPlanDocuments.open(executionRoot).load("epic"))!;
            await fsWriteFile(epic.path, primaryBefore);
            assertEquals(await syncEpicChildPlanDeviations(executionRoot, "epic/01-first"), "docs/plans/epic.md");
            await recordIntegrationNotes(executionRoot, "epic", "epic/01-first", [
                { check: "First is usable without second", where: "first.js" },
            ]);
            await checkpointExecutionWorktree({
                worktreePath: executionRoot,
                branch: "worktree/deviation",
                planName: "epic/01-first",
            });
            await git(repo, ["switch", "epic/epic"]);
            await git(repo, ["merge", "--no-ff", "-m", "deliver deviation and notes", "worktree/deviation"]);
            await git(repo, ["switch", "main"]);
            assertEquals(await git(repo, ["ls-tree", "--name-only", "epic/epic", "--", "second.js"]), "");
            const branchDoc = await git(repo, ["show", "epic/epic:docs/plans/epic.md"]);
            assertStringIncludes(branchDoc, "Replacement requirement: Ship first only; omit the second outcome.");
            assertStringIncludes(branchDoc, "First is usable without second");
            assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.markdown, primaryBefore);

            const calls: ReviewerCall[] = [];
            const { hostedSession } = gateSession();
            const gate = await runEpicIntegrationGate({
                hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                semanticReviewPort: scriptedReviewer(
                    {
                        approved: true,
                        advisories: [
                            {
                                title: "Second outcome removed by epic/01-first",
                                detail: "Ship first and second together is replaced by the user-confirmed child deviation.",
                            },
                        ],
                    },
                    calls,
                ),
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                localCIPort: scriptedChecks(PASSING_CHECKS),
            });
            assertEquals(gate.kind, "passed");
            assertStringIncludes(calls[0].userRequest, "### Child Plan Deviations");
            assertStringIncludes(calls[0].userRequest, "lists user-confirmed replacements");
            assertStringIncludes(
                calls[0].userRequest,
                "Replacement requirement: Ship first only; omit the second outcome.",
            );
            assertStringIncludes(calls[0].userRequest, "First is usable without second");
        } finally {
            session.dispose();
            await git(repo, ["worktree", "remove", "--force", executionRoot]);
        }
    });
});

test("integration review keeps readable file headers with user prefix settings", async () => {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);
        await setCustomSetting("codereview", "none", "project", repo);
        await git(repo, ["config", "diff.noprefix", "true"]);
        await git(repo, ["config", "color.diff", "always"]);
        const { hostedSession } = gateSession();
        const reviewer = scriptedReviewer({ approved: true });
        try {
            const result = await runEpicIntegrationGate({
                hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                localCIPort: scriptedChecks(PASSING_CHECKS),
                semanticReviewPort: {
                    runIsolatedAgentSession: async (options) => {
                        const diffTool = options.customTools?.find((tool) => tool.name === "review_diff");
                        const full = (diffTool as TaggedReviewDiffTool).__runwieldReviewDiffs.full;
                        const paths = parseDiffFiles(full).map((file) => file.path);
                        assertEquals(paths.includes("first.js"), true);
                        assertEquals(paths.includes("second.js"), true);
                        return await reviewer.runIsolatedAgentSession(options);
                    },
                },
            });
            assertEquals(result.kind, "passed");
        } finally {
            hostedSession.dispose();
            await fsRm(repo, { recursive: true });
        }
    });
});
