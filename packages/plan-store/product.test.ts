import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects, type Project } from "@runwield/projects";
import { openPlanStore, planBodyHash, planRevision, type PlanWriter } from "./index.ts";

async function withTempPlanStore(run: (store: ReturnType<typeof openPlanStore>, project: Project) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "rw-product-store-"));
    try {
        const project = await projects.open(root);
        const store = openPlanStore(project);
        await run(store, project);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

async function withLock<T>(
    plans: ReturnType<typeof openPlanStore>["plans"],
    id: string,
    owner: string,
    run: (writer: PlanWriter) => Promise<T>,
): Promise<T> {
    const writer = await plans.lock(id, owner);
    try {
        return await run(writer);
    } finally {
        await plans.unlock(writer);
    }
}

const initialBody = [
    "# Saved Checkout Recovery",
    "",
    "## Product Agreement",
    "",
    "Restore cart items and selected shipping after reopening checkout.",
].join("\n");

const protoHtml = "<!doctype html><html><body><main>Prototype v1</main></body></html>";
const protoHtmlV2 = "<!doctype html><html><body><main>Prototype v2</main></body></html>";

test("adding a prototype to an ordinary Plan does not create product origin", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.write({ name: "ordinary-plan", type: "change", body: "# Ordinary Plan\n\nBody." });
        await withLock(plans, created.id, "owner", (writer) =>
            plans.submitPrototype(
                created.id,
                {
                    prototypeId: "checkout",
                    title: "Checkout",
                    html: protoHtml,
                    screens: [{ id: "main", label: "Main" }],
                    states: [{ id: "ready", label: "Ready" }],
                },
                writer,
                planRevision(created),
            ),
        );
        const updatedPlan = await plans.get(created.id);
        expect(updatedPlan.productOrigin).toBeUndefined();
        expect(updatedPlan.product).toBeUndefined();
        expect((await plans.productEligibility(created.id, "technical_review")).eligible).toBe(true);
    });
});

test("beginProductDraft -> acceptProductRevision keeps draft, deduplicates, retains across rename/archive/restore, and deletes with Plan", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.beginProductDraft({
            name: "checkout-recovery",
            type: "change",
            body: initialBody,
        });
        expect(created.productOrigin).toBe(true);
        expect(created.product?.phase).toBe("product");
        expect(created.state.status).toBe("draft");

        await withLock(plans, created.id, "owner", (writer) =>
            plans.submitPrototype(
                created.id,
                {
                    prototypeId: "checkout",
                    title: "Checkout Flow",
                    html: protoHtml,
                    screens: [{ id: "main", label: "Main" }],
                    states: [{ id: "ready", label: "Ready" }],
                },
                writer,
                planRevision(created),
            ),
        );
        const withProtoPlan = await plans.get(created.id);

        await expect(
            withLock(plans, withProtoPlan.id, "owner", (writer) =>
                plans.approve(withProtoPlan.id, planRevision(withProtoPlan), writer),
            ),
        ).rejects.toThrow(/product/i);

        const firstAccept = await withLock(plans, withProtoPlan.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: withProtoPlan.id,
                writer,
                expectedRevision: planRevision(withProtoPlan),
                destination: "planner",
                acceptedBy: "owner",
                feasibilityFindings: [
                    {
                        id: "f-1",
                        classification: "unavailable_today",
                        summary: "Coupon expiry reason needs a pricing API field.",
                    },
                ],
                decisions: ["Keep recovery local for 24 hours."],
                uncertainties: ["Pricing service rollout timeline."],
            }),
        );
        expect(firstAccept.deduplicated).toBe(false);
        expect(firstAccept.plan.state.status).toBe("draft");
        expect(firstAccept.plan.product?.phase).toBe("technical");
        expect(firstAccept.plan.product?.destination).toBe("planner");

        const secondAccept = await withLock(plans, firstAccept.plan.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: firstAccept.plan.id,
                writer,
                expectedRevision: planRevision(firstAccept.plan),
                destination: "planner",
                acceptedBy: "owner",
            }),
        );
        expect(secondAccept.deduplicated).toBe(true);
        expect(secondAccept.evidence.productRevisionId).toBe(firstAccept.evidence.productRevisionId);

        const renamed = await withLock(plans, secondAccept.plan.id, "owner", (writer) =>
            plans.write({ id: secondAccept.plan.id, name: "checkout-recovery-v2" }, writer),
        );
        await plans.archive(renamed.id);
        await plans.restore(renamed.id);

        const evidence = await plans.readProductAcceptance(renamed.id, firstAccept.evidence.productRevisionId);
        expect(evidence?.agreementText).toContain("Restore cart items");
        expect(evidence?.prototypeRefs).toHaveLength(1);
        expect(evidence?.feasibilityFindings[0]?.classification).toBe("unavailable_today");
        expect(evidence?.decisions).toEqual(["Keep recovery local for 24 hours."]);
        expect(evidence?.uncertainties).toEqual(["Pricing service rollout timeline."]);

        await plans.delete(renamed.id);
        await expect(plans.readProductAcceptance(renamed.id, firstAccept.evidence.productRevisionId)).rejects.toThrow();
    });
});

test("submitTechnicalPlan enforces trusted destination turn and guarded same-ID change->epic conversion", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.beginProductDraft({
            name: "checkout-epic-candidate",
            type: "change",
            body: initialBody,
        });
        const accepted = await withLock(plans, created.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: created.id,
                writer,
                expectedRevision: planRevision(created),
                destination: "architect",
                acceptedBy: "owner",
            }),
        );

        await expect(
            withLock(plans, created.id, "owner", (writer) => plans.write({ id: created.id, type: "epic" }, writer)),
        ).rejects.toThrow(/submitTechnicalPlan|type/i);

        await expect(
            withLock(plans, created.id, "planner", (writer) =>
                plans.submitTechnicalPlan({
                    id: created.id,
                    writer,
                    expectedRevision: planRevision(accepted.plan),
                    agentName: "planner",
                    turnId: "turn-1",
                    trustedSubmissionTurn: true,
                }),
            ),
        ).rejects.toThrow(/architect/i);

        await expect(
            withLock(plans, created.id, "architect", (writer) =>
                plans.submitTechnicalPlan({
                    id: created.id,
                    writer,
                    expectedRevision: planRevision(accepted.plan),
                    agentName: "architect",
                    turnId: "turn-1",
                    trustedSubmissionTurn: false,
                    targetType: "epic",
                }),
            ),
        ).rejects.toThrow(/live planning turn|trusted/i);

        const submitted = await withLock(plans, created.id, "architect", (writer) =>
            plans.submitTechnicalPlan({
                id: created.id,
                writer,
                expectedRevision: planRevision(accepted.plan),
                agentName: "architect",
                turnId: "turn-42",
                trustedSubmissionTurn: true,
                targetType: "epic",
            }),
        );
        expect(submitted.id).toBe(created.id);
        expect(submitted.type).toBe("epic");
        expect(submitted.product?.phase).toBe("submitted");
        expect(submitted.product?.submitted?.submittedByAgent).toBe("architect");
        expect((await plans.productEligibility(submitted.id, "technical_review")).eligible).toBe(true);
    });
});

test("agreement edits and prototype changes reopen product review while preserving earlier baselines", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.beginProductDraft({
            name: "reopen-check",
            type: "change",
            body: initialBody,
        });
        const accepted = await withLock(plans, created.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: created.id,
                writer,
                expectedRevision: planRevision(created),
                destination: "planner",
                acceptedBy: "owner",
            }),
        );
        const submitted = await withLock(plans, created.id, "planner", (writer) =>
            plans.submitTechnicalPlan({
                id: created.id,
                writer,
                expectedRevision: planRevision(accepted.plan),
                agentName: "planner",
                turnId: "turn-1",
                trustedSubmissionTurn: true,
            }),
        );
        expect(submitted.product?.phase).toBe("submitted");

        const technicalEdit = await withLock(plans, created.id, "planner", (writer) =>
            plans.write(
                {
                    id: created.id,
                    body: `${initialBody}\n\n## Implementation\nUse localStorage.`,
                    expectedHash: planBodyHash(submitted.body),
                },
                writer,
            ),
        );
        expect(technicalEdit.product?.phase).toBe("technical");

        const reSubmitted = await withLock(plans, created.id, "planner", (writer) =>
            plans.submitTechnicalPlan({
                id: created.id,
                writer,
                expectedRevision: planRevision(technicalEdit),
                agentName: "planner",
                turnId: "turn-2",
                trustedSubmissionTurn: true,
            }),
        );
        expect(reSubmitted.product?.phase).toBe("submitted");

        await withLock(plans, created.id, "owner", (writer) =>
            plans.submitPrototype(
                created.id,
                {
                    prototypeId: "checkout",
                    title: "Checkout v2",
                    html: protoHtmlV2,
                    screens: [{ id: "main", label: "Main" }],
                    states: [{ id: "ready", label: "Ready" }],
                },
                writer,
                planRevision(reSubmitted),
            ),
        );
        const protoChangedPlan = await plans.get(created.id);
        expect(protoChangedPlan.product?.phase).toBe("product");
        expect((await plans.productEligibility(created.id, "technical_review")).eligible).toBe(false);

        const prior = await plans.readProductAcceptance(created.id, accepted.evidence.productRevisionId);
        expect(prior?.agreementText).toContain("Restore cart items");

        const agreementEdited = await withLock(plans, created.id, "product-planner", (writer) =>
            plans.write(
                {
                    id: created.id,
                    body: `${initialBody} Also clear expired coupons.`,
                    expectedHash: planBodyHash(protoChangedPlan.body),
                },
                writer,
            ),
        );
        expect(agreementEdited.product?.phase).toBe("product");
    });
});

test("technical prototypes with optional screens/states do not reopen accepted product agreements and reject scope changes", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.beginProductDraft({
            name: "tech-proto-check",
            type: "change",
            body: initialBody,
        });
        const accepted = await withLock(plans, created.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: created.id,
                writer,
                expectedRevision: planRevision(created),
                destination: "planner",
                acceptedBy: "owner",
            }),
        );
        const submitted = await withLock(plans, created.id, "planner", (writer) =>
            plans.submitTechnicalPlan({
                id: created.id,
                writer,
                expectedRevision: planRevision(accepted.plan),
                agentName: "planner",
                turnId: "turn-1",
                trustedSubmissionTurn: true,
            }),
        );
        expect(submitted.product?.phase).toBe("submitted");

        // Submit technical prototype without screens/states.
        const techV1 = await withLock(plans, created.id, "planner", (writer) =>
            plans.submitPrototype(
                created.id,
                {
                    prototypeId: "state-explorer",
                    title: "State Explorer",
                    scope: "technical",
                    html: protoHtml,
                },
                writer,
                planRevision(submitted),
            ),
        );
        expect(techV1.revision.screens).toEqual([]);
        expect(techV1.revision.states).toEqual([]);
        let current = await plans.get(created.id);
        expect(current.product?.phase).toBe("submitted");
        expect((await plans.productEligibility(created.id, "technical_review")).eligible).toBe(true);

        // Update technical prototype -> still does not reopen.
        await withLock(plans, created.id, "planner", (writer) =>
            plans.submitPrototype(
                created.id,
                {
                    prototypeId: "state-explorer",
                    title: "State Explorer v2",
                    scope: "technical",
                    html: protoHtmlV2,
                },
                writer,
                planRevision(current),
            ),
        );
        current = await plans.get(created.id);
        expect(current.product?.phase).toBe("submitted");
        const listed = await plans.listPrototypes(created.id);
        expect(listed[0]?.scope).toBe("technical");
        const readResult = await plans.readPrototype(
            { planId: created.id, prototypeId: "state-explorer", revisionId: "rev-2" },
            { requestingPlanId: created.id },
        );
        expect(readResult.scope).toBe("technical");

        // Attempting to change scope on an existing prototypeId fails.
        await expect(
            withLock(plans, created.id, "planner", (writer) =>
                plans.submitPrototype(
                    created.id,
                    {
                        prototypeId: "state-explorer",
                        title: "State Explorer",
                        scope: "product",
                        html: protoHtml,
                    },
                    writer,
                    planRevision(current),
                ),
            ),
        ).rejects.toThrow(/already exists with scope "technical"/);

        // Retiring technical prototype -> still does not reopen.
        await withLock(plans, created.id, "planner", (writer) =>
            plans.retirePrototype(created.id, "state-explorer", writer, planRevision(current)),
        );
        current = await plans.get(created.id);
        expect(current.product?.phase).toBe("submitted");
        expect((await plans.productEligibility(created.id, "technical_review")).eligible).toBe(true);
    });
});

test("saveReview checks product eligibility on the post-edit product state before saving", async () => {
    await withTempPlanStore(async ({ plans }) => {
        const created = await plans.beginProductDraft({
            name: "review-edit-clears-submission",
            type: "change",
            body: "## Product Agreement\n\nPreserve cart items locally.\n",
        });
        await withLock(plans, created.id, "owner", (writer) =>
            plans.acceptProductRevision({
                id: created.id,
                writer,
                expectedRevision: planRevision(created),
                destination: "planner",
                acceptedBy: "owner",
            }),
        );
        const accepted = await plans.get(created.id);
        const submitted = await withLock(plans, created.id, "planner", (writer) =>
            plans.submitTechnicalPlan({
                id: created.id,
                writer,
                expectedRevision: planRevision(accepted),
                agentName: "planner",
                turnId: "turn-1",
                trustedSubmissionTurn: true,
            }),
        );
        expect(submitted.product?.phase).toBe("submitted");

        await expect(
            withLock(plans, created.id, "owner", (writer) =>
                plans.saveReview({
                    documents: [
                        {
                            writer,
                            expectedRevision: planRevision(submitted),
                            body: `${submitted.body}\n## Implementation\n\nUnreviewed technical change.\n`,
                        },
                    ],
                    approved: true,
                }),
            ),
        ).rejects.toThrow();

        const unchanged = await plans.get(created.id);
        expect(unchanged.state.status).toBe("draft");
        expect(unchanged.body).toBe(submitted.body);
        expect(unchanged.product?.phase).toBe("submitted");
    });
});
