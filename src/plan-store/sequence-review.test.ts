import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { planFixtureJournalPath } from "../shared/testing/plan-state-fixture.ts";
import { seedPlanState, seedPlan, seedPlanController } from "../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../shared/testing/retained-plan-fixture.ts";

import { planDoctor } from "@runwield/plans/maintenance";
import { openPlanLifecycleForCheckout, renamePlan } from "./index.ts";
import { prepareSequenceReviewPresentation, prepareSequenceReviewVersion } from "@runwield/plans/retained-plan-review";
import { readdirSync as fsReaddirSync, readFileSync as fsReadFileSync } from "node:fs";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type {
    RetainedSequenceFaultObservation,
    RetainedSequenceFaultRequest,
} from "../shared/testing/retained-sequence-process-driver.ts";
import { withProcessGlobalTestLock } from "../testing/process-global-lock.ts";

import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../testing/assertions.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { defineCommittedGitFixture } from "../shared/git-test-fixture.ts";

import { applyProjectPlanReviewEvent, recoverPlanReviewResult } from "./lifecycle-review.ts";
import { getPlanReviewOperationReference } from "@runwield/plans/retained-plan-review";
import { serializePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { projects } from "@runwield/projects";
import { getHomeDir } from "../constants.ts";
import { applySequenceReviewDecision } from "./sequence-review.ts";
import { prepareSequenceReview } from "@runwield/plans/testing/retained-review";
import { workflowEvents } from "@runwield/workflow/events";
import type { PlanWrittenEventPayload } from "@runwield/workflow/events";
import {
    normalizePlanApprovalAction,
    primaryPlanApprovalActionForClassification,
} from "../shared/workflow/plan-approval.ts";
import { isEpicPlan, isProjectPlan, isSequencePlan, projectPlanType } from "@runwield/plans/format";
import { plans } from "@runwield/plans";
import { createPlanWrittenTool } from "../tools/plan-written.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const fixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n" });
type HostedManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

async function setup(root?: string) {
    const cwd = root || (await fixture.checkout());
    await seedPlan(cwd, "sequence", "# Search improvements\n\n## Context\n\nIndex then search.", {
        classification: "PROJECT",
        type: "sequence",
        status: "draft",
        affectedPaths: [],
    });
    for (const [index, name] of ["index", "search"].entries()) {
        await seedPlan(cwd, `sequence/${name}`, `# ${name}\n\n## Context\n\nImplement ${name}.`, {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "sequence",
            order: index + 1,
            dependencies: index ? ["index"] : [],
            affectedPaths: [],
        });
    }
    const manager = SessionManager.inMemory(cwd);
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd, sessionManager: manager as HostedManager });
    hostedSession.setRootAgentSession({ dispose() {} });
    hostedSession.beginTurn("review");
    return { cwd, hostedSession };
}

test("PROJECT type persists and selects actions without making containers executable", async () => {
    const { cwd } = await setup();
    try {
        const plan = await checkoutPlanDocuments.open(cwd).load("sequence");
        assertExists(plan);
        assertEquals(plan.attrs.type, "sequence");
        assertEquals(isProjectPlan(plan.attrs), true);
        assertEquals(isSequencePlan(plan.attrs), true);
        assertEquals(isEpicPlan(plan.attrs), false);
        assertEquals(projectPlanType({ classification: "PROJECT" }), "epic");
        assertEquals(primaryPlanApprovalActionForClassification("PROJECT", "sequence"), "run");
        assertEquals(primaryPlanApprovalActionForClassification("PROJECT"), "decompose");
        assertEquals(normalizePlanApprovalAction({ classification: "PROJECT", type: "epic", action: "run" }), "later");
        assertEquals(isEpicPlan({ classification: "PLANNED_CHANGE", type: "epic" }), false);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const approvalAction of ["run", "later"] as const) {
    test(`Sequence ${approvalAction} settles every child and publishes one correct handoff`, async () => {
        const { cwd, hostedSession } = await setup();
        try {
            hostedSession.setWorkflowPlanName("sequence");
            const documents = await prepareSequenceReview(cwd, "sequence");
            const result = await applySequenceReviewDecision({
                cwd,
                documents,
                hostedSession,
                toolCallId: "approve",
                decision: {
                    approved: true,
                    approvalAction,
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                },
            });
            assertEquals(result.approved, true, result.feedback);
            for (const doc of documents) {
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load(doc.planName))?.attrs.status,
                    "ready_for_work",
                );
            }
            const events = workflowEvents(hostedSession).pending();
            assertEquals(events.length, 1);
            const expectedPlanName = approvalAction === "run" ? "sequence/index" : "sequence";
            assertEquals(result.workflowOutcome?.planName, expectedPlanName);
            assertEquals(result.workflowOutcome?.outcome, approvalAction === "run" ? "approved_execute" : "saved");
            const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertEquals(event?.kind, "plan_written");
            const payload = event?.payload as PlanWrittenEventPayload | undefined;
            assertEquals(payload?.planName, expectedPlanName);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Sequence approval settles each document's answers and recommendations", async () => {
    const { cwd } = await setup();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const question =
            '\n\n```wld-question\n{"id":"keep","type":"yes_no","prompt":"Keep existing links?","default":true}\n```\n';
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            decision: {
                approved: true,
                approvalAction: "later",
                documents: documents.map((doc, index) => ({
                    planId: doc.planId,
                    plan: doc.plan + question,
                    ...(index === 1 ? { questionAnswers: [{ id: "keep", value: false }] } : {}),
                })),
            },
        });
        assertEquals(result.approved, true, result.feedback);
        for (const [index, doc] of documents.entries()) {
            const saved = await checkoutPlanDocuments.open(cwd).load(doc.planName);
            assertEquals(saved?.body.includes("```wld-question"), false);
            assertStringIncludes(
                saved?.body || "",
                index === 1 ? "No (answered in review)" : "Yes (recommended; not answered in review)",
            );
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence rejects stale child content before approving any member", async () => {
    const { cwd, hostedSession } = await setup();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const last = documents[2];
        await fsWriteFile(last.planPath, `${last.plan}\nA changed requirement.\n`);
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "stale",
            decision: {
                approved: true,
                approvalAction: "run",
                documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
            },
        });
        assertEquals(result.approved, false);
        assertStringIncludes(result.feedback || "", "changed");
        assertEquals((await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status, "draft");
        assertEquals(workflowEvents(hostedSession).pending().length, 0);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence feedback keeps each direct edit on its Plan and does not authorize execution", async () => {
    const { cwd, hostedSession } = await setup();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "feedback",
            decision: {
                approved: false,
                documents: documents.map((doc, index) => ({
                    planId: doc.planId,
                    plan: `${doc.plan}\nEdit ${index}.\n`,
                    feedback: `Comment ${index}`,
                })),
            },
        });
        assertEquals(result.workflowOutcome?.outcome, "feedback");
        for (const [index, doc] of documents.entries()) {
            const plan = await checkoutPlanDocuments.open(cwd).load(doc.planName);
            assertEquals(plan?.attrs.status, "draft");
            assertStringIncludes(plan?.body || "", `Edit ${index}.`);
            assertStringIncludes(result.feedback || "", `${doc.planName} (${doc.planId})`);
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence preflight rejects omitted children and forward dependencies", async () => {
    const { cwd } = await setup();
    try {
        await assertRejects(
            () => prepareSequenceReview(cwd, "sequence", [{ planName: "sequence/index" }]),
            Error,
            "every child",
        );
        await seedPlanState(
            cwd,
            "sequence/index",
            { dependencies: ["search"] },
            {},
            {
                expectedRevision: (await checkoutPlanDocuments.open(cwd).load("sequence/index"))!.revision,
            },
        );
        await assertRejects(() => prepareSequenceReview(cwd, "sequence"), Error, "forward dependency");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sibling Plan ID dependency survives a child rename", async () => {
    const { cwd } = await setup();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const first = documents[1];
        await seedPlanState(
            cwd,
            "sequence/search",
            { dependencies: [first.planId] },
            {},
            {
                expectedRevision: documents[2].revision,
            },
        );
        await renamePlan(cwd, first.planId, "sequence/renamed", first.revision);
        const dependencies = await checkoutPlanDocuments.open(cwd).siblingDependencies("sequence", [first.planId]);
        assertEquals(dependencies[0].planName, "sequence/renamed");
        assertEquals(dependencies[0].planId, first.planId);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const reapprove of [false, true]) {
    test(`plan_written ${reapprove ? "skips a later child approval" : "dispatches a Sequence child by committed revision"}`, async () => {
        const { cwd, hostedSession } = await setup();
        try {
            hostedSession.setInteractionAdapter({
                requestInteraction: async (request) => {
                    const documents = request._meta?.sequenceDocuments;
                    const displayedVersion = request._meta?.displayedVersion;
                    assertExists(documents);
                    assertExists(displayedVersion);
                    assertEquals(documents.length, 3);
                    const sequenceDecision = {
                        approved: true,
                        approvalAction: "run" as const,
                        documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                    };
                    if (reapprove) {
                        const lifecycle = openPlanLifecycleForCheckout(cwd)!;
                        const store = checkoutPlanStore.open(cwd)!;
                        const childId = plans.identity.parse(documents[1].planId)!;
                        const original = await lifecycle.applyEvent(displayedVersion.planId, {
                            ...sequenceDecision,
                            event: "review_approved",
                            displayedVersion,
                        });
                        assertEquals(original.approved, true);
                        const ready = await store.read(childId);
                        await store.editBody(childId, {
                            body: "# Revised first child\n",
                            expectedRevision: ready.revision,
                        });
                        const revised = await prepareSequenceReviewPresentation(cwd, "sequence");
                        const version = await prepareSequenceReviewVersion(cwd, "sequence", revised);
                        const latest = await lifecycle.applyEvent(version.planId, {
                            ...sequenceDecision,
                            event: "review_approved",
                            displayedVersion: version,
                            documents: revised.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                        });
                        assertEquals(latest.approved, true);
                        const reapproved = await store.read(childId);
                        assertEquals(reapproved.revision === ready.revision, false);
                        assertEquals(reapproved.attrs.status, "ready_for_work");
                    }
                    return { outcome: "accepted", _meta: { approved: true, sequenceDecision } };
                },
            });
            const tool = createPlanWrittenTool({ hostedSession });
            const result = await tool.execute(
                "tool-review",
                { planName: "sequence", plans: [{ planName: "sequence/index" }, { planName: "sequence/search" }] },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );
            const events = workflowEvents(hostedSession).pending();
            if (reapprove) {
                assertEquals((result.details as ToolOutcome).outcome, "repair_required");
                const [text] = result.content;
                if (text.type !== "text") throw new Error("Missing approval acknowledgement.");
                assertStringIncludes(text.text, "Plan approval was saved.");
                assertEquals(events.length, 0);
                return;
            }
            assertEquals((result.details as ToolOutcome).outcome, "approved_execute");
            assertEquals((result.details as ToolOutcome).planName, "sequence/index");
            assertEquals(events.length, 1);
            const child = await checkoutPlanDocuments.open(cwd).load("sequence/index");
            assertExists(child);
            const payload = events[0].payload as PlanWrittenEventPayload;
            assertEquals(payload.approval, { planId: child.attrs.planId, revision: child.revision });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

interface ToolOutcome {
    outcome?: string;
    planName?: string;
}

test("Sequence browser transport preserves the full decision for the workflow owner", async () => {
    const { cwd } = await setup();
    try {
        const documents = await prepareSequenceReviewPresentation(cwd, "sequence");
        const displayedVersion = await prepareSequenceReviewVersion(cwd, "sequence", documents);
        const { createScriptedReviewBrowser } = await import("../ui/review/review-test-fixture.ts");
        const { submitPlanForReview } = await import("../ui/review/plan-review.ts");
        const scripted = createScriptedReviewBrowser("decision", {
            approved: true,
            approvalAction: "run",
            documents: documents.map((doc, index) => ({
                planId: doc.planId,
                plan: `${doc.plan}\nReviewed tab ${index}.\n`,
                ...(index ? { executionAgent: "engineer" as const, collaborationRecommendation: "pair" as const } : {}),
            })),
        });
        const response = await submitPlanForReview({
            cwd,
            planName: "sequence",
            planPath: documents[0].planPath,
            sequenceDocuments: documents,
            displayedVersion,
            browser: scripted.browser,
        });
        assertExists(response.sequenceDecision);
        assertEquals(response.sequenceDecision.documents?.length, 3);
        assertEquals((await checkoutPlanDocuments.open(cwd).load("sequence"))?.attrs.status, "draft");
        const accepted = await openPlanLifecycleForCheckout(cwd)!.applyEvent(displayedVersion.planId, {
            ...response.sequenceDecision,
            event: "review_approved",
            displayedVersion,
        });
        assertEquals(accepted.approved, true, accepted.feedback);
        assertEquals(
            (await checkoutPlanDocuments.open(cwd).load("sequence/search"))?.attrs.collaborationRecommendation,
            "pair",
        );
        assertStringIncludes((await checkoutPlanDocuments.open(cwd).load("sequence/index"))!.body, "Reviewed tab 1.");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("An interrupted Sequence write blocks child actions until the complete group is restored", async () => {
    const root = await fixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        const { cwd } = await setup(root);
        try {
            const documents = await prepareSequenceReview(cwd, "sequence");
            const { planFixtureJournalPath } = await import("../shared/testing/plan-state-fixture.ts");
            const { getPlanRevisionForText } = await import("@runwield/plans/format");
            const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
            const { executePlanAction } = await import("./index.ts");
            const plans = await Promise.all(
                documents.map(async (doc) => {
                    const after = doc.plan.replace('status: "draft"', 'status: "ready_for_work"');
                    return {
                        planName: doc.planName,
                        before: doc.plan,
                        beforeRevision: doc.revision,
                        after,
                        afterRevision: await getPlanRevisionForText(after),
                    };
                }),
            );
            assertEquals(plans[1].before === plans[1].after, false);
            const path = planFixtureJournalPath(cwd, "interrupted-sequence");
            await fsMkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
            await fsWriteFile(
                path,
                JSON.stringify({
                    transitionId: "interrupted-sequence",
                    planName: "sequence",
                    operation: "sequence_review_approved",
                    state: "applying",
                    resources: [{ kind: "catalog" }, ...plans.map((plan) => ({ kind: "plan", id: plan.planName }))],
                    completedEffects: [{ effect: "sequence_review_prepared", proof: { plans } }],
                }),
            );
            await fsWriteFile(documents[1].planPath, plans[1].after);
            assertEquals((await transitionRecovery.reconcile(cwd)).remaining.length, 1);
            const child = await checkoutPlanDocuments.open(cwd).load("sequence/index");
            assertExists(child);
            const action = await executePlanAction(cwd, {
                planId: documents[1].planId,
                expectedRevision: child.revision,
                expectedStatus: child.attrs.status,
                expectedWorktree: { kind: "none" },
                action: "put_on_hold",
            });
            assertEquals(action.kind, "invalid_action");
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status,
                "ready_for_work",
            );
            await fsWriteFile(documents[1].planPath, `${plans[1].after}\nNew external edit.\n`);
            assertEquals((await transitionRecovery.reconcile(cwd)).remaining.length, 1);
            assertStringIncludes(await fsReadFile(documents[1].planPath, "utf8"), "New external edit.");
            await fsWriteFile(documents[1].planPath, plans[1].before);
            assertEquals((await transitionRecovery.reconcile(cwd)).closed.length, 1);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("doctor reports a malformed Sequence proof alongside a committed journal", async () => {
    const cwd = await fixture.checkout();
    try {
        await withRetainedPlanFixture(cwd, async () => {
            await setup(cwd);
            const journal = planFixtureJournalPath(cwd, "damaged-proof");
            await fsMkdir(dirname(journal), { recursive: true });
            await fsWriteFile(
                journal,
                JSON.stringify({
                    transitionId: "damaged-proof",
                    planName: "sequence",
                    operation: "sequence_review_approved",
                    state: "applying",
                    completedEffects: [{ effect: "sequence_review_prepared", proof: "damaged" }],
                }),
            );
            await fsWriteFile(
                planFixtureJournalPath(cwd, "already-committed"),
                JSON.stringify({
                    transitionId: "already-committed",
                    planName: "sequence/index",
                    operation: "plan_event_recorded",
                    state: "committed",
                }),
            );
            const findings = (await planDoctor.check(cwd)).issues.filter(
                (issue) => issue.kind === "unresolved_transition",
            );
            assertEquals(findings.find((issue) => issue.planName === "sequence")?.repairable, false);
            assertEquals(findings.find((issue) => issue.planName === "sequence/index")?.repairable, true);
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence continuation uses sibling IDs and stops at a held child", async () => {
    const { cwd, hostedSession } = await setup();
    try {
        const docs = await prepareSequenceReview(cwd, "sequence");
        await seedPlanState(
            cwd,
            "sequence/search",
            { dependencies: [docs[1].planId] },
            {},
            {
                expectedRevision: docs[2].revision,
            },
        );
        const documents = await prepareSequenceReview(cwd, "sequence");
        await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "save",
            decision: {
                approved: true,
                approvalAction: "later",
                documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
            },
        });
        const { resolveEpicContinuation } = await import("../shared/workflow/epic-continuation.ts");
        const first = await checkoutPlanDocuments.open(cwd).load("sequence/index");
        await seedPlanState(
            cwd,
            "sequence/index",
            { status: "verified" },
            {},
            {
                expectedRevision: first!.revision,
            },
        );
        const next = await resolveEpicContinuation({ cwd, completedPlanName: "sequence/index" });
        assertEquals(next.kind, "execute");
        assertEquals(next.childPlanName, "sequence/search");
        const second = await checkoutPlanDocuments.open(cwd).load("sequence/search");
        await seedPlanState(
            cwd,
            "sequence/search",
            { status: "on_hold", heldFromStatus: "ready_for_work" },
            {},
            { expectedRevision: second!.revision },
        );
        assertEquals(
            (await resolveEpicContinuation({ cwd, completedPlanName: "sequence/index" })).reason,
            "child_on_hold",
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

interface SequenceJournalState {
    state: string;
    completedEffects: Array<{ effect: string }>;
}

for (const [failurePoint, retained] of [
    ["acceptance", false],
    ["commit", false],
    ["acceptance", true],
] as const) {
    test(`Sequence ${retained ? "retained checkout " : ""}${failurePoint} persistence failure cannot dispatch a child and permits retry`, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await fixture.checkout();
            const run = async () => {
                const { cwd, hostedSession } = await setup(root);
                const originalRename = fs.rename;
                const abort = new AbortController();
                const waiting = workflowEvents(hostedSession)
                    .wait({
                        kinds: ["plan_written"],
                        owningSession: null,
                        signal: abort.signal,
                    })
                    .catch((error) => {
                        if (!abort.signal.aborted) throw error;
                        return null;
                    });
                try {
                    const documents = await prepareSequenceReview(cwd, "sequence");
                    const journalDir = dirname(planFixtureJournalPath(cwd, "unused"));
                    let failed = false;
                    // Fail the filesystem replacement, keeping real Plan writes, locks and journals.
                    fs.rename = async (from, to) => {
                        if (!failed && dirname(String(to)) === journalDir) {
                            const record: SequenceJournalState = JSON.parse(await fs.readFile(from, "utf8"));
                            const atFailure =
                                failurePoint === "commit"
                                    ? record.state === "committed"
                                    : record.state === "applying" &&
                                      record.completedEffects.some(
                                          (effect) => effect.effect === "sequence_review_accepted",
                                      );
                            if (atFailure) {
                                failed = true;
                                throw Object.assign(new Error(`injected ${failurePoint} persistence failure`), {
                                    code: "EACCES",
                                });
                            }
                        }
                        return await originalRename(from, to);
                    };
                    const result = await applySequenceReviewDecision({
                        cwd,
                        documents,
                        hostedSession,
                        toolCallId: "retry-approval",
                        decision: {
                            approved: true,
                            approvalAction: "run",
                            documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                        },
                    });
                    assertEquals(failed, true);
                    assertEquals(result.approved, false);
                    assertStringIncludes(result.feedback || "", `injected ${failurePoint}`);
                    abort.abort();
                    assertEquals(await waiting, null, "a failed decision must not wake the execution consumer");
                    assertEquals(workflowEvents(hostedSession).pending(), []);
                    const reopened = new HostedSession({
                        id: "reopened",
                        cwd,
                        sessionManager: hostedSession.getRootSessionManager(),
                    });
                    assertEquals(
                        workflowEvents(reopened).pending(),
                        [],
                        "no failed approval may replay from the Session",
                    );
                    for (const doc of documents) {
                        const restored = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                        assertEquals(restored?.markdown, doc.plan);
                        assertEquals(restored?.attrs, doc.frontmatter);
                    }
                    fs.rename = originalRename;
                    const retry = await applySequenceReviewDecision({
                        cwd,
                        documents: await prepareSequenceReview(cwd, "sequence"),
                        hostedSession,
                        toolCallId: "retry-approval",
                        decision: {
                            approved: true,
                            approvalAction: "run",
                            documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                        },
                    });
                    assertEquals(retry.approved, true, retry.feedback);
                    for (const doc of documents) {
                        assertEquals(
                            (await checkoutPlanDocuments.open(cwd).load(doc.planName))?.attrs.status,
                            "ready_for_work",
                            doc.planName,
                        );
                    }
                    assertEquals(workflowEvents(hostedSession).pending().length, 1);
                    assertEquals(retry.workflowOutcome?.planName, "sequence/index");
                } finally {
                    fs.rename = originalRename;
                    abort.abort();
                    await waiting;
                }
            };
            try {
                if (retained) await withRetainedPlanFixture(root, run);
                else await run();
            } finally {
                await fsRm(root, { recursive: true });
            }
        });
    });
}

function driveRetainedSequenceFault(request: RetainedSequenceFaultRequest) {
    const driver = new URL("../shared/testing/retained-sequence-process-driver.ts", import.meta.url);
    return spawnSync(process.execPath, [fileURLToPath(driver), JSON.stringify(request)], {
        encoding: "utf8",
        timeout: 30_000,
    });
}

for (const boundary of ["first-write", "accepted"] as const) {
    test(`Retained Sequence restart settles the complete ${boundary} checkpoint`, async () => {
        const cwd = await fixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setup(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const before = await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8")));
                const child = driveRetainedSequenceFault({ cwd, boundary });
                assertEquals(child.status, 86, child.stderr);
                const partial = await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8")));
                assertEquals(partial[0] === before[0], false);
                if (boundary === "first-write") {
                    assertEquals(partial.slice(1), before.slice(1));
                } else {
                    await fsWriteFile(documents[1].planPath, before[1]);
                    partial[1] = before[1];
                }
                const diagnostic = (await planDoctor.check(cwd)).issues.find(
                    (issue) => issue.kind === "unresolved_transition" && issue.planName === "sequence",
                );
                assertEquals(diagnostic?.repairable, true, diagnostic?.message);
                assertEquals(await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8"))), partial);
                const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
                const unrelated = await transitionRecovery.reconcile(cwd, { planName: "unrelated" });
                assertEquals(unrelated, { closed: [], remaining: [] });
                assertEquals(await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8"))), partial);
                const recovered = await transitionRecovery.reconcile(cwd, { planName: documents[1].planName });
                assertEquals(recovered.closed.length, 1, JSON.stringify(recovered));
                assertEquals(recovered.remaining, []);
                for (const [index, doc] of documents.entries()) {
                    if (boundary === "first-write") {
                        assertEquals(await fsReadFile(doc.planPath, "utf8"), before[index]);
                    } else {
                        assertEquals(await fsReadFile(doc.planPath, "utf8"), partial[index]);
                    }
                }
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const boundary of ["receipted-accepted", "receipted-committed"] as const) {
    test(`Retained Sequence retries the original ${boundary} decision without touching a later editor revert`, async () => {
        const cwd = await fixture.checkout();
        try {
            await projects.launch.withContext(
                {
                    executionAccountHome: getHomeDir(),
                    personalOwner: { kind: "managed-remote", identity: "retained-restart-owner" },
                },
                () =>
                    withRetainedPlanFixture(cwd, async () => {
                        await setup(cwd);
                        const documents = await prepareSequenceReview(cwd, "sequence");
                        const [parent, first] = documents;
                        const displayedVersion = await prepareSequenceReviewVersion(
                            cwd,
                            "sequence",
                            documents,
                            "retained-restart-test",
                        );
                        const reference = getPlanReviewOperationReference(displayedVersion);
                        const serialized = serializePlanReviewVersion(displayedVersion);
                        assertExists(reference);
                        assertExists(serialized);
                        const before = await fsReadFile(first.planPath, "utf8");
                        const child = driveRetainedSequenceFault({ cwd, boundary, serialized });
                        assertEquals(child.status, 86, child.stderr);
                        const committedParent = await checkoutPlanDocuments.open(cwd).load(parent.planName);
                        const committedChild = await checkoutPlanDocuments.open(cwd).load(first.planName);
                        assertExists(committedParent);
                        assertExists(committedChild);
                        assertEquals(committedChild.attrs.status, "ready_for_work");
                        await fsWriteFile(first.planPath, before);
                        const edits = documents.map(({ planId, plan }) => ({
                            planId,
                            plan,
                            ...(planId === first.planId && { feedback: "Retained child feedback." }),
                        }));
                        const answer = { approvalAction: "run" as const, documents: edits, approved: true };
                        const recovered = await recoverPlanReviewResult(cwd, reference, answer, {
                            original: displayedVersion,
                        });
                        assertEquals(recovered?.revision, committedParent.revision);
                        assertEquals(recovered?.approved, true);
                        assertStringIncludes(recovered?.feedback || "", "Retained child feedback.");
                        const replay = await applyProjectPlanReviewEvent(
                            serialized.owner.projectId,
                            cwd,
                            reference.planId,
                            {
                                event: "review_approved",
                                approvalAction: "run",
                                documents: edits,
                                displayedVersion,
                            },
                        );
                        assertEquals(replay.revision, committedParent.revision);
                        assertEquals(replay.sequence?.approval, {
                            planId: first.planId,
                            revision: committedChild.revision,
                        });
                        assertEquals(await fsReadFile(first.planPath, "utf8"), before);
                    }),
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Retained Sequence preserves a concurrent edit and leaves the entire group for evidence-based recovery", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = await fixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setup(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const child = driveRetainedSequenceFault({ cwd, boundary: "editor-race" });
                assertEquals(child.status, 0, child.stderr);
                const observed: RetainedSequenceFaultObservation = JSON.parse(child.stdout.trim());
                assertEquals(observed.approved, false);
                assertEquals(observed.recoveryRequired, true);
                assertEquals(observed.pending, 0);
                const paths = documents.map(({ planPath }) => planPath);
                const raced = await Promise.all(paths.map((path) => fsReadFile(path, "utf8")));
                assertStringIncludes(raced[0], "Concurrent editor text.");
                for (const member of documents.slice(1)) {
                    assertEquals(
                        (await checkoutPlanDocuments.open(cwd).load(member.planName))?.attrs.status,
                        "ready_for_work",
                        member.planName,
                    );
                }
                const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
                const recovered = await transitionRecovery.reconcile(cwd, { planName: documents[1].planName });
                assertEquals(recovered.closed, []);
                assertEquals(recovered.remaining.length, 1);
                assertEquals(await Promise.all(paths.map((path) => fsReadFile(path, "utf8"))), raced);
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

for (const controllerMember of ["parent", "first-child"] as const) {
    test(`Retained Sequence rejects a concurrent workflow change to its ${controllerMember} before acceptance`, async () => {
        const cwd = await fixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setup(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const changed = documents[controllerMember === "parent" ? 0 : 1];
                await seedPlanController(
                    cwd,
                    { planId: changed.planId, planName: changed.planName },
                    { validationPhase: "mechanical" },
                );
                const child = driveRetainedSequenceFault({ cwd, boundary: "controller-race", controllerMember });
                assertEquals(child.status, 0, child.stderr);
                const observed: RetainedSequenceFaultObservation = JSON.parse(child.stdout.trim());
                assertEquals(observed.approved, false);
                assertEquals(observed.pending, 0);
                assertEquals((await checkoutPlanDocuments.open(cwd).load(changed.planName))?.attrs.status, "draft");
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load(changed.planName))?.attrs.validationPhase,
                    "delivery",
                );
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Sequence live consumer sees committed approval before receiving the child handoff", async () => {
    const { cwd, hostedSession } = await setup();
    const abort = new AbortController();
    const waiting = workflowEvents(hostedSession)
        .wait({
            kinds: ["plan_written"],
            owningSession: null,
            signal: abort.signal,
        })
        .then((event) => {
            const dir = dirname(planFixtureJournalPath(cwd, "unused"));
            const journals = [...fsReaddirSync(dir, { withFileTypes: true })].filter((entry) =>
                entry.name.endsWith(".json"),
            );
            const states = journals.map((entry) => {
                const record: SequenceJournalState = JSON.parse(fsReadFileSync(`${dir}/${entry.name}`, "utf8"));
                return record.state;
            });
            return { event, states };
        })
        .catch((error) => {
            if (!abort.signal.aborted) throw error;
            return null;
        });
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "committed-approval",
            decision: {
                approved: true,
                approvalAction: "run",
                documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
            },
        });
        abort.abort();
        const dispatched = await waiting;
        assertExists(dispatched);
        assertEquals(
            dispatched.states.every((state) => state === "committed"),
            true,
            "handoff preceded durable commit",
        );
        assertEquals("planName" in dispatched.event.payload && dispatched.event.payload.planName, "sequence/index");
    } finally {
        abort.abort();
        await waiting;
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence preserves committed approval when Session publication fails and can retry", async () => {
    const { cwd, hostedSession } = await setup();
    const manager = hostedSession.getRootSessionManager()!;
    assertExists(manager.appendCustomEntry);
    const append = manager.appendCustomEntry.bind(manager);
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        manager.appendCustomEntry = () => {
            throw new Error("Session storage unavailable");
        };
        const decision = {
            approved: true,
            approvalAction: "run" as const,
            documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
        };
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            decision,
            hostedSession,
            toolCallId: "publish-retry",
        });
        assertEquals(result.cancellationReason, "sequence_handoff_failed");
        assertStringIncludes(result.feedback || "", "decision was saved");
        assertEquals(workflowEvents(hostedSession).pending(), []);
        for (const doc of documents) {
            assertEquals((await checkoutPlanDocuments.open(cwd).load(doc.planName))?.attrs.status, "ready_for_work");
        }
        manager.appendCustomEntry = append;
        const fresh = await prepareSequenceReview(cwd, "sequence");
        const retry = await applySequenceReviewDecision({
            cwd,
            documents: fresh,
            hostedSession,
            toolCallId: "publish-retry",
            decision: { ...decision, documents: fresh.map((doc) => ({ planId: doc.planId, plan: doc.plan })) },
        });
        assertEquals(retry.approved, true, retry.feedback);
        assertEquals(retry.cancellationReason, undefined);
        assertEquals(workflowEvents(hostedSession).pending().length, 1);
    } finally {
        manager.appendCustomEntry = append;
        await fsRm(cwd, { recursive: true });
    }
});

for (const editKind of ["none", "formatting", "meaningful"] as const) {
    test(`Sequence conversation ${editKind} edit preserves group approval except revised meaning`, async () => {
        const { cwd } = await setup();
        try {
            const initial = await prepareSequenceReview(cwd, "sequence", [
                { planName: "sequence/index", executionAgent: "engineer", collaborationRecommendation: "autonomous" },
                { planName: "sequence/search", executionAgent: "engineer", collaborationRecommendation: "autonomous" },
            ]);
            for (const doc of initial) {
                const current = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                assertExists(current);
                await seedPlanState(
                    cwd,
                    doc.planName,
                    {
                        status: doc === initial[0] ? "approved" : "ready_for_work",
                    },
                    {},
                    { expectedRevision: current.revision },
                );
            }
            const documents = await prepareSequenceReview(cwd, "sequence");
            const before = await Promise.all(documents.map((doc) => fsReadFile(doc.planPath, "utf8")));
            const result = await applySequenceReviewDecision({
                cwd,
                documents,
                decision: {
                    conversationTurn: true,
                    feedback: "Explain the group boundary.",
                    documents: documents.map((doc, index) => ({
                        planId: doc.planId,
                        plan:
                            index === 1 && editKind !== "none"
                                ? doc.plan.replace(
                                      "Implement index.",
                                      editKind === "meaningful" ? "Implement another index." : "Implement\nindex.",
                                  )
                                : doc.plan,
                    })),
                },
            });
            assertEquals(result.workflowOutcome?.outcome, "conversation");
            assertEquals(
                result.revision,
                (await checkoutPlanDocuments.open(cwd).load(documents[0].planName))?.revision,
            );
            for (const [index, doc] of documents.entries()) {
                const saved = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                assertEquals(
                    saved?.attrs.status,
                    index === 1 && editKind === "meaningful" ? "draft" : doc.frontmatter.status,
                );
                if (index !== 1 || editKind === "none")
                    assertEquals(await fsReadFile(doc.planPath, "utf8"), before[index]);
            }
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}
