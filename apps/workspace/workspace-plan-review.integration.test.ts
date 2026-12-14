import { openRegisteredPlanDocuments } from "@runwield/plans/registered-documents";
import { archivePlan } from "@runwield/plans/testing/checkout-archive";
import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hashPlanBody } from "@runwield/plans/format";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { openOwnerCoordinationDatabase } from "@runwield/resources/owner-database";
import { getWorkspaceSearchRefreshMarker } from "@runwield/resources/workspace-search-refresh";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import type { PlanReviewDecisionInput, SequenceReviewPresentation } from "@runwield/plans/lifecycle";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import {
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
    PlanReviewRecoveryRequiredError,
    refreshPlanReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { getPlanReviewOperationReference } from "@runwield/plans/retained-plan-review";

import { configureFixtureIdentity, git } from "../../test-support/git-test-fixture.ts";
import { getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import {
    seedPlan as savePlan,
    seedPlanController,
} from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import {
    importUnfinishedPlanFixture,
    withRetainedPlanFixture,
} from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { withExistingRuntimeInteraction } from "./testing/live-interaction-fixture.ts";
import { packageFixture } from "../../test-support/integration/plans/testing/plan-package-fixture.ts";

// Real owner Session, HTTP routes and Plan reads; only the model turn waits at its boundary.
test("Workspace Plan review carries revision history, returns feedback to Core, and settles into Plan home", async () => {
    await withRuntimeCommandFixture("workspace-plan-review-http-", async (fixture) => {
        await savePlan(fixture.projectRoot, "review-plan", "# Scope\n\nRevised requirement.\n", {
            planId: "review-plan",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review revised scope",
                _meta: {
                    planId: "review-plan",
                    planName: "review-plan",
                    planningAgentName: "planner",
                    classification: "PLANNED_CHANGE",
                    expectedStatus: "draft",
                    previousPlan: "# Scope\n\nOriginal requirement.\n",
                    planVersions: [
                        { plan: "# Scope\n\nOriginal requirement.\n" },
                        { plan: "# Scope\n\nRevised requirement.\n" },
                    ],
                },
            },
            async ({ app, origin, cookie, csrf, reference, service, response }) => {
                const path = `/projects/${reference.projectId}/plans/review-plan?session=${reference.runwieldSessionId}&operation=${reference.operationId}&interaction=${reference.interactionId}`;
                const read = () => app.handler()(new Request(origin + path, { headers: { cookie } }));
                const page = await read();
                assertEquals(page.status, 200);
                const html = await page.text();
                assertStringIncludes(html, "Original requirement.");
                assertStringIncludes(html, "Revised requirement.");
                assertStringIncludes(html, "interactionAnswerUrl");
                const displayedRevision = (document: string) =>
                    document
                        .replaceAll("&quot;", '"')
                        .match(/"documentRevision"\s*:\s*(?:\[0,\s*)?"([a-f0-9]{64})"/)?.[1];
                const oldRevision = displayedRevision(html);
                assert(oldRevision);
                const plan = (await checkoutPlanDocuments.open(fixture.projectRoot).load("review-plan"))!;
                await savePlan(fixture.projectRoot, "review-plan", "# Scope\n\nNew requirements.\n", plan.attrs, {
                    expectedRevision: plan.revision,
                });
                const refreshed = await (await read()).text();
                const documentRevision = displayedRevision(refreshed);
                assert(documentRevision && documentRevision !== oldRevision);
                assertStringIncludes(refreshed, "New requirements.");
                const request = (requestId: string, revision?: string, interactionId = reference.interactionId) =>
                    new Request(
                        `${origin}/api/owner/projects/${reference.projectId}/session-operations/${reference.operationId}/interactions/${interactionId}/answer`,
                        {
                            method: "POST",
                            headers: { cookie, "x-runwield-csrf": csrf, "content-type": "application/json", origin },
                            body: JSON.stringify({
                                requestId,
                                response: {
                                    outcome: "accepted",
                                    _meta: {
                                        approved: false,
                                        feedback: "Clarify the revised requirement.",
                                        documentRevision: revision,
                                    },
                                },
                            }),
                        },
                    );
                assertEquals((await app.handler()(request("missing-revision"))).status, 409);
                assertEquals((await app.handler()(request("stale-revision", oldRevision))).status, 409);
                const answered = await app.handler()(request("review-feedback", documentRevision));
                assertEquals(answered.status, 202, await answered.clone().text());
                assertEquals((await response)._meta?.feedback, "Clarify the revised requirement.");
                assertEquals(await service.getLivePlanReview({ ...reference, planId: "review-plan" }), null);
                // The browser allocates a new request ID when the shown revision or answer has changed.
                const changed = await app.handler()(request("changed-after-review", oldRevision));
                assertEquals(changed.status, 409);
                assertStringIncludes(await changed.text(), "reopen the review");
                const unrelated = await app.handler()(
                    request("unrelated-after-review", undefined, "different-interaction"),
                );
                assertEquals(unrelated.status, 409);
                assertEquals((await unrelated.text()).includes("reopen the review"), false);
                const settled = await read();
                assertEquals(settled.status, 200);
                const settledHtml = await settled.text();
                assertStringIncludes(settledHtml, "New requirements.");
                assertEquals(settledHtml.includes("interactionAnswerUrl"), false);
                assertEquals(settledHtml.includes("PlanHomeSurface"), true);
            },
        );
    });
});

test("owner Plan review keeps a worktree conflict pending across refresh and duplicate answers", async () => {
    await withRuntimeCommandFixture("owner-review-worktree-conflict-", async (fixture) => {
        const { projectRoot: root } = fixture;
        await git(root, ["init", "-b", "main"]);
        await configureFixtureIdentity(root);
        await git(root, ["commit", "--allow-empty", "-m", "fixture base"]);
        await enterProjectRuntime(root);
        await savePlan(root, "review-plan", "# Scope\n\nPreserve this Plan.\n", {
            planId: "review-plan",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        const saved = await checkoutPlanDocuments.open(root).load("review-plan");
        assert(saved);
        const prepared = await preparePlanReviewVersion(root, "review-plan", saved.path);
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId: "review-plan", planName: "review-plan", planningAgentName: "planner" },
            },
            async ({ app, origin, cookie, csrf, reference, service, response }) => {
                const review = await service.getLivePlanReview({ ...reference, planId: "review-plan" });
                const revision = review?.request.planReview?.documentRevision;
                assert(revision);
                const registryPath = getWorktreeRegistryPath(root);
                const baseCommit = await git(root, ["rev-parse", "HEAD"]);
                const entries = [];
                for (const id of ["attempt-one", "attempt-two"]) {
                    const path = join(dirname(root), id);
                    await git(root, ["worktree", "add", "-b", id, path]);
                    await enterProjectRuntime(path);
                    entries.push({
                        id,
                        planId: "review-plan",
                        planName: "review-plan",
                        status: "active",
                        branch: id,
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit,
                        path,
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                    });
                }
                await mkdir(dirname(registryPath), { recursive: true });
                await writeFile(registryPath, JSON.stringify({ version: 2, entries }));
                await assert.rejects(
                    () => refreshPlanReviewVersion(root, prepared.displayedVersion),
                    (error) => {
                        assert(error instanceof PlanReviewRecoveryRequiredError, String(error));
                        assertEquals(error.evidence.entryIds, ["attempt-one", "attempt-two"]);
                        return true;
                    },
                );

                const pageUrl = `${origin}/projects/${reference.projectId}/plans/review-plan?session=${reference.runwieldSessionId}&operation=${reference.operationId}&interaction=${reference.interactionId}`;
                const read = () => app.handler()(new Request(pageUrl, { headers: { cookie } }));
                const page = await read();
                assertEquals(page.status, 409);
                const html = await page.text();
                assertStringIncludes(html, "Recovery needed");
                assertStringIncludes(html, "more than one unfinished worktree attempt");
                assertStringIncludes(html, "Reload review");
                assertEquals(html.includes("PlanHomeSurface"), false);
                assertEquals(html.includes("interactionAnswerUrl"), false);

                const answerUrl = `${origin}/api/owner/projects/${reference.projectId}/session-operations/${reference.operationId}/interactions/${reference.interactionId}/answer`;
                const answer = (requestId: string) =>
                    app.handler()(
                        new Request(answerUrl, {
                            method: "POST",
                            headers: { cookie, "x-runwield-csrf": csrf, "content-type": "application/json", origin },
                            body: JSON.stringify({
                                requestId,
                                response: { approved: true, approvalAction: "later", documentRevision: revision },
                            }),
                        }),
                    );
                const blocked = await answer("recover-review");
                assertEquals(blocked.status, 409);
                const result = await blocked.json();
                assertEquals(result.status, "recovery_required");
                assertEquals(result.reloadReview, true);
                assertStringIncludes(result.message, "more than one unfinished worktree attempt");
                assertEquals(
                    service.getOperation(reference.operationId).liveInteraction?.interactionId,
                    reference.interactionId,
                );
                assertEquals((await checkoutPlanDocuments.open(root).load("review-plan"))?.attrs.status, "draft");

                await writeFile(registryPath, JSON.stringify({ version: 2, entries: [] }));
                const duplicate = await answer("recover-review");
                assertEquals(duplicate.status, 409);
                assertEquals(await duplicate.json(), result);
                assertEquals(
                    service.getOperation(reference.operationId).liveInteraction?.interactionId,
                    reference.interactionId,
                );
                assertEquals((await read()).status, 200);
                const approved = await answer("approve-after-recovery");
                assertEquals(approved.status, 202, await approved.clone().text());
                assertEquals((await response)._meta?.approved, true);
            },
        );
    });
});

test("owner Plan review refuses approval after real status evidence changes", async () => {
    await withRuntimeCommandFixture("owner-review-stale-", async (fixture) => {
        await savePlan(fixture.projectRoot, "stale", "# Stale review\n", {
            planId: "stale-plan",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId: "stale-plan", planName: "stale", planningAgentName: "planner" },
            },
            async ({ service, reference, response, root }) => {
                const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
                const { recordPlanEvent } =
                    await import("../../test-support/integration/plans/testing/plan-state-fixture.ts");

                const plan = await checkoutPlanDocuments.open(root).load("stale");
                if (!plan) throw new Error("missing review fixture");
                await checkoutPlanAccess.withWorkflow(root, "stale", () =>
                    recordPlanEvent({ cwd: root, planName: "stale", event: "review_approved", currentStatus: "draft" }),
                );
                await assert.rejects(
                    () =>
                        service.answerInteraction({
                            ...reference,
                            requestId: "stale-approval",
                            response: {
                                approved: true,
                                approvalAction: "run",
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                            },
                        }),
                    /Plan Status changed after review opened/,
                );
                const staleResponse = await response;
                assertEquals(staleResponse.outcome, "unsupported");
                assertStringIncludes(staleResponse.message || "", "Plan Status changed after review opened");
                assertEquals((await checkoutPlanDocuments.open(root).load("stale"))?.attrs.status, "approved");
                assertEquals(service.getOperation(reference.operationId).liveInteraction, null);
            },
        );
    });
});

test("Workspace accepts a refreshed approval after Plan content changed during submission", async () => {
    await withRuntimeCommandFixture("workspace-review-submission-stale-", async (fixture) => {
        const planId = "stale-submission-plan";
        await savePlan(fixture.projectRoot, "review", "# Review this change\n", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId, planName: "review", planningAgentName: "planner" },
            },
            async ({ service, root, reference, response }) => {
                const initial = await service.getLivePlanReview({ ...reference, planId });
                const source = initial?.request.planReview;
                assert(source?.documentRevision && source.planPath);
                const originalRecord = service.runtime.recordPlanReviewSubmission.bind(service.runtime);
                let edited = false;
                service.runtime.recordPlanReviewSubmission = (...args) => {
                    const recorded = originalRecord(...args);
                    if (!edited && recorded && args[3] !== "release") {
                        edited = true;
                        writeFileSync(
                            source.planPath!,
                            readFileSync(source.planPath!, "utf8") + "\nChanged before acceptance.\n",
                        );
                    }
                    return recorded;
                };
                const approve = (requestId: string, documentRevision: string) =>
                    service.answerInteraction({
                        ...reference,
                        requestId,
                        response: { approved: true, approvalAction: "later", documentRevision },
                    });
                await assert.rejects(() => approve("stale-after-staging", source.documentRevision!), /changed|stale/i);
                assertEquals((await checkoutPlanDocuments.open(root).load("review"))?.attrs.status, "draft");
                const refreshed = await service.getLivePlanReview({ ...reference, planId });
                const current = refreshed?.request.planReview;
                assert(current?.documentRevision && current.documentRevision !== source.documentRevision);
                assertEquals(await approve("refreshed-after-staging", current.documentRevision), {
                    status: "accepted",
                });
                assertEquals((await response)._meta?.committedPlanReview?.documentRevision, current.documentRevision);
                assertEquals((await checkoutPlanDocuments.open(root).load("review"))?.attrs.status, "approved");
            },
        );
    });
});

type AstroProp<Value> = [tag: number, value: Value];
interface EmbeddedSequenceDocumentProps {
    planId: AstroProp<string>;
    plan: AstroProp<string>;
    revision: AstroProp<string>;
}

interface EmbeddedSequenceReviewProps {
    payload: AstroProp<{
        mode: AstroProp<string>;
        planId: AstroProp<string>;
        projectId: AstroProp<string>;
        sequenceDocuments: AstroProp<AstroProp<EmbeddedSequenceDocumentProps>[]>;
    }>;
}

async function readEmbeddedSequenceReview(response: Response) {
    const html = await response.text();
    assert.equal(response.status, 200, html);
    const browser = new Window();
    try {
        const page = new browser.DOMParser().parseFromString(html, "text/html");
        const props = page.querySelector('astro-island[component-export="PlanReviewSurface"]')?.getAttribute("props");
        assert(props, "Expected live Plan Review props from the embedded Workspace page");
        const {
            payload: [, payload],
        } = JSON.parse(props) as EmbeddedSequenceReviewProps;
        return {
            mode: payload.mode[1],
            planId: payload.planId[1],
            projectId: payload.projectId[1],
            documents: payload.sequenceDocuments[1].map(([, entry]) => ({
                planId: entry.planId[1],
                plan: entry.plan[1],
                revision: entry.revision[1],
            })),
        };
    } finally {
        await browser.happyDOM.close();
    }
}

test("owner Sequence review refuses changed siblings and commits the refreshed group before Session delivery", async () => {
    await withRuntimeCommandFixture("owner-sequence-review-", async (fixture) => {
        const root = fixture.projectRoot;
        const { writeFile } = await import("node:fs/promises");

        await savePlan(root, "sequence", "# Sequence\n", {
            classification: "PROJECT",
            type: "sequence",
            status: "draft",
        });
        for (const [index, name] of ["first", "second"].entries())
            await savePlan(root, `sequence/${name}`, `# ${name}\n`, {
                classification: "PLANNED_CHANGE",
                status: "draft",
                parentPlan: "sequence",
                order: index + 1,
            });
        const readInProject = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
        const changeValidation = (planId: string, validation: string) =>
            readInProject(root, async () => {
                const document = await checkoutPlanDocuments.readPackageDocument(planId, "validation.md");
                return await checkoutPlanUpdates.savePackageDocument(
                    planId,
                    "validation.md",
                    document.revision,
                    validation,
                );
            });
        const initialDocuments = await prepareSequenceReviewPresentation(root, "sequence");
        await changeValidation(initialDocuments[1].planId, "# First Plan checks\n");
        await changeValidation(initialDocuments[2].planId, "# Second Plan checks\n");
        const documents = await prepareSequenceReviewPresentation(root, "sequence");
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review complete Sequence",
                _meta: {
                    planId: documents[0].planId,
                    planName: "sequence",
                    planningAgentName: "architect",
                    sequenceDocuments: documents,
                },
            },
            async ({ app, cookie, origin, service, reference, response }) => {
                const handler = app.handler();
                const projectUrl = `${origin}/projects/${reference.projectId}`;
                const query = new URLSearchParams({
                    session: reference.runwieldSessionId,
                    operation: reference.operationId,
                    interaction: reference.interactionId,
                });
                const reviewUrl = `${projectUrl}/plans/${documents[0].planId}?${query}`;
                const request = (url: string) => handler(new Request(url, { headers: { cookie } }));
                const openCompanion = (
                    projectId: string,
                    tab: Pick<SequenceReviewPresentation, "planId" | "revision">,
                ) =>
                    request(
                        `${origin}/api/owner/projects/${projectId}/files/content?${new URLSearchParams({
                            planId: tab.planId,
                            planRevision: tab.revision,
                            path: "validation.md",
                        })}`,
                    );

                const embedded = await readEmbeddedSequenceReview(await request(reviewUrl));
                assert.equal(embedded.mode, "workspace");
                assert.equal(embedded.projectId, reference.projectId);
                assert.equal(embedded.planId, documents[0].planId);
                const [, firstTab, secondTab] = embedded.documents;
                assert.equal(firstTab.plan, "# first\n");
                assert.equal(secondTab.plan, "# second\n");
                for (const [tab, expected] of [
                    [firstTab, "# First Plan checks\n"],
                    [secondTab, "# Second Plan checks\n"],
                ] as const) {
                    const linked = await openCompanion(embedded.projectId, tab);
                    assert.equal(linked.status, 200, await linked.clone().text());
                    assert.equal((await linked.json()).contents, expected);
                }

                const originalReview = await service.getLivePlanReview({ ...reference, planId: documents[0].planId });
                const originalRevision = originalReview?.request.planReview?.documentRevision;
                assert(originalRevision);
                const second = documents[2];
                await writeFile(second.planPath, `${second.plan}\nNew requirements.`);
                await changeValidation(second.planId, "# Revised second Plan checks\n");
                const staleLink = await openCompanion(embedded.projectId, secondTab);
                assert.equal(staleLink.status, 409, await staleLink.clone().text());
                assertStringIncludes((await staleLink.json()).error, "Refresh the review");
                const firstLink = await openCompanion(embedded.projectId, firstTab);
                assert.equal(firstLink.status, 200, await firstLink.clone().text());
                assert.equal((await firstLink.json()).contents, "# First Plan checks\n");

                const refreshed = await readEmbeddedSequenceReview(await request(reviewUrl));
                const updatedTab = refreshed.documents[2];
                assert.equal(updatedTab.planId, secondTab.planId);
                assert.notEqual(updatedTab.revision, secondTab.revision);
                assertStringIncludes(updatedTab.plan, "New requirements.");
                const revisedLink = await openCompanion(refreshed.projectId, updatedTab);
                assert.equal(revisedLink.status, 200, await revisedLink.clone().text());
                assert.equal((await revisedLink.json()).contents, "# Revised second Plan checks\n");
                const decision = {
                    approved: true,
                    approvalAction: "later" as const,
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                };
                const current = await service.getLivePlanReview({ ...reference, planId: documents[0].planId });
                const reviewed = current?.request.planReview;
                assert(reviewed?.documentRevision && reviewed.documentRevision !== originalRevision);
                assertStringIncludes(reviewed.sequenceDocuments?.[2].plan ?? "", "New requirements.");
                await assert.rejects(
                    () =>
                        service.answerInteraction({
                            ...reference,
                            requestId: "stale-sequence",
                            response: { ...decision, documentRevision: originalRevision },
                        }),
                    /Plan documents changed/,
                );
                assertEquals((await checkoutPlanDocuments.open(root).load("sequence/first"))?.attrs.status, "draft");
                assertEquals(
                    service.getOperation(reference.operationId).liveInteraction?.interactionId,
                    reference.interactionId,
                );
                const refreshedDecision = {
                    ...decision,
                    documents: reviewed.sequenceDocuments!.map(({ planId, plan }) => ({ planId, plan })),
                };
                await service.answerInteraction({
                    ...reference,
                    requestId: "current-sequence",
                    response: { ...refreshedDecision, documentRevision: reviewed.documentRevision },
                });
                const result = await response;
                assertEquals(result.outcome, "accepted");
                assertEquals(JSON.stringify(result._meta?.sequenceDecision), JSON.stringify(refreshedDecision));
                assertEquals((await checkoutPlanDocuments.open(root).load("sequence"))?.attrs.status, "ready_for_work");
                assert(result._meta?.committedPlanReview);
                assertEquals(result._meta.committedPlanReview.documentRevision, reviewed.documentRevision);
                assertEquals(result._meta?.documentRevision, reviewed.documentRevision);
            },
        );
        const revisedDocuments = await prepareSequenceReviewPresentation(root, "sequence");
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Discuss Sequence",
                _meta: {
                    planId: documents[0].planId,
                    planName: "sequence",
                    planningAgentName: "architect",
                    sequenceDocuments: revisedDocuments,
                },
            },
            async ({ service, reference, response }) => {
                await service.answerInteraction({
                    ...reference,
                    requestId: "sequence-feedback",
                    response: {
                        approved: false,
                        feedback: "Clarify the group.",
                        conversationTurn: true,
                        documents: revisedDocuments.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                    },
                });
                const result = await response;
                assertEquals(result._meta?.conversationTurn, true);
                assertStringIncludes(JSON.stringify(result._meta?.sequenceDecision), "Clarify the group.");
            },
        );
    });
});

test("owner Workspace edits the original document of an unfinished imported Plan", async () => {
    const fixture = await packageFixture();
    const store = openOwnerCoordinationStore({ dbPath: ":memory:" });
    try {
        const { planId, checkoutPath } = await importUnfinishedPlanFixture(fixture.root, "legacy");
        const original = await readFile(checkoutPath, "utf8");
        const project = store.projects.register({ root: fixture.root, displayName: "Imported Plan project" });
        const pairing = store.createPairingRequest();
        store.approvePairingRequest(pairing.code);
        const device = store.claimPairingRequest(pairing.proof);
        const origin = "http://127.0.0.1:8787";
        const { createOwnerWorkspaceApp } = await import("./server.ts");
        const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
        try {
            const headers = {
                origin,
                cookie: `rw_owner_device=${device.credential}; rw_owner_csrf=${device.csrf}`,
                "x-runwield-csrf": device.csrf,
                "content-type": "application/json",
            };
            const url = `${origin}/api/owner/projects/${project.projectId}/plans/${planId}/documents/context.md`;
            const handler = app.handler();
            const opened = await handler(new Request(url, { headers }));
            assertEquals(opened.status, 200, await opened.clone().text());
            const observed = await opened.json();
            assertEquals(observed.writable, true);
            assertStringIncludes(observed.body, "Use the retained checkout requirements.");
            assertEquals(observed.bodyHash, await hashPlanBody(observed.body));
            const body = "# Owner browser edit\n";
            const save = (body: string, revision: string, expectedBodyHash?: string) =>
                handler(
                    new Request(url, {
                        method: "POST",
                        headers,
                        body: JSON.stringify({ body, revision, expectedBodyHash }),
                    }),
                );
            assertEquals((await save(body, observed.revision, "stale-hash")).status, 409);
            assertEquals(await readFile(checkoutPath, "utf8"), original);
            const saved = await save(body, observed.revision, observed.bodyHash);
            assertEquals(saved.status, 200, await saved.clone().text());
            const document = await saved.json();
            assertEquals(document.body, body);
            assertEquals(document.bodyHash, await hashPlanBody(body));
            assert(document.revision !== observed.revision);
            assertEquals(await readFile(checkoutPath, "utf8"), original.replace(observed.body, body));
            assertEquals((await save(body, observed.revision)).status, 409);
            const followUp = "# Next owner edit\n";
            const updated = await save(followUp, document.revision);
            assertEquals(updated.status, 200, await updated.clone().text());
            assertEquals(await readFile(checkoutPath, "utf8"), original.replace(observed.body, followUp));
            if (process.platform !== "win32") {
                // Search invalidation runs after the atomic Plan write. Park it before the response.
                const marker = await getWorkspaceSearchRefreshMarker(fixture.root);
                await mkdir(dirname(marker), { recursive: true });
                await rm(marker, { force: true });
                execFileSync("mkfifo", [marker]);
                const committedBody = "# Pending owner response\n";
                const interveningBody = "# Later outside edit\n";
                const committedMarkdown = original.replace(observed.body, committedBody);
                const interveningMarkdown = original.replace(observed.body, interveningBody);
                const next = await updated.json();
                let settled = false;
                const pendingSave = save(committedBody, next.revision, next.bodyHash).finally(() => {
                    settled = true;
                });
                let committedRevision = "";
                let acknowledged: Response;
                try {
                    const deadline = Date.now() + 5_000;
                    while (
                        !settled &&
                        Date.now() < deadline &&
                        (await readFile(checkoutPath, "utf8")) !== committedMarkdown
                    )
                        await delay(10);
                    assert(!settled, "The save response should wait for search invalidation.");
                    assertEquals(await readFile(checkoutPath, "utf8"), committedMarkdown);
                    const committed = await (await handler(new Request(url, { headers }))).json();
                    assertEquals(committed.body, committedBody);
                    committedRevision = committed.revision;
                    await writeFile(checkoutPath, interveningMarkdown);
                } finally {
                    const pipe = await open(marker, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
                    try {
                        acknowledged = await pendingSave;
                    } finally {
                        await pipe.close();
                        await rm(marker, { force: true });
                    }
                }
                assertEquals(acknowledged.status, 200, await acknowledged.clone().text());
                const acknowledgement = await acknowledged.json();
                assertEquals(acknowledgement.body, committedBody);
                assertEquals(acknowledgement.bodyHash, await hashPlanBody(committedBody));
                assertEquals(acknowledgement.revision, committedRevision);
                assertEquals(
                    (await save("# Must conflict\n", acknowledgement.revision, acknowledgement.bodyHash)).status,
                    409,
                );
                assertEquals(await readFile(checkoutPath, "utf8"), interveningMarkdown);
            }
        } finally {
            await app.close();
        }
    } finally {
        store.close();
        await fixture.cleanup();
    }
});

test("owner requests retain admitted document identity and reject stale saves without changing metadata", async () => {
    const { packageFixture, create, read } =
        await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { openOwnerCoordinationStore } = await import("@runwield/owner-coordination");
    const { createOwnerWorkspaceApp } = await import("./server.ts");
    const { equal, deepEqual } = await import("node:assert/strict");
    const f = await packageFixture();
    const store = openOwnerCoordinationStore({ dbPath: ":memory:" });
    let app;
    try {
        const p = await create(f.identity);
        const project = store.projects.register({ root: f.root, displayName: "Package project" });
        const pairing = store.createPairingRequest();
        store.approvePairingRequest(pairing.code);
        const device = store.claimPairingRequest(pairing.proof);
        const origin = "http://127.0.0.1:8787";
        app = await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, p.metadata.planId))!,
            async () => await createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store }),
        );
        const handler = app.handler();
        const headers = {
            origin,
            cookie: `rw_owner_device=${device.credential}; rw_owner_csrf=${device.csrf}`,
            "x-runwield-csrf": device.csrf,
            "content-type": "application/json",
        };
        const url = `${origin}/api/owner/projects/${project.projectId}/plans/plan-one/documents/context.md`;
        const get = () => handler(new Request(url, { headers }));
        const initialResponse = await get();
        equal(initialResponse.status, 200);
        const initial = await initialResponse.json();
        const save = (body: string, revision: string, expectedBodyHash?: string) =>
            handler(
                new Request(url, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ body, revision, expectedBodyHash }),
                }),
            );
        const staleHash = await save("# Stale hash\n", initial.revision, "stale-hash");
        equal(staleHash.status, 409, await staleHash.clone().text());
        equal((await (await get()).json()).body, initial.body);
        const saved = await save("# Edited in another tab\n", initial.revision);
        equal(saved.status, 200, await saved.clone().text());
        const savedDocument = await saved.json();
        assert(savedDocument.revision !== initial.revision);
        assert(savedDocument.bodyHash !== initial.bodyHash);
        const matched = await save(savedDocument.body, savedDocument.revision, savedDocument.bodyHash);
        equal(matched.status, 200, await matched.clone().text());
        const stale = await save("# Stale local draft\n", initial.revision);
        equal(stale.status, 409, await stale.clone().text());
        equal((await (await get()).json()).body, "# Edited in another tab\n");
        deepEqual((await read(f.identity)).metadata, p.metadata);
        const denied = await handler(new Request(url.replace("context.md", "%2E%2E%2Fplan.wld.json"), { headers }));
        assert(denied.status >= 400);
        const links = `${origin}/api/owner/projects/${project.projectId}/files/content?planId=plan-one&path=`;
        const validationLink = await handler(new Request(`${links}validation.md`, { headers }));
        equal(validationLink.status, 200);
        assert((await validationLink.json()).contents.includes("Run checks."));
        await create(f.identity, { planId: "nested-child", name: "nested/child" });
        const nested = await handler(new Request(`${links}nested/child.md`, { headers }));
        equal(nested.status, 200);
        assert((await nested.json()).contents.includes("Prose — 世界"));
        const parent = await handler(new Request(`${links.replace("plan-one", "nested-child")}../one.md`, { headers }));
        equal(parent.status, 200);
        assert((await parent.json()).contents.includes("Edited in another tab"));

        const repositoryReadme = await handler(new Request(`${links}../../README.md&base=docs/plans`, { headers }));
        equal(repositoryReadme.status, 200);
        assert((await repositoryReadme.json()).contents.includes("package fixture"));
        equal((await handler(new Request(`${links}../../../outside.md&base=docs/plans`, { headers }))).status, 403);
        const page = await handler(new Request(`${origin}/projects/${project.projectId}/plans/plan-one`, { headers }));
        equal(page.status, 200);
        assert((await page.text()).includes("Edited in another tab"));
        const { defineCommittedGitFixture } = await import("../../test-support/git-test-fixture.ts");
        const { tree } = await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
        const emptyRoot = await defineCommittedGitFixture({ "README.md": "Unimported\n" }).checkout();
        const empty = store.projects.register({ root: emptyRoot, displayName: "Unimported" });
        const beforeEmpty = await tree(emptyRoot);
        const [sidebarResponse, independentRead, unrelatedRead] = await Promise.all([
            handler(new Request(`${origin}/api/owner/sidebar`, { headers })),
            get(),
            handler(new Request(url.replace(project.projectId, empty.projectId), { headers })),
        ]);
        equal(independentRead.status, 200);
        equal(unrelatedRead.status, 403);
        const sidebar = await sidebarResponse.json();
        equal(sidebar.projects.find((entry) => entry.projectId === empty.projectId).plans.length, 0);
        equal(sidebar.projects.find((entry) => entry.projectId === project.projectId).plans.length, 2);

        const emptyPage = await handler(new Request(`${origin}/projects/${empty.projectId}/plans`, { headers }));
        equal(emptyPage.status, 200, await emptyPage.clone().text());
        assert((await emptyPage.text()).includes("import"));
        equal((await handler(new Request(url.replace(project.projectId, empty.projectId), { headers }))).status, 403);
        deepEqual(await tree(emptyRoot), beforeEmpty);
        const { projects } = await import("@runwield/projects");
        const other = projects.checkout.inspect(emptyRoot);
        if (other.kind !== "existing") throw new Error("The second Project was not admitted.");
        await create(other.identity, {
            documents: { "context.md": "# Independent Project Plan", "validation.md": "# Verify" },
        });
        const otherUrl = url.replace(project.projectId, empty.projectId);
        const otherInitial = await handler(new Request(otherUrl, { headers }));
        equal(otherInitial.status, 200, await otherInitial.clone().text());
        const otherDocument = await otherInitial.json();
        equal(otherDocument.body, "# Independent Project Plan");
        const otherSaved = await handler(
            new Request(otherUrl, {
                method: "POST",
                headers,
                body: JSON.stringify({ revision: otherDocument.revision, body: "# Independent edit" }),
            }),
        );
        equal(otherSaved.status, 200, await otherSaved.clone().text());
        equal((await otherSaved.json()).body, "# Independent edit");
        equal((await (await get()).json()).body, "# Edited in another tab\n");
        const otherPage = await handler(
            new Request(`${origin}/projects/${empty.projectId}/plans/plan-one`, { headers }),
        );
        equal(otherPage.status, 200);
        assert((await otherPage.text()).includes("Independent edit"));
        const otherDocuments = openRegisteredPlanDocuments(empty.projectId, store.projects);
        const otherCatalog = await otherDocuments.openSearchCatalog();
        equal((await otherCatalog.read("plan-one"))?.body, "# Independent edit");
        store.projects.setStatus(empty.projectId, "inactive");
        await assert.rejects(() => otherDocuments.document("plan-one", "context.md"), /inactive/i);
        await assert.rejects(() => otherCatalog.read("plan-one"), /inactive/i);
        store.projects.setStatus(empty.projectId, "active");
        const { operatePlanFile } = await import("@runwield/plans/agent-files");
        const { recordPlanEvent } = await import("../../test-support/integration/plans/testing/plan-state-fixture.ts");
        await checkoutPlanAccess.withWorkflow(f.root, "one", async () => {
            await recordPlanEvent({ cwd: f.root, planName: "one", event: "review_approved", currentStatus: "draft" });
            await recordPlanEvent({
                cwd: f.root,
                planName: "one",
                event: "readiness_passed",
                currentStatus: "approved",
            });
        });
        const ready = await (await get()).json();
        equal((await save(ready.body, ready.revision)).status, 200);
        equal((await checkoutPlanDocuments.open(f.root).load("one"))?.attrs.status, "ready_for_work");
        equal((await save("# Revised acceptance criteria\n", ready.revision)).status, 200);
        equal((await checkoutPlanDocuments.open(f.root).load("one"))?.attrs.status, "draft");
        assert((await save("# Stale approval\n", ready.revision)).status >= 400);
        const admission = await checkoutPlanAccess.select(f.root, "one");
        await archivePlan(f.root, "one", { force: true, reason: "retired" });
        const archived = await read(f.identity);
        const catalog = await handler(
            new Request(`${origin}/api/owner/projects/${project.projectId}/plans`, { headers }),
        );
        equal(catalog.status, 200, await catalog.clone().text());
        await assert.rejects(
            () =>
                checkoutPlanAccess.withAccess(f.root, admission, () => {
                    throw new Error("stale action ran");
                }),
            /selection changed|archived/i,
        );
        await assert.rejects(
            () =>
                operatePlanFile(f.root, {
                    mode: "edit",
                    path: archived.path + "/context.md",
                    oldText: "Revised",
                    newText: "Overwritten",
                }),
            /archived|protected/i,
        );
        deepEqual(await read(f.identity), archived);

        const noAuth = await handler(new Request(url));
        equal(noAuth.status, 401);
    } finally {
        await app?.close();
        store.close();
        await f.cleanup();
    }
});

test("document and review reads keep the revision paired with the displayed bytes during external edits", async () => {
    const { packageFixture, create } =
        await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { writeFile, rename } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { equal } = await import("node:assert/strict");
    const f = await packageFixture();
    try {
        const plan = await create(f.identity);
        await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => {
                const first = await checkoutPlanDocuments.readPackageDocument("plan-one");
                const second = await checkoutPlanUpdates.savePackageDocument(
                    "plan-one",
                    "context.md",
                    first.revision,
                    "# External revision\n",
                );
                const revisions = new Map([
                    [first.body, first.revision],
                    [second.body, second.revision],
                ]);
                let running = true;
                const writer = (async () => {
                    while (running) {
                        for (const body of revisions.keys()) {
                            await writeFile(join(plan.path, "editor-save.tmp"), body);
                            await rename(join(plan.path, "editor-save.tmp"), join(plan.path, "context.md"));
                        }
                    }
                })();
                try {
                    for (let index = 0; index < 30; index++) {
                        const current = await checkoutPlanDocuments.readPackageDocument("plan-one");
                        equal(
                            current.revision,
                            revisions.get(current.body),
                            "Revision must describe the returned bytes",
                        );
                        const review = await checkoutPlanDocuments.readReviewPresentation();
                        assert(review);
                        equal(review.documentRevision, revisions.get(review.plan));
                        equal(review.linkedFiles["context.md"], review.plan, "Review and linked context must match");
                    }
                } finally {
                    running = false;
                    await writer;
                }
            },
        );
    } finally {
        await f.cleanup();
    }
});

test("review companions match the displayed generation during atomic package edits", async () => {
    const { packageFixture, create } =
        await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { savePlanFileBatch } = await import("@runwield/plans/agent-files");
    const f = await packageFixture();
    const planId = "plan-one";
    const versions = [
        { context: "# Context A\n", validation: "# Checks A\n" },
        { context: "# Context B\n", validation: "# Checks B\n" },
    ];
    try {
        await create(f.identity, {
            planId,
            documents: { "context.md": versions[0].context, "validation.md": versions[0].validation },
        });
        const access = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
        await access(f.root, async () => {
            let current = await checkoutPlanDocuments.readPackageDocument(planId);
            const versionsByRevision = new Map([[current.revision, versions[0]]]);
            let writing = true;
            const writer = (async () => {
                for (let index = 1; writing; index++) {
                    const version = versions[index % versions.length];
                    await savePlanFileBatch(f.root, [
                        { planId, resource: "context.md", expectedRevision: current.revision, body: version.context },
                        {
                            planId,
                            resource: "validation.md",
                            expectedRevision: current.revision,
                            body: version.validation,
                        },
                    ]);
                    current = await checkoutPlanDocuments.readPackageDocument(planId);
                    versionsByRevision.set(current.revision, version);
                }
            })();
            const observed = [];
            try {
                for (let index = 0; index < 120 && observed.length < 40; index++) {
                    try {
                        const review = await checkoutPlanDocuments.readReviewPresentation(planId);
                        assert(review);
                        observed.push(review);
                    } catch (error) {
                        if (!(error instanceof Error && "kind" in error && error.kind === "pending_recovery"))
                            throw error;
                        await delay(2);
                    }
                }
            } finally {
                writing = false;
                await writer;
            }
            assert(observed.length >= 20, "The reader must sample enough committed generations");
            assert(new Set(observed.map((review) => review.plan)).size > 1, "The reader must see both versions");
            for (const review of observed) {
                const expected = versionsByRevision.get(review.documentRevision);
                assert(expected);
                assert.equal(review.plan, expected.context);
                assert.equal(review.linkedFiles["context.md"], expected.context);
                assert.equal(review.linkedFiles["validation.md"], expected.validation);
            }
        });
    } finally {
        await f.cleanup();
    }
});

test("Workspace preserves Plan feedback when its live Session never received the turn", async () => {
    await withRuntimeCommandFixture("workspace-undelivered-feedback-", async (fixture) => {
        const planId = "undelivered-feedback-plan";
        await savePlan(fixture.projectRoot, "review", "# Review this change", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "approved",
        });
        let request: Parameters<WorkspaceSessionContinuationService["answerInteraction"]>[0] | undefined;
        let acceptedSource: ReturnType<typeof getPlanReviewOperationReference>;
        const decision = { approved: false, feedback: "Clarify the deployment requirements." };
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId, planName: "review", planningAgentName: "planner" },
            },
            async ({ service, store, reference }) => {
                request = {
                    ...reference,
                    requestId: "undelivered-review-feedback",
                    response: decision,
                };
                const operation = service.operations.get(reference.operationId);
                const answer = operation?.answer;
                assert(answer && operation.planReviewVersion);
                acceptedSource = getPlanReviewOperationReference(operation.planReviewVersion);
                assert(acceptedSource);
                answer.resolve = () => {
                    throw new Error("Interrupted before Session delivery.");
                };
                await assert.rejects(() => service.answerInteraction(request!), /Interrupted before Session delivery/);
                const pending = store.getLastPlanReview(reference.runwieldSessionId, reference.projectId);
                assert(pending);
                assertEquals(pending.submission, undefined);
                assertEquals(pending.handledOperationId, undefined);
                assertEquals(
                    (await checkoutPlanDocuments.open(fixture.projectRoot).load("review"))?.attrs.status,
                    "draft",
                );
            },
        );
        assert(request && acceptedSource);
        const store = openOwnerCoordinationStore();
        const restarted = new WorkspaceSessionContinuationService({ store });
        try {
            assertEquals(await restarted.answerInteraction(request), { status: "accepted" });
            const saved = store.getLastPlanReview(request.runwieldSessionId!, request.projectId);
            assert(saved);
            assertEquals(saved.submission, undefined);
            assertEquals(saved.handledOperationId, undefined);
            const accepted = await checkoutPlanReview.recoverResult(fixture.projectRoot, acceptedSource, decision);
            assertEquals(accepted?.feedback, decision.feedback);
        } finally {
            await restarted.close();
            store.close();
        }
    });
});

test("a fresh Workspace acknowledges a committed review after losing the original answer reply", async () => {
    await withRuntimeCommandFixture("workspace-lost-review-reply-", async (fixture) => {
        const planId = "lost-reply-plan";
        await savePlan(fixture.projectRoot, "review", "# Review this change", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        let original: Parameters<WorkspaceSessionContinuationService["answerInteraction"]>[0] | undefined;
        let committedRevision: string | undefined;
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId, planName: "review", planningAgentName: "planner" },
            },
            async ({ service, reference, response }) => {
                const database = openOwnerCoordinationDatabase();
                try {
                    // Interrupt the final acknowledgement after the real Session has received the accepted decision.
                    database.handle.exec(`
                        CREATE TRIGGER lose_review_reply BEFORE UPDATE OF status ON owner_session_operations
                        WHEN NEW.request_id = 'lost-review-reply' AND NEW.status = 'completed'
                        BEGIN SELECT RAISE(ABORT, 'interrupted review acknowledgement'); END
                    `);
                    original = {
                        ...reference,
                        requestId: "lost-review-reply",
                        response: { outcome: "accepted", _meta: { approved: true, approvalAction: "later" } },
                    };
                    await assert.rejects(
                        () => service.answerInteraction(original!),
                        /interrupted review acknowledgement/,
                    );
                    assertEquals((await response)._meta?.approved, true);
                    const committed = await checkoutPlanDocuments.open(fixture.projectRoot).load("review");
                    assert(committed);
                    committedRevision = committed.revision;
                } finally {
                    database.handle.exec("DROP TRIGGER IF EXISTS lose_review_reply");
                    database.close();
                }
            },
        );
        assert(original && committedRevision);
        const store = openOwnerCoordinationStore();
        const restarted = new WorkspaceSessionContinuationService({ store });
        try {
            assertEquals(await restarted.answerInteraction(original), { status: "accepted" });
            assertEquals(
                (await checkoutPlanDocuments.open(fixture.projectRoot).load("review"))?.revision,
                committedRevision,
            );
        } finally {
            await restarted.close();
            store.close();
        }
    });
});

test("retry delivers a committed refreshed review to the still-waiting Session", async () => {
    await withRuntimeCommandFixture("workspace-retry-review-delivery-", async (fixture) => {
        const root = fixture.projectRoot;
        const planId = "retry-delivery-plan";
        await savePlan(root, "review", "# Original revision", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        const original = (await checkoutPlanDocuments.open(root).load("review"))!;
        const { displayedVersion } = await preparePlanReviewVersion(root, "review", original.path);
        await withExistingRuntimeInteraction(
            fixture,
            {
                type: "plan_review",
                prompt: "Review this Plan",
                _meta: { planId, planName: "review", planningAgentName: "planner", displayedVersion },
            },
            async ({ service, store, reference, response }) => {
                await savePlan(root, "review", "# Reviewed revision", original.attrs, {
                    expectedRevision: original.revision,
                });
                const refreshed = await refreshPlanReviewVersion(root, displayedVersion);
                const planReview = getPlanReviewOperationReference(refreshed.displayedVersion);
                assert(planReview);
                const decision = { approved: true, approvalAction: "later" } as const;
                const input = { ...decision, documentRevision: refreshed.documentRevision };
                const requestId = "interrupted-review-delivery";
                const requestHash = createHash("sha256")
                    .update(
                        JSON.stringify({
                            kind: "interaction_answer",
                            operationId: reference.operationId,
                            interactionId: reference.interactionId,
                            response: input,
                        }),
                    )
                    .digest("hex");
                const receipt = store.createOrGetOperationReceipt({
                    projectId: reference.projectId,
                    runwieldSessionId: reference.runwieldSessionId,
                    requestId,
                    requestHash,
                    kind: "plan_action",
                });
                store.updateOperationReceipt(receipt.operationId, {
                    status: "running",
                    resultBody: { planReview: { ...planReview } },
                });
                const committed = await checkoutPlanLifecycle.open(root)!.applyEvent(planReview.planId, {
                    ...decision,
                    event: "review_approved",
                    displayedVersion: refreshed.displayedVersion,
                });
                assertEquals(committed.approved, true, committed.feedback);

                assertEquals(await service.answerInteraction({ ...reference, requestId, response: input }), {
                    status: "accepted",
                });
                const delivered = (await response)._meta;
                assertEquals(delivered?.approved, committed.approved);
                assertEquals(delivered?.approvalAction, committed.approvalAction);
                assertEquals(delivered?.revision, committed.revision);
                assertEquals((await checkoutPlanDocuments.open(root).load("review"))?.revision, committed.revision);
                assert(!service.getOperation(reference.operationId).liveInteraction);
            },
        );
    });
});

for (const priorStatus of ["running", "failed"] as const) {
    test(`a live Workspace retries a retained Plan review interrupted after writing Markdown (${priorStatus} receipt)`, async () => {
        await withRuntimeCommandFixture("workspace-retained-review-retry-", async (fixture) => {
            const root = fixture.projectRoot;
            await withRetainedPlanFixture(root, async () => {
                const planId = "retained-review-retry";
                await savePlan(root, "review", "# Original revision\n", {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                });
                await seedPlanController(root, { planName: "review", planId }, { failureReason: "Previous failure" });
                const original = (await checkoutPlanDocuments.open(root).load("review"))!;
                const { displayedVersion } = await preparePlanReviewVersion(root, "review", original.path);
                await withExistingRuntimeInteraction(
                    fixture,
                    {
                        type: "plan_review",
                        prompt: "Review this Plan",
                        _meta: { planId, planName: "review", planningAgentName: "planner", displayedVersion },
                    },
                    async ({ service, store, reference, response }) => {
                        await writeFile(
                            original.path,
                            original.markdown.replace("Original revision", "Reviewed revision"),
                        );
                        const refreshed = await service.getLivePlanReview({ ...reference, planId });
                        const documentRevision = refreshed?.request.planReview?.documentRevision;
                        assert(documentRevision);
                        const decision = {
                            approved: true,
                            approvalAction: "later",
                            plan: "# Accepted edit\n",
                        } as const;
                        const input = { ...decision, documentRevision };
                        const requestId = "interrupted-after-markdown";
                        const answer = (value = input) =>
                            service.answerInteraction({
                                ...reference,
                                requestId,
                                response: value,
                                requirePlanDocumentRevision: true,
                            });
                        const requestHash = createHash("sha256")
                            .update(
                                JSON.stringify({
                                    kind: "interaction_answer",
                                    operationId: reference.operationId,
                                    interactionId: reference.interactionId,
                                    response: input,
                                }),
                            )
                            .digest("hex");
                        const controller = join(
                            resolveProjectRuntimeLayout(root).primary.controllerPlansDir,
                            `${planId}.json.lock`,
                        );
                        const originalLock = `${controller}.saved`;
                        await rename(controller, originalLock);
                        await mkdir(controller);
                        try {
                            await assert.rejects(() => answer());
                        } finally {
                            await rm(controller, { recursive: true });
                            await rename(originalLock, controller);
                        }
                        const partial = (await checkoutPlanDocuments.open(root).load("review"))!;
                        assertEquals(partial.body, "# Accepted edit\n");
                        assertEquals(partial.controllerRevision, original.controllerRevision);
                        assertEquals(partial.attrs.failureReason, "Previous failure");
                        const receipt = store.findOperationReceiptByRequest({
                            ...reference,
                            deviceId: null,
                            requestId,
                            requestHash,
                        });
                        assert(receipt);
                        assertEquals(receipt.status, "running");
                        if (priorStatus === "failed") {
                            store.updateOperationReceipt(receipt.operationId, {
                                status: "failed",
                                errorMessage: "An older Workspace marked the interrupted write failed.",
                            });
                        }
                        await assert.rejects(
                            () => answer({ ...input, documentRevision: "other-source" }),
                            /reused with different input/,
                        );
                        assertEquals(
                            (await checkoutPlanDocuments.open(root).load("review"))?.controllerRevision,
                            partial.controllerRevision,
                        );
                        assertEquals(await answer(), { status: "accepted" });
                        assertEquals(store.getOperationReceipt(receipt.operationId)?.status, "completed");
                        const delivered = (await response)._meta;
                        assertEquals(delivered?.approved, true);
                        assertEquals(delivered?.approvalAction, "later");
                        assertEquals(delivered?.revision, partial.revision);
                        const completed = (await checkoutPlanDocuments.open(root).load("review"))!;
                        assertEquals(completed.body, partial.body);
                        assertEquals(completed.attrs.status, "approved");
                        assertEquals(completed.controllerRevision, partial.controllerRevision + 1);
                        assertEquals(completed.attrs.failureReason, undefined);
                        assert(!service.getOperation(reference.operationId).liveInteraction);
                    },
                );
            });
        });
    });
}

test("Workspace recovers the exact committed Plan answer after the Session owner ends", async () => {
    await withRuntimeCommandFixture("workspace-review-answer-recovery-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const store = fixture.openStore();
        const service = new WorkspaceSessionContinuationService({ store });
        try {
            const session = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
            };
            const parent = store.createOrGetOperationReceipt({
                ...session,
                requestId: "open-review",
                requestHash: "open-review",
                kind: "plan_action",
            });
            await savePlan(projectRoot, "review", "# Review\n\nKeep this requirement.", {
                planId: "recover-review-id",
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            const plan = (await checkoutPlanDocuments.open(projectRoot).load("review"))!;
            const { displayedVersion } = await preparePlanReviewVersion(projectRoot, "review", plan.path, session);
            const currentReference = getPlanReviewOperationReference(displayedVersion);
            assert(currentReference);
            const approval = { approved: true, approvalAction: "later", feedback: "Approve original." } as const;
            const reference = {
                ...session,
                operationId: parent.operationId,
                interactionId: "original-review",
            };
            const interrupted = (
                requestId: string,
                response: PlanReviewDecisionInput,
                planReview = currentReference,
            ) => {
                const requestHash = createHash("sha256")
                    .update(
                        JSON.stringify({
                            kind: "interaction_answer",
                            operationId: reference.operationId,
                            interactionId: reference.interactionId,
                            response,
                        }),
                    )
                    .digest("hex");
                const receipt = store.createOrGetOperationReceipt({
                    ...session,
                    requestId,
                    requestHash,
                    kind: "plan_action",
                });
                store.updateOperationReceipt(receipt.operationId, {
                    status: "running",
                    resultBody: { planReview: { ...planReview } },
                });
                return { ...reference, requestId, response, receiptId: receipt.operationId };
            };
            const sent = interrupted("original-answer", approval);
            const competing = interrupted("different-answer", { feedback: "Different intent." });
            const lifecycle = checkoutPlanLifecycle.open(projectRoot)!;
            const committed = await lifecycle.applyEvent(displayedVersion.planId, {
                ...approval,
                event: "review_approved",
                displayedVersion,
            });
            assertEquals(committed.approved, true, committed.feedback);
            const after = await checkoutPlanDocuments.open(projectRoot).load("review");

            assertEquals(await service.answerInteraction(sent), { status: "accepted" });
            assertEquals(await service.answerInteraction(sent), { status: "accepted" });
            assertEquals(store.getOperationReceipt(sent.receiptId)?.status, "completed");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("review"))?.revision, after?.revision);
            await assert.rejects(() => service.answerInteraction(competing), /Reopen the review/);
            assertEquals(store.getOperationReceipt(competing.receiptId)?.status, "failed");
            await assert.rejects(
                () => service.answerInteraction({ ...sent, interactionId: "new-review" }),
                /reused with different input/,
            );

            await savePlan(projectRoot, "sequence", "# Sequence", {
                planId: "recover-sequence-id",
                classification: "PROJECT",
                type: "sequence",
                status: "draft",
            });
            await savePlan(projectRoot, "sequence/child", "# Child", {
                planId: "recover-child-id",
                classification: "PLANNED_CHANGE",
                status: "draft",
                parentPlan: "sequence",
                order: 1,
            });
            const documents = await prepareSequenceReviewPresentation(projectRoot, "sequence");
            const groupVersion = await prepareSequenceReviewVersion(
                projectRoot,
                "sequence",
                documents,
                session.runwieldSessionId,
            );
            const groupReference = getPlanReviewOperationReference(groupVersion);
            assert(groupReference);
            const abandoned = interrupted(
                "abandoned-sequence",
                {
                    ...approval,
                    documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                },
                groupReference,
            );
            await assert.rejects(() => service.answerInteraction(abandoned), /Reopen the review/);
            assertEquals(store.getOperationReceipt(abandoned.receiptId)?.status, "failed");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("sequence"))?.attrs.status, "draft");

            // Earlier Workspace versions saved a completed delivery without the reviewed operation identity.
            store.updateOperationReceipt(abandoned.receiptId, {
                status: "completed",
                resultBody: { status: "accepted" },
            });
            await assert.rejects(() => service.answerInteraction(abandoned), /Reopen the review/);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("sequence"))?.attrs.status, "draft");

            const previousRecovery = interrupted("recovery-response", {});
            const recovery = { status: "recovery_required", message: "Recover the pending Plan write." };
            store.updateOperationReceipt(previousRecovery.receiptId, {
                status: "completed",
                resultBody: { result: recovery },
            });
            assertEquals(await service.answerInteraction(previousRecovery), recovery);
        } finally {
            await service.close();
            store.close();
            await fixture.cleanup();
        }
    });
});
