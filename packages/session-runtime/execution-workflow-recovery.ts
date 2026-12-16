import { executionRoles } from "@runwield/workflow/decisions";
import { projects, projectGit } from "@runwield/projects";
import type { HostedSession } from "./hosted-session.ts";
import { openPlanStore } from "@runwield/plan-store";
import { planTriage } from "@runwield/workflow/state";
import { readExecutionWorkflowSnapshot, type ExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
import { readPersistedActiveAgentName } from "./session-agent-selection.ts";
import { formatPairCheckpointContext, restorePairExecutionState } from "./pair-checkpoints.ts";
import { agentRegistry } from "@runwield/agents";

interface RestoreExecutionWorkflowOptions {
    persist?: boolean;
}

/** A Session without a current execution snapshot can still open for conversation. */
export async function restoreExecutionWorkflow(session: HostedSession, _options?: RestoreExecutionWorkflowOptions) {
    const previous = session.getActiveExecutionWorkflow();
    const snapshot = readExecutionWorkflowSnapshot(session.getRootSessionManager());
    const workflow = snapshot ? await normalizeExecutionWorkflowSnapshot(snapshot, session.cwd) : null;
    if (session.getActiveExecutionWorkflow() === previous) session.restoreActiveExecutionWorkflow(workflow, null);
}

export async function normalizeExecutionWorkflowSnapshot({ workflow }: ExecutionWorkflowSnapshot, cwd: string) {
    if (!workflow) return null;
    const id = workflow.triageMeta?.planId;
    if (!id) return workflow.triageMeta?.classification === "QUICK_FIX" ? { ...workflow, executionCwd: cwd } : null;
    const project = projects.inspect(cwd);
    if (!project || (workflow.project && project.id !== workflow.project.id)) return null;
    const { plans } = openPlanStore(project);
    if (!(await plans.list()).some((entry) => entry.id === id)) return null;
    const plan = await plans.get(id);
    if (
        !workflow.executionId ||
        workflow.executionId !== plan.state.executionId ||
        !["in_progress", "implemented", "reviewed"].includes(plan.state.status)
    )
        return null;
    const tree = await projectGit.worktree(project, id).catch(() => undefined);
    if (plan.state.execution?.mode === "worktree" && (!tree || tree.branch !== workflow.worktreeBranch)) return null;
    return {
        ...workflow,
        project,
        projectRoot: project.root,
        executionCwd: tree?.path ?? project.root,
        planName: plan.name,
        triageMeta: planTriage(plan, workflow.triageMeta),
    };
}

export function resolvePersistedExecutionRootConfiguration(hostedSession: HostedSession) {
    const checkpoint = restorePairExecutionState(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow?.() || null;
    const persistedAgent = readPersistedActiveAgentName(hostedSession.getRootSessionManager());
    // Semantic repair owns this root until its focused repair turn is complete.
    const agentName =
        persistedAgent === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER
            ? persistedAgent
            : executionRoles.activeRuntimeAgent(workflow) || "";
    if (!workflow || !agentName) return null;
    const existingProjectState = hostedSession.getProjectStateContext?.() || "";
    const checkpointContext = checkpoint ? formatPairCheckpointContext(checkpoint) : "";
    return {
        agentName,
        cwd: workflow.executionCwd || hostedSession.cwd,
        projectStateContext: existingProjectState
            ? `${existingProjectState}\n\n${checkpointContext}`
            : checkpointContext,
        ...(workflow.collaborationStyle === "pair" ? { usePairCheckpointTool: true as const } : {}),
    };
}
