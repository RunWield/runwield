import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { liveSession } from "@runwield/session-runtime/live/host";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { dirname, join } from "node:path";
import { platform } from "node:process";
import { getHomeDir } from "../../../src/constants.ts";

import { create, packageFixture } from "../../../src/shared/testing/plan-package-fixture.ts";
import {
    reorderPlanFixtureDefinition,
    seedPlan,
    seedPlanController,
    seedPlanPublicationPolicy,
} from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { checkoutPlanLifecycle, openProjectPlanLifecycle } from "@runwield/plans/project-lifecycle";
import {
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { openProjectPlanStore } from "@runwield/plans/store";
import { planReviewDocumentRevision, refreshPlanReviewVersion } from "@runwield/plans/retained-plan-review";
import {
    restoreLegacyPlanReviewVersion,
    restorePlanReviewVersion,
    serializePlanReviewVersion,
} from "@runwield/plans/retained-plan-review";

test("a retained checkout review reports stale after a body edit and preserves the later text", async () => {
    const fixture = await packageFixture();
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            await seedPlan(fixture.root, "review", "# Original prose\n", {
                planId: "retained-review",
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            const documents = checkoutPlanDocuments.open(fixture.root);
            const original = await documents.load("review");
            const lifecycle = checkoutPlanLifecycle.open(fixture.root);
            ok(original && lifecycle);
            const { displayedVersion } = await preparePlanReviewVersion(fixture.root, "review", original.path);
            await writeFile(original.path, original.markdown.replace("Original prose", "Later prose"));
            const edited = await documents.load("review");
            ok(edited && edited.revision !== original.revision);

            const result = await lifecycle.applyEvent(displayedVersion.planId, {
                event: "review_approved",
                displayedVersion,
                approvalAction: "later",
            });
            equal(result.approved, false);
            equal(result.cancellationReason, "stale_plan_review");
            match(result.feedback ?? "", /changed after review opened/);
            deepEqual(await documents.load("review"), edited);
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a prepared Attached approval returns the controller revision committed with readiness", async () => {
    const fixture = await packageFixture();
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            await seedPlan(fixture.root, "review", "# Approved prose\n", {
                planId: "prepared-review",
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            const documents = checkoutPlanDocuments.open(fixture.root);
            const original = await documents.load("review");
            ok(original);
            const { displayedVersion } = await preparePlanReviewVersion(fixture.root, "review", original.path);
            const request = {
                event: "review_approved",
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                displayedVersion,
            } as const;
            const accepted = await checkoutPlanReview.prepareAttached(fixture.root, displayedVersion.planId, request);
            const prepared = await documents.load("review");
            ok(prepared);
            equal(accepted.approved, true);
            equal(prepared.attrs.status, "ready_for_work");
            equal(accepted.approvalControllerRevision, prepared.controllerRevision);
            deepEqual(
                await checkoutPlanReview.prepareAttached(fixture.root, displayedVersion.planId, request),
                accepted,
            );
            deepEqual(await documents.load("review"), prepared);
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a transported review decision uses the sender's source and admitted Project and Session", async () => {
    const fixture = await packageFixture();
    const other = await packageFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const plan = await store.create({
            planName: "review",
            contextMarkdown: "Original prose.\n",
            definition: { classification: "PLANNED_CHANGE" },
        });
        await create(other.identity, {
            name: plan.name,
            planId: plan.planId,
            documents: { "context.md": plan.body, "validation.md": "" },
            definition: { classification: "PLANNED_CHANGE", status: "draft" },
        });
        const document = await checkoutPlanDocuments.open(fixture.root).load(plan.name);
        ok(document);
        const { displayedVersion } = await preparePlanReviewVersion(fixture.root, plan.name, document.path, {
            runwieldSessionId: "original-session",
        });
        const retained = serializePlanReviewVersion(displayedVersion);
        ok(retained);
        const transported = JSON.parse(JSON.stringify(retained));
        equal(restorePlanReviewVersion(transported, "different-session"), undefined);
        equal(
            restorePlanReviewVersion(
                { ...retained, planId: "different-plan" as typeof plan.planId },
                "original-session",
            ),
            undefined,
        );
        const restored = restorePlanReviewVersion(transported, "original-session");
        ok(restored);
        deepEqual(Object.keys(restored), ["planId", "revision"]);
        equal(retained.source.kind, "individual");
        const reviewed = retained.source.review;
        const legacyMetadata = {
            cwd: fixture.root,
            planId: plan.planId,
            expectedStatus: reviewed.reviewEvidence?.status,
            expectedWorktree: reviewed.reviewEvidence?.worktree,
            expectedRevision: reviewed.planRevision,
            packageInput: reviewed.packageInput,
            reviewedSource: {
                planName: reviewed.planName,
                path: reviewed.planPath,
                markdown: reviewed.planWithFrontMatter,
                revision: reviewed.planRevision,
                attrs: reviewed.originalAttrs,
            },
        };
        equal(
            restoreLegacyPlanReviewVersion({ ...legacyMetadata, packageInput: undefined }, "original-session")
                .displayedVersion,
            undefined,
        );
        equal(
            restoreLegacyPlanReviewVersion(
                { ...legacyMetadata, expectedRevision: "different-source" },
                "original-session",
            ).displayedVersion,
            undefined,
        );
        const legacy = restoreLegacyPlanReviewVersion(legacyMetadata, "original-session").displayedVersion;
        ok(legacy);
        const decision = {
            event: "review_approved" as const,
            displayedVersion: restored,
            approvalAction: "later" as const,
        };
        const foreign = openProjectPlanLifecycle(other.identity.projectId, { admitted: other.identity });
        equal((await foreign.applyEvent(plan.planId, decision)).cancellationReason, "stale_plan_review");
        const foreignStore = openProjectPlanStore(other.identity.projectId, { admitted: other.identity });
        equal((await foreignStore.read(plan.planId)).attrs.status, "draft");
        await checkoutPlanAccess.withWorkflow(fixture.root, plan.name, () =>
            seedPlanController(fixture.root, { planName: plan.name }, { failureReason: "New Core evidence." }),
        );
        const controllerUpdated = await store.read(plan.planId);
        ok(controllerUpdated.revision !== plan.revision);
        equal(controllerUpdated.body, plan.body);
        equal(controllerUpdated.attrs.status, plan.attrs.status);
        equal(
            (await lifecycle.applyEvent(plan.planId, { ...decision, displayedVersion: legacy })).cancellationReason,
            "stale_plan_review",
        );
        deepEqual(await store.read(plan.planId), controllerUpdated);
        const edited = await store.editBody(plan.planId, {
            body: "Newer text.\n",
            expectedRevision: controllerUpdated.revision,
        });
        equal((await lifecycle.applyEvent(plan.planId, decision)).cancellationReason, "stale_plan_review");
        equal(
            (await lifecycle.applyEvent(plan.planId, { ...decision, displayedVersion: legacy })).cancellationReason,
            "stale_plan_review",
        );
        deepEqual(await store.read(plan.planId), edited);
    } finally {
        await Promise.all([fixture.cleanup(), other.cleanup()]);
    }
});

test("an older retained Markdown display can prove that a Sequence member changed only in bookkeeping", async () => {
    const fixture = await packageFixture();
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            await seedPlan(fixture.root, "sequence", "# Sequence\n", {
                planId: "retained-sequence",
                classification: "PROJECT",
                type: "sequence",
                status: "draft",
            });
            await seedPlan(fixture.root, "sequence/child", "# Child\n", {
                planId: "retained-child",
                classification: "PLANNED_CHANGE",
                status: "draft",
                parentPlan: "sequence",
                order: 1,
            });
            const documents = await prepareSequenceReviewPresentation(fixture.root, "sequence");
            const oldDisplay = documents.map(({ reviewRevision: _reviewRevision, ...doc }) => doc);
            const [parent] = documents;
            const bytes = await readFile(parent.planPath, "utf8");
            await writeFile(parent.planPath, bytes.replace(/^---\n/, '---\nupdatedAt: "2026-12-02T15:00:00Z"\n'));
            const current = await prepareSequenceReviewPresentation(fixture.root, "sequence");
            ok(current[0].revision !== parent.revision);
            const version = await prepareSequenceReviewVersion(fixture.root, "sequence", oldDisplay);
            equal(
                planReviewDocumentRevision(version),
                planReviewDocumentRevision(await prepareSequenceReviewVersion(fixture.root, "sequence", current)),
            );
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a Sequence review survives member timestamps and JSON bookkeeping and keeps the reviewer's edit", async () => {
    const fixture = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const parent = await store.create({
            planName: "sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        const child = await store.create({
            planName: "sequence/child",
            contextMarkdown: "# Child\n",
            parentPlan: parent.name,
            definition: { classification: "PLANNED_CHANGE", order: 1 },
        });
        const shown = await prepareSequenceReviewPresentation(fixture.root, parent.name);
        const sessionId = "timestamp-sequence";
        const version = await prepareSequenceReviewVersion(fixture.root, parent.name, shown, sessionId);
        const documentRevision = planReviewDocumentRevision(version);
        ok(documentRevision);
        const serialized = serializePlanReviewVersion(version);
        ok(serialized?.source.kind === "sequence");
        const legacy = restorePlanReviewVersion(
            {
                ...serialized,
                source: {
                    kind: "sequence",
                    documents: serialized.source.documents.map(
                        ({ reviewRevision: _revision, packageInput, ...document }) => {
                            ok(packageInput);
                            const { inputs, definitionHash } = packageInput;
                            return { ...document, packageInput: { inputs, definitionHash } };
                        },
                    ),
                },
            },
            sessionId,
        );
        ok(legacy);
        const legacyRevision = planReviewDocumentRevision(legacy);
        ok(legacyRevision && legacyRevision !== documentRevision);

        for (const plan of [parent, child]) {
            await checkoutPlanAccess.withWorkflow(fixture.root, plan.name, () =>
                seedPlanController(fixture.root, { planName: plan.name }, { updatedAt: "2026-12-02T15:00:00Z" }),
            );
        }
        const legacyRefresh = await refreshPlanReviewVersion(fixture.root, legacy, {
            legacyDocumentRevision: legacyRevision,
        });
        equal(legacyRefresh.documentRevision, legacyRevision);
        equal(legacyRefresh.displayedVersion, legacy);
        equal((await refreshPlanReviewVersion(fixture.root, legacy)).documentRevision, documentRevision);
        const shownChild = shown.find(({ planId }) => planId === child.planId);
        ok(shownChild);
        await writeFile(shownChild.planPath, `${shownChild.plan}\n`);
        const formatted = await refreshPlanReviewVersion(fixture.root, legacy, {
            legacyDocumentRevision: legacyRevision,
        });
        ok(formatted.documentRevision !== legacyRevision);
        await writeFile(shownChild.planPath, shownChild.plan);
        const validation = join(dirname(shownChild.planPath), "validation.md");
        const validationBefore = await readFile(validation, "utf8");
        await writeFile(validation, "# New validation requirements\n");
        const changed = await refreshPlanReviewVersion(fixture.root, legacy, {
            legacyDocumentRevision: legacyRevision,
        });
        ok(changed.documentRevision !== legacyRevision);
        await writeFile(validation, validationBefore);

        for (const plan of [parent, child]) {
            const member = shown.find(({ planId }) => planId === plan.planId);
            ok(member);
            await reorderPlanFixtureDefinition(member.planPath);
            const current = await store.read(plan.planId);
            ok(current.revision !== member.revision);
        }

        const openedAfterBookkeeping = await prepareSequenceReviewVersion(fixture.root, parent.name, shown, sessionId);
        equal(planReviewDocumentRevision(openedAfterBookkeeping), documentRevision);
        const restored = restorePlanReviewVersion(JSON.parse(JSON.stringify(serialized)), sessionId);
        ok(restored);
        const refreshed = await refreshPlanReviewVersion(fixture.root, restored);
        equal(refreshed.documentRevision, documentRevision);

        const decision = {
            approved: true,
            approvalAction: "later" as const,
            documents: shown.map(({ planId, plan }) => ({
                planId,
                plan: planId === child.planId ? `${plan}\nReviewer's edit.\n` : plan,
            })),
        };
        const result = await checkoutPlanReview.applySequence(fixture.root, restored, decision, documentRevision);
        ok(result.approved, result.feedback ?? "Sequence approval was rejected");
        equal((await store.read(child.planId)).body, "# Child\n\nReviewer's edit.\n");
        deepEqual(await checkoutPlanReview.applySequence(fixture.root, restored, decision, documentRevision), result);
    } finally {
        await fixture.cleanup();
    }
});

test("a Sequence review only applies entered edits after refreshing changed workflow evidence", async () => {
    const fixture = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const parent = await store.create({
            planName: "sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        const child = await store.create({
            planName: "sequence/child",
            contextMarkdown: "# Child\n",
            parentPlan: parent.name,
            definition: { classification: "PLANNED_CHANGE", order: 1 },
        });
        const shown = await prepareSequenceReviewPresentation(fixture.root, parent.name);
        const version = await prepareSequenceReviewVersion(fixture.root, parent.name, shown);
        const oldRevision = planReviewDocumentRevision(version);
        ok(oldRevision);
        await checkoutPlanAccess.withWorkflow(fixture.root, child.name, () =>
            seedPlanController(
                fixture.root,
                { planName: child.name },
                { updatedAt: "2026-12-02T15:00:00Z", failureReason: "New controller evidence." },
            ),
        );

        const decision = {
            approved: true,
            approvalAction: "later" as const,
            documents: shown.map(({ planId, plan }) => ({
                planId,
                plan: planId === child.planId ? `${plan}\nReviewer's edit.\n` : plan,
            })),
        };
        const stale = await checkoutPlanReview.applySequence(fixture.root, version, decision, oldRevision);
        equal(stale.cancellationReason, "stale_plan_review");
        equal((await store.read(child.planId)).body, child.body);
        equal((await store.read(parent.planId)).attrs.status, "draft");
        const refreshed = await refreshPlanReviewVersion(fixture.root, version);
        ok(refreshed.documentRevision !== oldRevision);
        const saved = await checkoutPlanReview.applySequence(
            fixture.root,
            version,
            decision,
            refreshed.documentRevision,
        );
        ok(saved.approved, saved.feedback ?? "Refreshed Sequence approval was rejected");
        equal((await store.read(child.planId)).body, "# Child\n\nReviewer's edit.\n");
    } finally {
        await fixture.cleanup();
    }
});

test("independent Sequence reviews with the same parent revision retain different child content", async () => {
    const fixture = await packageFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const parent = await store.create({
            planName: "sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        const child = await store.create({
            planName: "sequence/child",
            contextMarkdown: "# Child\n",
            parentPlan: parent.name,
            definition: { classification: "PLANNED_CHANGE", order: 1 },
        });
        const before = await prepareSequenceReviewPresentation(fixture.root, parent.name);
        const beforeVersion = await prepareSequenceReviewVersion(fixture.root, parent.name, before);
        const formatting = await store.editBody(child.planId, {
            body: "# Child\n\n",
            expectedRevision: child.revision,
        });
        const formatted = await refreshPlanReviewVersion(fixture.root, beforeVersion);
        ok(formatted.documentRevision !== planReviewDocumentRevision(beforeVersion));
        await store.editBody(child.planId, { body: "# Revised Child\n", expectedRevision: formatting.revision });
        const after = await prepareSequenceReviewPresentation(fixture.root, parent.name);
        const afterVersion = await prepareSequenceReviewVersion(fixture.root, parent.name, after);
        equal(afterVersion.revision, beforeVersion.revision);
        const decision = { event: "review_approved" as const, approvalAction: "later" as const };
        const stale = await lifecycle.applyEvent(parent.planId, {
            ...decision,
            displayedVersion: beforeVersion,
            documents: before.map(({ plan, planId }) => ({ plan, planId })),
        });
        equal(stale.cancellationReason, "stale_plan_review");
        equal((await store.read(parent.planId)).attrs.status, "draft");
        equal((await store.read(child.planId)).attrs.status, "draft");
        const approved = await lifecycle.applyEvent(parent.planId, {
            ...decision,
            displayedVersion: afterVersion,
            documents: after.map(({ plan, planId }) => ({ plan, planId })),
        });
        equal(approved.approved, true, approved.feedback || "Sequence review was not applied");
        equal((await store.read(child.planId)).body, "# Revised Child\n");
        equal((await store.read(parent.planId)).attrs.status, "ready_for_work");
    } finally {
        await fixture.cleanup();
    }
});

for (const changed of ["timestamp", "workflow policy"] as const) {
    test(`a historical private root review verifies the selected Plan after a ${changed} change`, async () => {
        const fixture = await packageFixture();
        try {
            const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
            const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
            const plan = await store.create({
                planName: "old-root-review",
                contextMarkdown: "# Original Plan\n",
                definition: { classification: "PLANNED_CHANGE" },
            });
            const document = await checkoutPlanDocuments.open(fixture.root).load(plan.name);
            ok(document);
            const session = "historical-root-review";
            const { displayedVersion } = await preparePlanReviewVersion(fixture.root, plan.name, document.path, {
                runwieldSessionId: session,
            });
            const version = serializePlanReviewVersion(displayedVersion);
            ok(version?.source.kind === "individual" && version.source.review.packageInput);
            delete version.source.review.reviewDocumentRevision;
            delete version.source.review.packageInput.reviewWorkflowRevision;
            delete version.source.review.packageInput.reviewDocumentsRevision;
            const restored = restorePlanReviewVersion(version, session);
            ok(restored);
            const shown = planReviewDocumentRevision(restored);
            ok(shown);

            await checkoutPlanAccess.withWorkflow(fixture.root, plan.name, () =>
                seedPlanController(fixture.root, { planName: plan.name }, { updatedAt: "2026-11-01T00:00:00.000Z" }),
            );
            const afterTimestamp = await store.read(plan.planId);
            ok(afterTimestamp.revision !== plan.revision);
            if (changed === "workflow policy") {
                await seedPlanPublicationPolicy(fixture.root, plan.name, {
                    attemptId: randomUUID(),
                    plans: true,
                    workRecords: false,
                    autoGenerateRecords: false,
                });
                const afterPolicy = await store.read(plan.planId);
                ok(afterPolicy.revision !== afterTimestamp.revision);
                equal(afterPolicy.body, afterTimestamp.body);
                deepEqual(afterPolicy.attrs, afterTimestamp.attrs);
            }

            const echoed = await refreshPlanReviewVersion(fixture.root, restored, { legacyDocumentRevision: shown });
            const decision = { event: "review_approved" as const, approvalAction: "later" as const };
            const applied = await lifecycle.applyEvent(plan.planId, { ...decision, displayedVersion: restored });
            if (changed === "timestamp") {
                equal(echoed.documentRevision, shown);
                ok(applied.approved, applied.feedback || "The historical review was rejected");
            } else {
                ok(echoed.documentRevision !== shown);
                equal(applied.cancellationReason, "stale_plan_review");
                equal((await store.read(plan.planId)).attrs.status, "draft");
                const refreshed = await refreshPlanReviewVersion(fixture.root, restored);
                equal(refreshed.documentRevision, echoed.documentRevision);
                const approved = await lifecycle.applyEvent(plan.planId, {
                    ...decision,
                    displayedVersion: refreshed.displayedVersion,
                });
                ok(approved.approved, approved.feedback || "The refreshed review was rejected");
            }
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const parentChange of ["none", "validation document", "workflow policy"] as const) {
    test(`a historical alternate review token requires proof for ${parentChange === "none" ? "a standalone Plan" : `the parent's ${parentChange}`}`, async () => {
        const fixture = await packageFixture();
        try {
            const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
            const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
            const parent =
                parentChange === "none"
                    ? undefined
                    : await store.create({
                          planName: "parent",
                          contextMarkdown: "# Parent\n",
                          definition: { classification: "PROJECT" },
                      });
            const plan = await store.create({
                planName: "reviewed-plan",
                contextMarkdown: "# Original Plan\n",
                parentPlan: parent?.name,
                definition: { classification: "PLANNED_CHANGE" },
            });
            const documents = checkoutPlanDocuments.open(fixture.root);
            const document = await documents.load(plan.name);
            ok(document);
            const session = "historical-alternate-review";
            const original = await preparePlanReviewVersion(fixture.root, plan.name, document.path, {
                runwieldSessionId: session,
            });
            const historicalSource = serializePlanReviewVersion(original.displayedVersion);
            ok(historicalSource?.source.kind === "individual" && historicalSource.source.review.packageInput);
            delete historicalSource.source.review.reviewDocumentRevision;
            delete historicalSource.source.review.packageInput.reviewWorkflowRevision;
            delete historicalSource.source.review.packageInput.reviewDocumentsRevision;
            const historical = restorePlanReviewVersion(historicalSource, session);
            ok(historical);

            await store.editBody(plan.planId, { body: "# Revised Plan\n", expectedRevision: plan.revision });
            const revised = await preparePlanReviewVersion(fixture.root, plan.name, document.path, {
                runwieldSessionId: session,
            });
            const revisedSource = serializePlanReviewVersion(revised.displayedVersion);
            ok(revisedSource?.source.kind === "individual");
            const { planRevision } = revisedSource.source.review;
            delete revisedSource.source.review.reviewDocumentRevision;
            const revisedHistorical = restorePlanReviewVersion(revisedSource, session);
            ok(revisedHistorical);
            const oldHostRefreshed = planReviewDocumentRevision(revisedHistorical);
            ok(oldHostRefreshed && oldHostRefreshed !== planReviewDocumentRevision(historical));

            if (parentChange === "validation document") {
                const parentDocument = await documents.load(parent!.name);
                ok(parentDocument);
                await writeFile(join(dirname(parentDocument.path), "validation.md"), "# New requirements\n");
            } else if (parentChange === "workflow policy") {
                await seedPlanPublicationPolicy(fixture.root, parent!.name, {
                    attemptId: randomUUID(),
                    plans: true,
                    workRecords: false,
                    autoGenerateRecords: false,
                });
            }
            const echoed = await refreshPlanReviewVersion(fixture.root, historical, {
                legacyDocumentRevision: oldHostRefreshed,
            });
            if (parent) {
                equal((await store.read(plan.planId)).revision, planRevision);
                ok(echoed.documentRevision !== oldHostRefreshed);
                equal((await store.read(plan.planId)).attrs.status, "draft");
            } else {
                equal(echoed.documentRevision, oldHostRefreshed);
            }
            const accepted = parent ? await refreshPlanReviewVersion(fixture.root, historical) : echoed;
            equal(accepted.documentRevision, echoed.documentRevision);
            const result = await lifecycle.applyEvent(plan.planId, {
                event: "review_approved",
                approvalAction: "later",
                displayedVersion: accepted.displayedVersion,
            });
            ok(result.approved, result.feedback || "The current reviewed source was rejected");
            equal((await store.read(plan.planId)).body, "# Revised Plan\n");
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const wire of ["current", "legacy"] as const) {
    test(`${wire} private review transport accepts the original source and recovers a lost reply`, async () => {
        const fixture = await packageFixture();
        try {
            const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
            const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
            const parent = await store.create({
                planName: "transport-parent",
                contextMarkdown: "# Parent Plan\n",
                definition: { classification: "PROJECT" },
            });
            const plan = await store.create({
                planName: "transport-review",
                parentPlan: parent.name,
                contextMarkdown: "# Prepared review\n\nOriginal immutable prose.\n",
                definition: {
                    classification: "PLANNED_CHANGE",
                    summary: "Definition prose kept with the Plan.",
                    workKind: "FEATURE",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            const document = await checkoutPlanDocuments.open(fixture.root).load(plan.name);
            ok(document);
            const sessionId = "transported-review-session";
            const { displayedVersion } = await preparePlanReviewVersion(fixture.root, plan.name, document.path, {
                runwieldSessionId: sessionId,
            });
            const retained = serializePlanReviewVersion(displayedVersion);
            ok(retained?.source.kind === "individual");
            const review = retained.source.review;
            ok(review.packageInput);
            const {
                reviewDocumentsRevision: _documentsRevision,
                reviewWorkflowRevision: _workflowRevision,
                ...legacyPackageInput
            } = review.packageInput;
            const oldMeta = {
                cwd: fixture.root,
                planId: plan.planId,
                expectedStatus: review.reviewEvidence?.status,
                expectedWorktree: review.reviewEvidence?.worktree,
                expectedRevision: review.planRevision,
                packageInput: legacyPackageInput,
                reviewedSource: {
                    planName: plan.name,
                    path: review.planPath,
                    markdown: review.planWithFrontMatter,
                    revision: review.planRevision,
                    attrs: review.originalAttrs,
                },
            };
            const operationId = randomUUID();
            const key = createHash("sha256")
                .update(`${getHomeDir()}:${sessionId}:${operationId}`)
                .digest("hex")
                .slice(0, 40);
            const socket = platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
            const restore = async (serialized = retained) => {
                const server = createServer((_request, response) => {
                    response.end(
                        JSON.stringify({
                            operationId,
                            events: [],
                            queuedMessages: [],
                            interaction: {
                                type: "plan_review",
                                id: "transported-interaction",
                                _meta: wire === "legacy" ? oldMeta : { planId: plan.planId },
                            },
                            ...(wire === "current" && { reviewVersion: serialized }),
                        }),
                    );
                });
                const listener = createSocketServer((connection) => server.emit("connection", connection));
                try {
                    await new Promise<void>((resolve, reject) =>
                        listener.once("error", reject).listen(socket, resolve),
                    );
                    const snapshot = await liveSession.read(sessionId, operationId);
                    return snapshot.interaction?._meta?.displayedVersion;
                } finally {
                    await new Promise<void>((resolve) => listener.close(() => resolve()));
                }
            };
            if (wire === "current")
                equal(await restore({ ...retained, runwieldSessionId: "different-session" }), undefined);
            const original = await restore();
            ok(original);
            for (const name of [parent.name, plan.name]) {
                await checkoutPlanAccess.withWorkflow(fixture.root, name, () =>
                    seedPlanController(fixture.root, { planName: name }, { updatedAt: "2026-11-01T00:00:00.000Z" }),
                );
            }
            const originallyShown = planReviewDocumentRevision(original);
            const refreshed = await refreshPlanReviewVersion(fixture.root, original, {
                legacyDocumentRevision: originallyShown,
            });
            equal(refreshed.documentRevision, originallyShown);
            const intent = {
                event: "review_approved" as const,
                approvalAction: "run" as const,
                executionAgent: "frontend-engineer" as const,
                collaborationRecommendation: "pair" as const,
                feedback: "Keep the annotation with this decision.",
            };
            const committed = await lifecycle.applyEvent(plan.planId, { ...intent, displayedVersion: original });
            deepEqual(committed, {
                planId: plan.planId,
                revision: (await store.read(plan.planId)).revision,
                approved: true,
                approvalAction: "run",
                feedback: intent.feedback,
                planAttrs: {
                    status: "approved",
                    classification: "PLANNED_CHANGE",
                    workKind: "FEATURE",
                    executionAgent: "frontend-engineer",
                    collaborationRecommendation: "pair",
                },
            });
            const history = await store.history.list(plan.planId);
            equal(history.milestones.length, 1);
            equal((await store.history.read(plan.planId, history.milestones[0].version))["context.md"], plan.body);
            const edited = await store.revise(plan.planId, {
                expectedRevision: committed.revision!,
                contextMarkdown: "# Persisted edit\n",
                definition: {
                    classification: "PLANNED_CHANGE",
                    workKind: "REFACTOR",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            equal(edited.attrs.executionAgent, "engineer");
            equal(edited.attrs.workKind, "REFACTOR");
            const restored = await restore();
            ok(restored);
            deepEqual(await lifecycle.applyEvent(plan.planId, { ...intent, displayedVersion: restored }), committed);
            equal(
                (
                    await lifecycle.applyEvent(plan.planId, {
                        event: "review_feedback",
                        feedback: "A different intent",
                        displayedVersion: restored,
                    })
                ).cancellationReason,
                "stale_plan_review",
            );
            deepEqual(await store.read(plan.planId), edited);
            equal((await store.history.list(plan.planId)).milestones.length, 1);
        } finally {
            await fixture.cleanup();
        }
    });
}

test("reordering a displayed Plan decision returns its revision and a single approval milestone", async () => {
    const fixture = await packageFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const plan = await store.create({
            planName: "review",
            contextMarkdown: "Original prose.\n",
            definition: { classification: "PLANNED_CHANGE" },
        });
        const document = await checkoutPlanDocuments.open(fixture.root).load(plan.name);
        ok(document);
        const { displayedVersion } = await preparePlanReviewVersion(fixture.root, plan.name, document.path);
        const decision = {
            event: "review_approved" as const,
            displayedVersion,
            approvalAction: "later" as const,
            plan: "Approved prose.\n",
        };
        const reordered = {
            plan: decision.plan,
            approvalAction: decision.approvalAction,
            displayedVersion,
            event: decision.event,
        };
        const [approved, repeated] = await Promise.all([
            lifecycle.applyEvent(plan.planId, decision),
            lifecycle.applyEvent(plan.planId, reordered),
        ]);
        equal(approved.approved, true);
        deepEqual(repeated, approved);
        deepEqual(await lifecycle.applyEvent(plan.planId, reordered), approved);
        const changed = await lifecycle.applyEvent(plan.planId, { ...reordered, plan: "Different prose.\n" });
        equal(changed.cancellationReason, "stale_plan_review");
        const current = await store.read(plan.planId);
        equal(current.revision, approved.revision);
        equal(current.body, "Approved prose.\n");
        equal((await store.history.list(plan.planId)).milestones.length, 1);
    } finally {
        await fixture.cleanup();
    }
});

test("a replayed Sequence handoff uses the child attributes from the committed decision", async () => {
    const fixture = await packageFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const parent = await store.create({
            planName: "sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        const child = await store.create({
            planName: "sequence/child",
            contextMarkdown: "# Child\n",
            parentPlan: parent.name,
            definition: {
                classification: "PLANNED_CHANGE",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        const documents = await prepareSequenceReviewPresentation(fixture.root, parent.name);
        const sessionId = "sequence-session";
        const displayedVersion = await prepareSequenceReviewVersion(fixture.root, parent.name, documents, sessionId);
        const decision = {
            approved: true,
            approvalAction: "run" as const,
            documents: documents.map(({ plan, planId }) => ({ plan, planId })),
        };
        const committed = await checkoutPlanReview.applySequence(fixture.root, displayedVersion, decision);
        ok(committed.approved, committed.feedback || "Sequence was not approved");
        equal(committed.sequence?.planAttrs?.executionAgent, "engineer");
        equal(committed.sequence?.planAttrs?.collaborationRecommendation, "autonomous");

        const ready = await store.read(child.planId);
        deepEqual(committed.sequence?.approval, { planId: child.planId, revision: ready.revision });
        const newer = await store.revise(child.planId, {
            expectedRevision: ready.revision,
            contextMarkdown: ready.body,
            parentPlan: parent.name,
            definition: {
                classification: "PLANNED_CHANGE",
                order: 1,
                executionAgent: "frontend-engineer",
                collaborationRecommendation: "pair",
            },
        });
        equal(newer.attrs.executionAgent, "frontend-engineer");
        const retained = serializePlanReviewVersion(displayedVersion);
        ok(retained);
        const restored = restorePlanReviewVersion(retained, sessionId);
        ok(restored);
        const replay = await checkoutPlanReview.applySequence(fixture.root, restored, decision);
        deepEqual(replay, committed);
        const projected = await lifecycle.applyEvent(parent.planId, {
            ...decision,
            documents: decision.documents.map(({ plan, planId }) => ({ planId, plan })),
            event: "review_approved",
            displayedVersion,
        });
        equal(projected.planId, parent.planId);
        equal(projected.revision, committed.revision);
        equal(Object.hasOwn(projected, "sequence"), false);
        equal(Object.hasOwn(projected, "planAttrs"), false);
        equal((await store.read(child.planId)).revision, newer.revision);
    } finally {
        await fixture.cleanup();
    }
});
