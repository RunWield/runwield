import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { prepareAttachedPlanning, resolvePlanningSelection } from "./planning.ts";
import {
    attachedWorkflowIdFor,
    currentAttachedProjectRoot,
    locateAttachedWorkflows,
    loadAttachedWorkflowRecord,
    writeAttachedWorkflowRecord,
    type AttachedWorkflowRecord,
} from "./record-store.ts";

test("an Attached workflow follows a moved Project but a different Project cannot claim the request", async () => {
    const parent = await mkdtemp(join(tmpdir(), "attached-"));
    const root = join(parent, "original");
    await mkdir(root);
    const location = locateAttachedWorkflows(root);
    const workflowId = attachedWorkflowIdFor(location.projectId, "start");
    const record: AttachedWorkflowRecord = {
        schemaVersion: 1,
        revision: 1,
        workflowId,
        projectRoot: location.projectRoot,
        request: { text: "review this", hostRequestId: "request" },
        evidence: { host: "external", hostVersion: "1", adapterVersion: "1", adapterContract: 1, coreVersion: "1" },
        state: "triaging",
        pendingAction: null,
        acceptedOperations: {},
        triageOutcome: null,
        plan: null,
        review: null,
        execution: null,
        pendingConsent: null,
        closure: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    expect((await writeAttachedWorkflowRecord(location, record, null)).status).toBe("written");
    const next = join(parent, "next");
    await rename(root, next);
    const moved = locateAttachedWorkflows(next);
    expect(moved.workflowsDir).toEqual(location.workflowsDir);
    const saved = await loadAttachedWorkflowRecord(moved, workflowId);
    if (saved.status !== "found") throw new Error("Lost workflow after move");
    expect(currentAttachedProjectRoot(saved.record)).toEqual(moved.projectRoot);
    expect((await writeAttachedWorkflowRecord(moved, record, null)).status).toBe("conflict");
    const other = await mkdtemp(join(parent, "other-"));
    expect((await loadAttachedWorkflowRecord(locateAttachedWorkflows(other), workflowId)).status).toBe("moved");
});

test("planning rechecks a host's stable Plan ID, body and target before continuing", async () => {
    const root = await mkdtemp(join(tmpdir(), "planning-"));
    const { plans } = openPlanStore(await projects.open(root));
    const plan = await plans.write({ name: "Example", body: "one", settings: { targetBranch: "main" } });
    const selection = { planName: plan.name, planId: plan.id, targetBranch: "main" };
    await expect(resolvePlanningSelection(root, { ...selection, targetBranch: "elsewhere" })).rejects.toThrow(
        "target branch",
    );
    const chosen = await resolvePlanningSelection(root, selection);
    expect(await prepareAttachedPlanning(root, chosen)).toEqual({ planName: plan.name, planId: plan.id });
    await plans.write({ id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "two" });
    await expect(prepareAttachedPlanning(root, chosen)).rejects.toThrow("changed");
    await plans.archive(plan.id);
    await plans.write({ name: plan.name, body: "replacement" });
    await expect(resolvePlanningSelection(root, selection)).rejects.toThrow("missing");
});
