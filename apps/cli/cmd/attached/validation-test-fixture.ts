import { ok as assert } from "node:assert/strict";
import { getPlanRevisionForText } from "@runwield/plans/format";
import {
    hostFixture,
    type HostFixtureOptions,
} from "../../../../test-support/integration/workflow/testing/validation-host-fixture.ts";
import { activate, runAttachedOperation } from "@runwield/connect";
import { EVIDENCE } from "./attached-test-fixture.ts";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import {
    type AttachedJsonObject,
    type AttachedLifecycleOperationName,
    type AttachedOperationResult,
    type AttachedWorkflowView,
} from "@runwield/workflow/attached-operations";

/** Real implemented Plan and worktree; only the carrier's pre-validation record is seeded. */
export async function attachedValidationFixture(options: HostFixtureOptions = {}) {
    const fixture = await hostFixture(options);
    const activated = await activate({
        projectRoot: fixture.root,
        operationId: "activate-validation",
        evidence: EVIDENCE,
        payload: { requestText: "Implement the value", hostRequestId: "host-validation" },
    });
    assert(activated.ok);
    const location = locateAttachedWorkflows(fixture.root);
    const loaded = await loadAttachedWorkflowRecord(location, activated.workflow.workflowId);
    assert(loaded.status === "found");
    const seeded = {
        ...loaded.record,
        revision: loaded.record.revision + 1,
        state: "implemented" as const,
        pendingAction: null,
        plan: { planId: "plan-host", planName: "p" },
        execution: {
            ...fixture.execution,
            actionId: crypto.randomUUID(),
            planRevision: fixture.issuedPlan.revision,
            planBodyRevision: await getPlanRevisionForText(fixture.issuedPlan.body),
        },
    };
    assert((await writeAttachedWorkflowRecord(location, seeded, loaded.record.revision)).status === "written");
    return {
        ...fixture,
        workflowId: seeded.workflowId,
        async status(): Promise<AttachedWorkflowView> {
            const result = await runAttachedOperation(
                "status",
                fixture.root,
                JSON.stringify({ workflowId: seeded.workflowId }),
            );
            assert(result.ok);
            return result.workflow;
        },
        async call(
            operation: AttachedLifecycleOperationName,
            workflow: AttachedWorkflowView,
            payload: AttachedJsonObject = {},
            operationId: string = crypto.randomUUID(),
        ): Promise<AttachedOperationResult> {
            return await runAttachedOperation(
                operation,
                fixture.root,
                JSON.stringify({
                    workflowId: seeded.workflowId,
                    expectedRevision: workflow.revision,
                    operationId,
                    evidence: EVIDENCE,
                    payload,
                }),
            );
        },
    };
}
