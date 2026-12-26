import { SessionContinuationService } from "@runwield/owner-coordination/session-continuation";
import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import { getCommandDefinition, getSlashCommandDefinitions } from "../../cli/cmd/registry.ts";

export type {
    CreateSessionResult,
    LiveCodeReviewOptions,
    SessionListOptions,
    WorkspaceAttentionNotification,
    WorkspaceInteractionFields,
    WorkspaceInteractionRequest,
    WorkspaceLiveInteraction,
    WorkspaceLiveSelection,
    WorkspaceOperationRecord,
    WorkspacePlanReviewStarted,
    WorkspaceSessionArchiveRequest,
    WorkspaceSteeringRequest,
    WorkspaceThinkingLevel,
} from "@runwield/owner-coordination/session-continuation";
export {
    findActivePlanOperation,
    ImageSubmissionValidationError,
    readSessionName,
} from "@runwield/owner-coordination/session-continuation";

export class WorkspaceSessionContinuationService extends SessionContinuationService {
    constructor({ store }: { store: OwnerCoordinationStore }) {
        super({
            store,
            commands: {
                list: () => getSlashCommandDefinitions("workspace"),
                isReserved: (name) => Boolean(getCommandDefinition(name)),
            },
        });
    }

    async timeline(...args: Parameters<SessionContinuationService["readVerifiedTimeline"]>) {
        const result = await this.readVerifiedTimeline(...args);
        if (!("ok" in result) || !result.ok) return result;
        return {
            ...result,
            events: result.events.map(({ _meta, ...event }) => event),
        };
    }
}

export function createWorkspaceSessionContinuationService(options: { store: OwnerCoordinationStore }) {
    return new WorkspaceSessionContinuationService(options);
}
