import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlanController } from "../../../src/shared/testing/plan-state-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { create, read } from "../../../src/shared/testing/plan-package-fixture.ts";
import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";

import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import {
    continueWorkflowValidation,
    createEngineValidationArgs,
    type ValidationLoopArgs,
} from "@runwield/session-runtime/host/validation";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import type { ProjectIdentity } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";

async function withImplementedPlan(run: (args: ValidationLoopArgs, identity: ProjectIdentity) => Promise<void>) {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "package-session-validation-")));
    const session = new HostedSession({ id: "in-place-validation", cwd: root });
    try {
        const admitted = await projects.checkout.admit(root);
        ok(admitted.kind === "existing");
        const identity = admitted.identity;
        workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
        setExactProjectCustomSetting("verification_command", "test -f result.txt", root);
        setExactProjectCustomSetting("codereview", "none", root);
        const plan = await create(identity);
        const workflow = await withPackageWorkflow(
            root,
            { identity, planId: plan.metadata.planId, expectedRevision: 1 },
            async () => {
                await recordPlanEvent({ cwd: root, planName: "one", event: "review_approved", currentStatus: "draft" });
                await recordPlanEvent({
                    cwd: root,
                    planName: "one",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                return await startActiveExecutionWorkflow({
                    cwd: root,
                    planName: "one",
                    currentStatus: "ready_for_work",
                    triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                });
            },
        );
        ok(workflow.packageAttemptId);
        equal(workflow.worktreeId, undefined);
        await fs.writeFile(join(root, "result.txt"), "implemented\n");
        await (
            await (
                await openCheckoutWorkflow({ cwd: root, planName: "one" })
            ).resumeAttempt({
                attemptId: workflow.packageAttemptId || workflow.worktreeId,
            })
        ).acceptCompletion({});
        const implemented = await checkoutPlanDocuments.open(root).load("one");
        ok(implemented);
        await run(
            {
                hostedSession: session,
                planName: "one",
                planContent: implemented.markdown,
                triageMeta: implemented.attrs,
                executionContext: workflow,
                git: createGitPort(),
                localCI: sessionMechanicalValidation,
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            },
            identity,
        );
    } finally {
        session.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
}

test("session validation resumes the exact non-Git package attempt outside its original scope", async () => {
    await withImplementedPlan(async (args, identity) => {
        const { hostedSession: session, executionContext: workflow } = args;
        ok(workflow);
        session.setActiveExecutionWorkflow({ ...workflow, packageAttemptId: "another-attempt" });
        const before = (await read(identity)).metadata.revision;
        await rejects(continueWorkflowValidation(args), /Recorded Plan execution attempt binding changed/);
        equal((await read(identity)).metadata.revision, before);
        session.setActiveExecutionWorkflow(workflow);
        const result = await continueWorkflowValidation(args);
        equal(result.kind, "verified", JSON.stringify(result));
        const delivered = await read(identity);
        equal(delivered.metadata.workflow?.delivery?.source.attemptId, workflow.packageAttemptId);
        equal(delivered.metadata.workflow?.publicationPolicy?.autoGenerateRecords, false);
        equal(delivered.metadata.definition.status, "verified");
    });
});

test("Core validation binds after claiming ownership and rebinds after a stale Plan write", async () => {
    await withImplementedPlan(async (args, identity) => {
        const beforeClaim = (await read(identity)).metadata;
        equal(args.triageMeta.status, "implemented");
        const { hostedSession } = args;
        const ciBindings: number[] = [];
        let bindings = 0;
        let contenderCode: string | undefined;
        let bindingsAfterContender: number | undefined;
        const attempt: Parameters<typeof runValidationAttempt>[0] = {
            projectRoot: hostedSession.cwd,
            planName: args.planName,
            runtime: {
                kind: "core",
                session: { assertLive: () => hostedSession.getManagedOperationCapability?.()?.assertLive() },
                bindPorts: () => {
                    const binding = ++bindings;
                    const ports = createEngineValidationArgs({
                        ...args,
                        localCI: {
                            async run(input) {
                                ciBindings.push(binding);
                                if (binding === 1) {
                                    const contender = await runValidationAttempt(attempt);
                                    contenderCode = contender.recovery?.code;
                                    bindingsAfterContender = bindings;
                                    // The running claim advanced the Plan revision before this checked write.
                                    await seedPlanController(
                                        hostedSession.cwd,
                                        { planId: beforeClaim.planId, planName: args.planName },
                                        {},
                                        { expectedRevision: beforeClaim.revision },
                                    );
                                }
                                return await args.localCI.run(input);
                            },
                        },
                    });
                    return { ...ports, hostTurn: { signal: AbortSignal.abort() } };
                },
            },
        };
        const result = await runValidationAttempt(attempt);
        equal(result.kind, "verified", JSON.stringify(result));
        equal(contenderCode, "validation_owner_active");
        equal(bindingsAfterContender, 1);
        equal(bindings, 2);
        deepEqual(ciBindings, [1, 2]);
        equal((await read(identity)).metadata.definition.status, "verified");
    });
});
