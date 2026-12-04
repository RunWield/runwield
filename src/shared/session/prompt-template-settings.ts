import { executionRoles } from "@runwield/workflow/decisions";
import { agentRegistry } from "@runwield/agents";
import { readPersistedActiveAgentName, readPersistedManualModelState } from "@runwield/session-runtime/transcript";
import {
    assertThinkingLevelBackendSupportedForInvocation,
    assertThinkingLevelSupportedForInvocation,
    resolveExecutionThinkingLevel,
    resolveModel,
} from "./session.ts";
import { getNativeModelRegistry } from "@runwield/pi-ai/models";
import { formatProviderModelReference } from "@runwield/pi-ai";
import type { HostedSession, ThinkingLevel } from "@runwield/session-runtime/host";
import type { PromptTemplateInvocation } from "@runwield/session-runtime/native-commands";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** Template omissions inherit the conversation; an untouched new session starts with Operator. */
export async function resolvePromptTemplateSettings(
    session: HostedSession,
    invocation: PromptTemplateInvocation,
    manager = session.getRootSessionManager(),
    cwd = session.getActiveExecutionCwd(),
) {
    const pending = session.getPendingManagedTurnIntent();
    const managed = session.getManagedMetadata();
    const entries = (manager?.getBranch?.() || []) as SessionEntry[];
    const hasConversation = entries.some((entry) => entry.type === "message" && entry.message.role === "user");
    const currentAgent =
        executionRoles.activeRuntimeAgent(session.getActiveExecutionWorkflow()) ||
        pending.agentName ||
        session.getRootAgentName() ||
        readPersistedActiveAgentName(manager || undefined) ||
        session.getActiveAgentInfo()?.agentName ||
        managed?.activeAgent ||
        "";
    const sessionAgent =
        currentAgent !== primaryAgentIds.ROUTER || hasConversation || pending.agentName ? currentAgent : "";
    const agentName = invocation.agentName || sessionAgent || primaryAgentIds.OPERATOR;
    const keepsAgent = agentName === currentAgent;
    const activeModel = session.getActiveModelState();
    const manualModel = session.isUserModelOverride() ? activeModel : null;
    const persistedModel = keepsAgent ? readPersistedManualModelState(manager || undefined, agentName) : null;
    const inheritedModel =
        keepsAgent || (!hasConversation && !invocation.agentName)
            ? manualModel || persistedModel || (keepsAgent && sessionAgent && activeModel.model ? activeModel : null)
            : null;
    const modelOverride =
        invocation.model || (inheritedModel?.model ? formatProviderModelReference(inheritedModel) : undefined);
    const agentDef = await agentRegistry.get(agentName, cwd);
    const model = await resolveModel(modelOverride, agentDef, agentName, getNativeModelRegistry(), session, cwd, {
        ignoreManualModelOverride: true,
    });
    const thinkingOverride =
        invocation.thinkingLevel ||
        (keepsAgent || !invocation.agentName ? pending.thinkingLevel : undefined) ||
        (keepsAgent && (hasConversation || sessionAgent)
            ? managed?.thinkingLevel || session.getThinkingLevel()
            : undefined);
    const thinkingLevel = resolveExecutionThinkingLevel({
        agentName,
        cwd,
        agentDef,
        thinkingLevelOverride: thinkingOverride,
    }).resolvedThinkingLevel as ThinkingLevel | undefined;
    assertThinkingLevelSupportedForInvocation(model, thinkingLevel || "off", Boolean(invocation.thinkingLevel));
    assertThinkingLevelBackendSupportedForInvocation(model, thinkingLevel);
    return {
        agentName,
        model: `${model.provider}/${model.id}`,
        thinkingLevel: thinkingLevel || ("off" as ThinkingLevel),
        manualModel: Boolean(invocation.model || (inheritedModel && (manualModel || persistedModel))),
    };
}

/** Planning has an owner before a Plan or execution record exists. */
export function promptTemplateWorkflowConflict(session: HostedSession, agentName: string): string | null {
    const workflow = session.getActiveExecutionWorkflow();
    const manager = session.getRootSessionManager() as SessionManager | null;
    const currentAgent =
        executionRoles.activeRuntimeAgent(workflow) ||
        session.getRootAgentName() ||
        readPersistedActiveAgentName(manager || undefined) ||
        session.getManagedMetadata()?.activeAgent ||
        "";
    if (agentName === currentAgent) return null;
    if (workflow) {
        return workflow.planName ? `the workflow for ${workflow.planName}` : "an unfinished execution workflow";
    }
    const hasConversation = manager
        ?.getBranch()
        .some((entry) => entry.type === "message" && entry.message.role === "user");
    if (hasConversation && (currentAgent === primaryAgentIds.PLANNER || currentAgent === primaryAgentIds.ARCHITECT)) {
        return "an unfinished planning workflow";
    }
    return null;
}
