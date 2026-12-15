import { createAgentRegistry } from "@runwield/agents";
import { projectGit } from "@runwield/projects";
import {
    assertHostValidationLive,
    type ValidationHostResume,
    type ValidationPhaseInput,
    type ValidationSessionPort,
} from "./host-contract.ts";
import type { ValidationProgressRecord, ValidationWorkflowState } from "./state.ts";

interface HostTurnCompositionOptions {
    projectRoot: string;
    resume?: ValidationHostResume;
    signal?: AbortSignal;
}

type HostTurnValidationPorts = Pick<
    ValidationPhaseInput,
    "session" | "git" | "localCI" | "supportsSemanticRepairHandoff" | "hostTurn"
>;

// Host turns cache presentation metadata independently of Session lookups.
const hostTurnAgentRegistry = createAgentRegistry();

/** Compose the engine without starting or loading a Session. */
function createHostTurnPort(cwd: string, signal?: AbortSignal): ValidationSessionPort {
    let workflow: ValidationWorkflowState | null = null;
    let progress: ValidationProgressRecord | undefined;
    const unexpected = () => {
        throw new Error("The engine reached an unsupported host-turn wait.");
    };
    return {
        cwd,
        assertLive() {
            assertHostValidationLive(signal);
        },
        getActiveWorkflow: () => workflow,
        setActiveWorkflow: (value) => {
            workflow = value;
        },
        releaseActiveAgent() {},
        rememberPosition() {},
        clearPosition() {},
        getCurrentProgress: () => progress,
        setCurrentProgress: (value) => {
            progress = value;
        },
        emitStatus() {},
        emitAssistantMessage() {},
        requestInteraction: unexpected,
        registerActiveInteraction() {},
        unregisterActiveInteraction() {},
        runIndependentRepairTurn: unexpected,
        continueLastRepairTurn: unexpected,
        runIsolatedAgentSession: unexpected,
        getAgentDisplayName: (agentName, projectRoot) => hostTurnAgentRegistry.displayName(agentName, projectRoot),
        async handoffVerifiedPublication() {},
        runPostVerificationHandoffs: unexpected,
    };
}

/** Bind the engine's dependencies for one claimed, Session-free host turn. */
export function createHostTurnValidationPorts(args: HostTurnCompositionOptions): HostTurnValidationPorts {
    return {
        session: createHostTurnPort(args.projectRoot, args.signal),
        git: projectGit,
        localCI: {
            run() {
                throw new Error("Host-turn CI is owned by the engine.");
            },
        },
        supportsSemanticRepairHandoff: true,
        hostTurn: { resume: args.resume, signal: args.signal },
    };
}
