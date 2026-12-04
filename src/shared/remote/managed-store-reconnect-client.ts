import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/** A reconnect starts a fresh remote process and reuses only the admitted personal owner. */
import { equal, ok, rejects } from "node:assert/strict";
import {
    checkoutPlanAccess,
    PlanAccessMismatchError,
    type PlanAccess,
    type PlanExecutionContext,
} from "@runwield/plans/checkout-access";
import type { ProjectStoreBinding } from "@runwield/plans/project-store-wire";
import { plans } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { recordPlanEvent } from "../testing/plan-state-fixture.ts";
import { stdinStream } from "../../testing/stdin-stream.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { activateRemoteProjectOwner } from "./managed-project-owner.ts";
import type { RemoteInteractiveConfig } from "./entry.ts";
const lines = processLines(stdinStream());
const input:
    | (Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> & {
          planId: string;
          expectedPath: string;
      })
    | (Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> & {
          savedAttempt: PlanExecutionContext;
          expectedPlanName: string;
      }) = JSON.parse((await lines.read()).value || "{}");
await lines.cancel();
const clear = await activateRemoteProjectOwner(input);
async function verifySavedAttempt(probe: Extract<typeof input, { savedAttempt: PlanExecutionContext }>) {
    const { readFrozenPlanExecutionDocuments } = await import("../../plan-store/index.ts");
    const { savedAttempt, expectedPlanName, cwd } = probe;
    const before = await checkoutPlanDocuments.open(cwd).load(expectedPlanName);
    ok(before);
    await rejects(
        checkoutPlanAccess.withAccess(
            cwd,
            savedAttempt.packageSelection,
            () => Promise.reject(new Error("A stale admission entered its callback.")),
            expectedPlanName,
        ),
        /Managed Plan admission changed/,
    );
    await checkoutPlanAccess.resumeAttempt(
        cwd,
        savedAttempt.packageSelection,
        savedAttempt.packageAttemptId,
        async () => {
            equal(
                (await readFrozenPlanExecutionDocuments(expectedPlanName, savedAttempt.packageInput))?.approvedMarkdown,
                "# In-place result\n",
            );
        },
        expectedPlanName,
    );
    await rejects(
        checkoutPlanAccess.resumeAttempt(
            cwd,
            savedAttempt.packageSelection,
            savedAttempt.packageAttemptId,
            () => Promise.reject(new Error("A mismatched Plan name entered its callback.")),
            `${expectedPlanName}-other`,
        ),
        (error) => error instanceof PlanAccessMismatchError && /names another Plan/.test(error.message),
    );
    // Exercise the saved wire format while holding the real Project, repository and reservation fixed.
    const savedAdmission: { kind: string; binding: ProjectStoreBinding } = JSON.parse(
        JSON.stringify(savedAttempt.packageSelection),
    );
    equal(savedAdmission.kind, "managed-plan");
    const wrongOwner = savedAdmission.binding.ownerId.startsWith("a") ? "b".repeat(64) : "a".repeat(64);
    const otherOwner: PlanAccess = JSON.parse(
        JSON.stringify({
            ...savedAdmission,
            binding: { ...savedAdmission.binding, ownerId: wrongOwner },
        }),
    );
    let entered = false;
    await rejects(
        checkoutPlanAccess.resumeAttempt(
            cwd,
            otherOwner,
            savedAttempt.packageAttemptId,
            () => {
                entered = true;
                return Promise.resolve();
            },
            expectedPlanName,
        ),
        (error) => error instanceof PlanAccessMismatchError && /different owner/.test(error.message),
    );
    equal(entered, false);
    equal((await checkoutPlanDocuments.open(cwd).load(expectedPlanName))?.revision, before.revision);
}

try {
    if ("savedAttempt" in input) await verifySavedAttempt(input);
    else await verifyReconnectedStore(input);
} finally {
    clear();
}

async function verifyReconnectedStore(probe: Extract<typeof input, { planId: string }>) {
    const input = probe;
    const { openProjectPlanLifecycle, readPlanResource } = await import("../../plan-store/index.ts");
    const { openProjectPlanStore } = await import("@runwield/plans/store");
    const { archiveSavedPlan, restoreSavedPlan } = await import("../testing/plan-query-fixture.ts");
    const plan = await checkoutPlanDocuments.open(input.cwd).load(input.planId);
    if (!plan || plan.path !== input.expectedPath || !plan.path.startsWith(input.resources.globalRoot))
        throw new Error("Reconnect changed canonical ownership.");
    await checkoutPlanAccess.withWorkflow(input.cwd, input.planId, async () => {
        const document = await readPlanResource(input.cwd, { planId: input.planId, planName: "import-source" });
        if (!document.body.includes("Preserve source bytes."))
            throw new Error("Reconnect lost canonical imported bytes.");
    });
    const checkout = projects.checkout.inspect(input.cwd);
    ok(checkout.kind === "existing");
    const planId = plans.identity.parse(input.planId);
    ok(planId);
    const store = openProjectPlanStore(checkout.identity.projectId);
    const lifecycle = openProjectPlanLifecycle(store.projectId);
    const current = await store.read(planId);
    ok(current.planId === planId && current.body.includes("Preserve source bytes."));
    const created = await store.create({ planName: "z-bound-store", contextMarkdown: "# Draft\n" });
    const alias = await store.create({ planName: created.planId, contextMarkdown: created.body });
    equal(alias.revision, created.revision);
    equal((await store.read(created.planId)).name, created.name);
    const edited = await store.editBody(created.planId, { body: "# Reviewed\n", expectedRevision: created.revision });
    equal(edited.body, "# Reviewed\n");
    equal((await store.read(alias.planId)).body, created.body);
    await recordPlanEvent({
        cwd: input.cwd,
        planName: created.name,
        expectedPlanId: created.planId,
        event: "review_approved",
        expectedRevision: edited.revision,
    });
    const approved = await store.read(created.planId);
    equal(approved.attrs.status, "approved");
    const ready = await lifecycle.applyEvent(created.planId, {
        event: "readiness_passed",
        expectedRevision: approved.revision,
    });
    const readyPlan = await store.read(ready.planId);
    equal(readyPlan.attrs.status, "ready_for_work");
    equal(readyPlan.revision, ready.revision);
    equal((await store.read(alias.planId)).attrs.status, "draft");
    const archived = await lifecycle.archive(created.planId, { expectedRevision: ready.revision, force: true });
    await rejects(() => store.read(created.planId));
    equal((await archiveSavedPlan(input.cwd, alias.name, { force: true })).attrs.planId, alias.planId);
    equal((await store.readArchived(created.planId)).body, edited.body);
    equal((await store.readArchived(alias.planId)).body, created.body);
    const restored = await lifecycle.restore(created.planId, archived.revision);
    const restoredPlan = await store.read(restored.planId);
    equal(restoredPlan.body, edited.body);
    equal(restoredPlan.revision, restored.revision);
    const restoredAlias = await restoreSavedPlan(input.cwd, alias.name);
    equal(restoredAlias.attrs.planId, alias.planId);
    ok(restoredAlias.attrs.restoredAt);
    ok(restoredAlias.attrs.restoredFromPath);
    equal((await store.read(alias.planId)).body, created.body);
    await recordPlanEvent({
        cwd: input.cwd,
        planName: alias.name,
        expectedPlanId: alias.planId,
        event: "review_approved",
        expectedRevision: (await store.read(alias.planId)).revision,
    });
    const approvedAlias = await store.read(alias.planId);
    equal(approvedAlias.attrs.status, "approved");
    await lifecycle.archive(created.planId, { expectedRevision: restored.revision, force: true });
    await lifecycle.archive(alias.planId, { expectedRevision: approvedAlias.revision, force: true });
    clear();
    await rejects(() => store.read(planId), /managed|owner|authority/i);
    await rejects(() => lifecycle.restore(created.planId, restored.revision), /managed|owner|authority/i);
}
