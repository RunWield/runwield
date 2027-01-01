import { ok as assert } from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore, planRevision, type PlanStatus } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { epicRepairSourceKey } from "@runwield/workflow/epic-child-policy";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { activate, runAttachedOperation } from "@runwield/connect";
import { EVIDENCE, projectFixture } from "./attached-test-fixture.ts";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import {
    ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
    type AttachedJsonObject,
    type AttachedLifecycleOperationName,
    type AttachedOperationResult,
    type AttachedWorkflowView,
} from "@runwield/workflow/attached-operations";

interface HostFixtureOptions {
    nonGit?: boolean;
    command?: string | null;
    planOnly?: boolean;
    implementationPending?: boolean;
    deliveryBranch?: string;
    planMarkdown?: string;
    epicRepair?: boolean;
    attrs?: {
        status?: PlanStatus;
        executionReport?: string;
        humanReviewMode?: "always" | "ask" | "none";
        workKind?: "FEATURE" | "REFACTOR";
        parentPlan?: string;
    };
}

async function hostFixture(options: HostFixtureOptions) {
    const parent = await mkdtemp(join(tmpdir(), "attached-validation-"));
    const root = options.nonGit ? join(parent, "project") : await projectFixture.checkout();
    const close = async () => {
        await rm(root, { recursive: true, force: true });
        await rm(parent, { recursive: true, force: true });
    };
    try {
        if (options.nonGit) await mkdir(root);
        await writeFile(join(root, "implementation.ts"), "export const value = 0;\n");
        await writeFile(join(root, "verify.sh"), "#!/bin/sh\nprintf 'ci\\n' >> ci-count\ntest -f marker\n");
        await writeFile(
            join(root, ".gitignore"),
            "marker\nci-count\nchosen-command\nci-entered\nci-release\nci-started\nrelease-ci\n.wld/\n",
        );
        if (!options.nonGit) {
            await git(root, ["add", "."]);
            await git(root, ["commit", "-m", "Add validation fixture"]);
        }
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        if (options.command !== null)
            setExactProjectCustomSetting("verification_command", options.command ?? "sh verify.sh", root);
        setExactProjectCustomSetting("codereview", options.attrs?.humanReviewMode ?? "always", root);
        setExactProjectCustomSetting("workflowMetrics", true, root);
        if (options.nonGit) workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
        const parentPlan =
            options.attrs?.parentPlan &&
            (await plans.write({
                name: options.attrs.parentPlan,
                body: "# Epic\n\nIntegrate the value.",
                type: "epic",
            }));
        if (parentPlan && !options.nonGit)
            await projectGit.prepareWorktree(project, parentPlan.id, "main", undefined, `epic/${parentPlan.name}`);
        const draft = {
            name: "p",
            body: options.planMarkdown ?? "# Approved Plan\n\nImplement the value.",
            settings: {
                workKind: options.attrs?.workKind ?? "REFACTOR",
                executionAgent: "engineer",
                ...(options.deliveryBranch && { deliveryBranch: options.deliveryBranch }),
            },
            parentId: parentPlan ? parentPlan.id : undefined,
        };
        const plan =
            options.epicRepair && parentPlan
                ? await plans.import({
                      ...draft,
                      sourceKey: epicRepairSourceKey(parentPlan.id, "integration-head", "report-hash"),
                  })
                : await plans.write(draft);
        await plans.approve(plan.id, approvalHash(plan.body));
        const workflow = await openCheckoutWorkflow({ cwd: root, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const execution = attempt.state;
        const cwd = execution.executionCwd;
        const id = execution.executionId;
        assert(cwd && id);
        const issuedPlan = await plans.get(plan.id);
        if (!options.planOnly)
            await writeFile(join(cwd, "implementation.ts"), "export const value = 1; // implemented\n");
        if (!options.implementationPending)
            await attempt.acceptCompletion({ executionReport: options.attrs?.executionReport });
        if (options.attrs?.status === "reviewed")
            await plans.advance(execution.writer!, { type: "set_status", status: "reviewed" });
        const bin = join(parent, "bin");
        await mkdir(bin);
        const modelMarker = join(bin, "model-started");
        for (const model of ["claude", "pi"])
            await writeFile(join(bin, model), `#!/bin/sh\nprintf model > '${modelMarker}'\nexit 99\n`, { mode: 0o755 });
        return {
            root,
            cwd,
            id,
            planId: plan.id,
            parent,
            bin,
            modelMarker,
            execution,
            issuedPlan,
            plan: () => plans.get(plan.id),
            checkpointBytes: async () => (await plans.get(plan.id)).validationCheckpoint ?? "",
            turn(resume?: ValidationHostResume) {
                if (!resume) return attempt.advanceHostValidation();
                return resume.kind === "decision"
                    ? attempt.answerInteraction(resume)
                    : attempt.continueHostValidation(resume);
            },
            async ciCount() {
                return (await readFile(join(cwd, "ci-count"), "utf8").catch(() => "")).match(/ci/g)?.length ?? 0;
            },
            metrics: () => readFile(workflowMetrics.projects.journalPath(root), "utf8").catch(() => ""),
            close,
        };
    } catch (error) {
        await close();
        throw error;
    }
}

/** A real implementation attempt, with the Attached record placed at the validation handoff. */
export async function attachedValidationFixture(options: HostFixtureOptions = {}, evidence = EVIDENCE) {
    const fixture = await hostFixture(options);
    const activated = await activate({
        projectRoot: fixture.root,
        operationId: "activate-validation",
        evidence,
        payload: { requestText: "Implement the value", hostRequestId: "host-validation" },
    });
    assert(activated.ok);
    const location = locateAttachedWorkflows(fixture.root);
    const loaded = await loadAttachedWorkflowRecord(location, activated.workflow.workflowId);
    assert(loaded.status === "found");
    const actionId = crypto.randomUUID();
    const seeded = {
        ...loaded.record,
        revision: loaded.record.revision + 1,
        state: options.implementationPending ? ("implementing" as const) : ("implemented" as const),
        pendingAction: options.implementationPending
            ? {
                  actionId,
                  role: "engineer" as const,
                  contractVersion: ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
              }
            : null,
        plan: { planId: fixture.planId, planName: "p" },
        execution: {
            ...fixture.execution,
            actionId,
            planRevision: planRevision(fixture.issuedPlan),
            planBodyRevision: approvalHash(fixture.issuedPlan.body),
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
                    evidence,
                    payload,
                }),
            );
        },
    };
}
