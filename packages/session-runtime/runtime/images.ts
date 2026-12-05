import { hostedCommandDirectory } from "./cataloged-directory.ts";
import { agentTurnControl, type AgentTurnTarget } from "../agent-turn-control.ts";
import { isRemovedAgyProvider, removedAgyModelError } from "@runwield/pi-ai/models";
import { agentRegistry } from "@runwield/agents";
import { readPersistedManualModelState, resolveResumeAgentName } from "../session-agent-selection.ts";
import { selectInvocationModel } from "../../../src/shared/session/invocation-model-selection.ts";
import { resolvePromptTemplateSettings } from "../../../src/shared/session/prompt-template-settings.ts";
import { resolveNamedInvocation } from "../native-commands.ts";
import { isPathInside, openPersistedRootSession, sessionDirForRoot } from "@runwield/session-runtime/persistence/host";

import { sessionImageAttachments } from "../image-attachments.ts";
import { getNativeModelRegistry } from "@runwield/pi-ai/models";

import { getRuntimeRootAgentSession, isRuntimeRootSessionManager, resolvePersistedResumeModel } from "./support.ts";
import type { ManagedOperationFailure, PromptSessionOptions } from "./types.ts";

import type { RuntimeServices } from "./base.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";

type ResolvedModel = Awaited<ReturnType<typeof selectInvocationModel>>["model"];
interface RuntimeImageModel extends Partial<Pick<ResolvedModel, "provider" | "id" | "input" | "executionBackend">> {
    model?: string;
}
type PersistedSessionImage = Awaited<ReturnType<typeof sessionImageAttachments.persist>> & {
    ok?: true;
    error?: undefined;
};
interface RuntimeImageAgentSession {
    modelRegistry?: ReturnType<typeof getNativeModelRegistry>;
    model?: RuntimeImageModel;
}

interface SteeringModelContext extends RuntimeImageAgentSession {
    runWieldProjectRoot?: string;
    runWieldModelRegistry?: ReturnType<typeof getNativeModelRegistry>;
}

/** Rebuild recalled steering using the original queue source's model and project settings. */
export async function restoreSteering<T extends AgentTurnTarget & SteeringModelContext>(
    target: T,
    text: string,
    images?: import("../events.ts").ImageAttachment[],
): Promise<T | null> {
    if (!target.isStreaming || typeof target.steer !== "function") return null;
    const activeModel = target.model || { input: ["text", "image"] };
    const fallback =
        images?.length && target.model && !sessionImageAttachments.modelSupportsImages(target.model)
            ? await sessionImageAttachments.resolveVisionFallback(
                  target.runWieldModelRegistry || target.modelRegistry || getNativeModelRegistry(),
                  target.runWieldProjectRoot,
              )
            : undefined;
    const prepared = sessionImageAttachments.prepareForTurn({
        text,
        images,
        activeModel,
        fallbackModelRef: fallback?.modelRef,
    });
    if (!prepared.ok) throw new Error(prepared.message);
    return await agentTurnControl.steer(target, prepared);
}

type RuntimeManagedOperationsDependency = Pick<RuntimeManagedOperations, "runManagedOperation">;

export class RuntimeImages {
    private managedOperations!: RuntimeManagedOperationsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(managedOperations: RuntimeManagedOperationsDependency) {
        this.managedOperations = managedOperations;
    }
    async persistSessionImage(
        sessionId: string,
        image: import("../events.ts").ImageAttachment,
    ): Promise<PersistedSessionImage | ManagedOperationFailure> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.persistSessionImage: session not found");
        const managed = session.getManagedMetadata?.();
        if (managed && !session.getRootSessionManager?.()) {
            if (!this.services.sessionStore && !this.services.remotePersistence) {
                throw new Error("Cannot persist image attachment: no active session is available.");
            }
            return await this.managedOperations.runManagedOperation(
                sessionId,
                {
                    name: "submit_user_turn",
                    options: { expectedGeneration: managed.generation ?? undefined },
                    activateAgent: false,
                },
                async () => await this.persistSessionImage(sessionId, image),
            );
        }
        return await this.persistActiveSessionImage(session, image);
    }

    async persistActiveSessionImage(
        session: import("../host.ts").HostedSession,
        image: import("../events.ts").ImageAttachment,
    ) {
        const sessionManager = session.getRootSessionManager();
        if (!isRuntimeRootSessionManager(sessionManager)) {
            throw new Error("Cannot persist image attachment: no active session is available.");
        }
        return await sessionImageAttachments.persist(image, sessionManager, session.cwd);
    }

    async preflightSessionImages(sessionId: string, images: import("../events.ts").ImageAttachment[]) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, message: "Runtime session not found." };
        return await this.preflightImagesForAgentSession(session, images, getRuntimeRootAgentSession(session));
    }

    async prepareSteeringInputForAgentSession(
        session: import("../host.ts").HostedSession,
        text: string,
        images: import("../events.ts").ImageAttachment[],
        agentSession: RuntimeImageAgentSession,
    ) {
        const modelState = session.getActiveModelState();
        const managed = session.getManagedMetadata?.();
        const modelProvider = modelState.provider || managed?.provider || "";
        const modelId = modelState.model || managed?.model || "";
        const modelRegistry = agentSession.modelRegistry || getNativeModelRegistry();
        const activeModel =
            agentSession.model || (modelProvider && modelId ? modelRegistry.find(modelProvider, modelId) : undefined);
        if (isRemovedAgyProvider(activeModel?.provider || modelProvider)) {
            return {
                ok: false as const,
                message: removedAgyModelError(
                    `${activeModel?.provider || modelProvider}/${activeModel?.id || modelId}`,
                    "Choose a supported model with /model.",
                ).message,
            };
        }
        let fallbackModelRef: string | undefined;
        if (images.length > 0 && !sessionImageAttachments.modelSupportsImages(activeModel)) {
            try {
                fallbackModelRef = (await sessionImageAttachments.resolveVisionFallback(modelRegistry, session.cwd))
                    ?.modelRef;
            } catch (error) {
                return { ok: false as const, message: error instanceof Error ? error.message : String(error) };
            }
        }
        return sessionImageAttachments.prepareForTurn({ text, images, activeModel, fallbackModelRef });
    }

    async preflightImagesForAgentSession(
        session: import("../host.ts").HostedSession,
        images: import("../events.ts").ImageAttachment[],
        agentSession: RuntimeImageAgentSession | null,
    ) {
        const modelState = session.getActiveModelState();
        const managed = session.getManagedMetadata?.();
        const modelProvider = modelState.provider || managed?.provider || "";
        const modelId = modelState.model || managed?.model || "";
        const modelRegistry = agentSession?.modelRegistry || getNativeModelRegistry();
        const activeModel =
            agentSession?.model || (modelProvider && modelId ? modelRegistry.find(modelProvider, modelId) : undefined);
        const imageModel =
            activeModel || (modelProvider && modelId ? { provider: modelProvider, id: modelId } : undefined);
        return await this.preflightImagesForModel(session, images, imageModel, modelRegistry);
    }

    modelReference(activeModel: RuntimeImageModel | null | undefined) {
        const model = activeModel || {};
        if (model.provider && model.id) return `${model.provider}/${model.id}`;
        if (model.provider && model.model) return `${model.provider}/${model.model}`;
        return undefined;
    }

    async preflightImagesForModel(
        session: import("../host.ts").HostedSession,
        images: import("../events.ts").ImageAttachment[],
        activeModel: RuntimeImageModel | null | undefined,
        modelRegistry: ReturnType<typeof getNativeModelRegistry>,
    ) {
        if (!images || images.length === 0) return { ok: true, mode: "none" };
        const modelProvider = (activeModel || {}).provider;
        const executionBackend = (activeModel || {}).executionBackend;
        if (isRemovedAgyProvider(modelProvider) || isRemovedAgyProvider(executionBackend)) {
            return {
                ok: false,
                message: removedAgyModelError(
                    this.modelReference(activeModel) || "agy-cli",
                    "Choose a supported model with /model.",
                ).message,
            };
        }
        let fallbackModelRef;
        if (!sessionImageAttachments.modelSupportsImages(activeModel)) {
            try {
                fallbackModelRef = (await sessionImageAttachments.resolveVisionFallback(modelRegistry, session.cwd))
                    ?.modelRef;
            } catch (error) {
                return { ok: false, message: error instanceof Error ? error.message : String(error) };
            }
        }
        return sessionImageAttachments.preflight(images, { activeModel, fallbackModelRef });
    }

    async preflightUserTurnImages(sessionId: string, options: PromptSessionOptions) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, message: "Runtime session not found." };
        const images = options.initialImages || [];
        if (images.length === 0) return { ok: true, mode: "none" };
        const cwd = await hostedCommandDirectory(this.services, session);
        const namedInvocation = await resolveNamedInvocation({
            cwd,
            text: options.initialRequest,
            images,
        });
        const activeAgentInfo = session.getActiveAgentInfo?.() || null;
        const agentName =
            namedInvocation.kind === "prompt_template"
                ? namedInvocation.agentName ||
                  options.agentName ||
                  activeAgentInfo?.agentName ||
                  agentRegistry.ids.primary.OPERATOR
                : options.agentName ||
                  activeAgentInfo?.agentName ||
                  session.getRootAgentName?.() ||
                  agentRegistry.ids.primary.ROUTER;
        const modelOverride =
            namedInvocation.kind === "prompt_template"
                ? options.preparedModelOverride || namedInvocation.model
                : options.preparedModelOverride || options.modelOverride;
        const ignoreManualModelOverride = namedInvocation.kind === "prompt_template";
        const agentDef = await agentRegistry.get(agentName, cwd);
        const modelRegistry = getNativeModelRegistry();
        const currentSessionManager = session.getRootSessionManager?.();
        let sessionManager: import("./support.ts").RuntimeRootSessionManager | null = isRuntimeRootSessionManager(
            currentSessionManager,
        )
            ? currentSessionManager
            : null;
        let openedSessionManager: import("@earendil-works/pi-coding-agent").SessionManager | null = null;
        try {
            if (!sessionManager) {
                const managed = session.getManagedMetadata?.();
                if (managed?.transcriptPath && managed?.piSessionId) {
                    const segment = this.services.sessionStore?.getCurrentSessionSegment(managed.runwieldSessionId);
                    const transcriptPath = segment?.transcriptPath || managed.transcriptPath;
                    const transcriptCwd = segment?.transcriptCwd || session.cwd;
                    const projectRoot =
                        segment && this.services.sessionStore
                            ? this.services.sessionStore.requireSessionProjectRoot(managed.projectId)
                            : null;
                    const projectSessionDir =
                        projectRoot && this.services.sessionStore
                            ? sessionDirForRoot(this.services.sessionStore.path, projectRoot)
                            : null;
                    const managedProjectSessionDir =
                        projectSessionDir && isPathInside(transcriptPath, projectSessionDir)
                            ? projectSessionDir
                            : undefined;
                    const opened = await openPersistedRootSession({
                        cwd: transcriptCwd,
                        sessionId: segment?.piSessionId || managed.piSessionId,
                        sessionPath: transcriptPath,
                        sessionDir: managedProjectSessionDir,
                        managedProjectRoot: managedProjectSessionDir ? projectRoot || undefined : undefined,
                        managedSegmentCwd: managedProjectSessionDir ? transcriptCwd : undefined,
                    });
                    sessionManager = opened.sessionManager;
                    openedSessionManager = opened.sessionManager;
                }
            }
            const templateProfile =
                namedInvocation.kind === "prompt_template"
                    ? await resolvePromptTemplateSettings(
                          session,
                          {
                              ...namedInvocation,
                              model: options.preparedModelOverride || namedInvocation.model,
                          },
                          sessionManager,
                          cwd,
                      )
                    : null;
            let effectiveModelOverride = templateProfile?.model || modelOverride;
            if (!ignoreManualModelOverride && !effectiveModelOverride && sessionManager) {
                const resumeAgent = await resolveResumeAgentName(sessionManager);
                const persistedManualModel = readPersistedManualModelState(sessionManager, agentName || resumeAgent);
                const persistedModel =
                    agentName === resumeAgent ? resolvePersistedResumeModel(sessionManager) : undefined;
                effectiveModelOverride = persistedManualModel
                    ? persistedManualModel.provider
                        ? `${persistedManualModel.provider}/${persistedManualModel.model}`
                        : persistedManualModel.model
                    : persistedModel;
            }
            const { model: activeModel } = await selectInvocationModel(
                {
                    projectRoot: cwd,
                    agent: agentDef,
                    agentName: templateProfile?.agentName || agentName,
                    modelOverride: effectiveModelOverride,
                    registry: modelRegistry,
                },
                session,
                ignoreManualModelOverride,
            );
            const result = await this.preflightImagesForModel(session, images, activeModel, modelRegistry);
            return result.ok ? { ...result, preparedModelOverride: this.modelReference(activeModel) } : result;
        } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
        } finally {
            if (isRuntimeRootSessionManager(openedSessionManager)) openedSessionManager.dispose?.();
        }
    }

    async persistPendingPromptImages(
        hostedSession: import("../host.ts").HostedSession,
        images: import("../events.ts").ImageAttachment[],
    ) {
        if (images.length === 0) return images;
        const sessionManager = hostedSession.getRootSessionManager();
        if (!isRuntimeRootSessionManager(sessionManager)) {
            throw new Error("Cannot persist image attachment: no active session is available.");
        }
        const persisted = [];
        for (const image of images) {
            if (image.path || image.ref) {
                persisted.push(image);
                continue;
            }
            persisted.push(await sessionImageAttachments.persist(image, sessionManager, hostedSession.cwd));
        }
        return persisted;
    }
}
