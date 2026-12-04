import { plans } from "@runwield/plans";
import type { HostWorkflow } from "./project-host.ts";
import type { WorkflowLocation } from "./workflow-source.ts";

interface CheckoutWorkflowLocation extends Omit<WorkflowLocation, "planId"> {
    planId?: string;
}

/** Bind operations to one Plan in its launch checkout. Each call uses the current owner's durable evidence. */
export function openWorkflow({ cwd, planName, planId: requestedPlanId }: CheckoutWorkflowLocation): HostWorkflow {
    const planId = plans.identity.parse(requestedPlanId);
    if (requestedPlanId !== undefined && (!planId || planId !== requestedPlanId))
        throw new Error("Invalid workflow Plan ID.");
    const location = { cwd, planName, planId };

    return {
        async reconcilePreparation() {
            const { resolveWorkflowPlanLocation } = await import("../../src/plan-store/index.ts");
            const source = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
            const attrs = source.plan?.attrs;
            if (planId && attrs && attrs.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
            if (!attrs) return { admission: "unavailable" };
            const status = attrs.status;
            if (status === "approved" || status === "ready_for_work") return { status, admission: "ready" };
            if (status !== "in_progress") return { status, admission: "unavailable" };
            const { readCheckoutWorktrees } = await import("@runwield/project-runtime/retained-worktrees");
            const canonical = "packageSelection" in source && source.packageSelection;
            const active = (await readCheckoutWorktrees(cwd)).some(
                (entry) =>
                    entry.planId === attrs.planId &&
                    entry.status === "active" &&
                    (canonical ? entry.id === attrs.worktreeId : entry.path === source.documentRoot),
            );
            if (active) return { status, admission: "resume" };
            const { hasNonGitExecutionConsent } = await import("../../src/shared/non-git-execution-consent.ts");
            const inPlace = attrs.executionMode === "non_git_in_place" && hasNonGitExecutionConsent("featurePlan", cwd);
            return { status, admission: inPlace ? "resume" : "unavailable" };
        },
        async startOrResume(options = {}) {
            // A failed save can tear down the session while the import is pending.
            options.hostedSession?.getManagedOperationCapability()?.assertLive();
            const { createExecutionStartPorts, startActiveExecutionWorkflow } =
                await import("../../src/shared/workflow/execution-start.ts");
            const state = await startActiveExecutionWorkflow({
                ...options,
                cwd,
                planName,
                expectedPlanId: planId,
                ports: createExecutionStartPorts(),
            });
            const { bindAttempt } = await import("./attempt.ts");
            return bindAttempt(location, state, options.hostedSession);
        },
        async resumeAttempt(options = {}) {
            const { resumeAttempt } = await import("./attempt.ts");
            return await resumeAttempt(location, options);
        },
        async resumeSavedAttempt(options) {
            const { resumeSavedAttempt } = await import("./attempt.ts");
            return await resumeSavedAttempt(location, options);
        },
        async readProgress(options) {
            const { readWorkflowProgress } = await import("./progress.ts");
            return await readWorkflowProgress(location, options);
        },
    };
}
