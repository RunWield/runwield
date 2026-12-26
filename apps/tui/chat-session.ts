import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { SessionRuntime as RuntimeContract } from "@runwield/session-runtime";
import { projects, type ProjectId } from "@runwield/projects";
import { admitProjectWithIdentityChoice } from "./project-identity-entry.ts";
import { resolveSessionContinuation, SESSION_CHECKOUT_UNAVAILABLE } from "@runwield/session-runtime/services";
import {
    confirmMissingManagedProjectDirectory,
    confirmProjectDirectory,
    DirectoryStartupCanceled,
} from "./directory-warning.ts";
/**
 * @module apps/tui/chat-session
 * High-level interactive loop for the TUI.
 */

import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { DocumentLinkHost } from "@runwield/browser-review/document-link-host";
import { initTUI } from "./tui.ts";
import { setTerminalTitleForName } from "./terminal-title.ts";
import { SYSTEM_BROWSER_PORT } from "@runwield/resources/browser";
import { attachTuiRuntimeAdapter } from "./runtime-adapter.ts";
import { notifyRunWieldEventQuietly } from "./system-notifications.ts";
import { requireRuntimeBinary } from "@runwield/resources/runtime-binaries";
import { restoreVerifiedTutorialRecap } from "./tutorial-guidance.ts";
import {
    COMMAND_NAMES,
    commandRegistry,
    getCommandInvocationNames,
    getSlashCommandDefinitions,
} from "../cli/cmd/registry.ts";
import { agentRegistry } from "@runwield/agents";
import { getCwd } from "@runwield/resources/home";
import {
    EMPTY_PROJECT_DIRECTORY_HEADER,
    EMPTY_PROJECT_DIRECTORY_PROMPT_NOTE,
    EMPTY_PROJECT_DIRECTORY_WELCOME_BODY,
    isEmptyProjectDirectory,
} from "./empty-project.ts";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import {
    setCustomSetting,
    getCustomSetting,
    initSettings,
    ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY,
} from "@runwield/pi-ai/settings";
import { modelPreferences, type ModelThinkingLevel } from "@runwield/pi-ai/model-presets";
import { InitStateReadError, isInitOffered, recordInitOffered } from "../cli/cmd/init/init-state.ts";
import { isProjectInitComplete } from "../cli/cmd/init/init-completion.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { setActiveSessionModel } from "@runwield/session-runtime/model-selection";
import { remotePersonalResourcesActive } from "../cli/cmd/remote/personal-resources.ts";
import { startMetricsExportScheduler } from "../cli/metrics-export/metrics-export-scheduler.ts";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { importNotice } from "../cli/cmd/import/notice.ts";
import { renderBootBanner } from "./boot-banner.ts";
import { getSelectedDefaultModelAvailability } from "@runwield/pi-ai/model-readiness";
import { maybeShowModelWelcome, type ModelWelcomeResult } from "./model-welcome.ts";
import { createChatFooterController } from "./chat-footer.ts";
import { createChatView } from "./chat-view.ts";
import { type ChatInputController, createChatInputController } from "./chat-input-controller.ts";
import {
    createInitialTutorialContext,
    ONBOARDING_DISCOVERY_EXPLANATION,
    ONBOARDING_TUTORIAL_REQUEST,
    ONBOARDING_WARNING,
} from "./onboarding-content.ts";
import type { BrowserPort } from "@runwield/resources/browser";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import type { UiAPI } from "./api.ts";
import type { InteractiveSessionOptions } from "./interactive-session-port.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

const CHAT_PROMPT_AGENT_NAME = primaryAgentIds.OPERATOR;
export type SessionRuntime = ReturnType<typeof createSessionRuntime>;

export interface InteractiveLifecycleHandle {
    isProcessingSubmission(): boolean;
    dispose(): Promise<void>;
}
export interface TerminalPairPort {
    flush?(): Promise<void> | void;
    getScreenText?(): string;
}
export interface StartInteractiveSessionOptions {
    remoteSessionControl?: import("@runwield/session-runtime/remote").RemoteSessionControl;
    sessionStartMode?: "new" | "continue";
    resumeSessionId?: string;
    initialAgentName?: string;
    initialAgentModel?: string;
    onSessionReady?: (sessionId: string, sessionRuntime: SessionRuntime) => void;
    onSessionReplaced?: (sessionId: string, sessionRuntime: SessionRuntime) => void;
    browser: BrowserPort;
    terminal?: TerminalPairPort;
    skipModelWelcome?: boolean;
    startupIntent?: InteractiveSessionOptions["startupIntent"];
    startupNotice?: string;
    configureUiAPI?: (uiAPI: UiAPI) => void;
    onLifecycleReady?: (handle: InteractiveLifecycleHandle) => void;
}
export interface ScopedSubmitHandoffLoopArgs {
    runtime: SessionRuntime;
    sessionId: string;
    uiAPI: UiAPI;
    initialRequest: string;
    initialImages: ImageAttachment[];
}

export function shouldReplaySessionHistory(sessionStartMode: "new" | "continue" | undefined): boolean {
    return sessionStartMode === "continue";
}

export async function persistThinkingLevel(level: ModelThinkingLevel, projectRoot?: string): Promise<void> {
    try {
        await modelPreferences.setDefaultThinkingLevel(level, projectRoot);
    } catch (e) {
        console.error(`Failed to persist thinking level: ${e}`);
    }
}

export function getActiveModel(runtime: Pick<RuntimeContract, "getSessionSnapshot">, sessionId: string): string {
    return runtime.getSessionSnapshot(sessionId)?.activeModel.model || "";
}

export function recordUserInputHistory(editor: { addToHistory?: (text: string) => void }, text: string): void {
    const historyText = text.trim();
    if (historyText) editor.addToHistory?.(historyText);
}

export async function runScopedSubmitHandoffLoop(args: ScopedSubmitHandoffLoopArgs): Promise<void> {
    const adapter = attachTuiRuntimeAdapter({
        runtime: args.runtime,
        sessionId: args.sessionId,
        uiAPI: args.uiAPI,
        browser: SYSTEM_BROWSER_PORT,
        notifyRunWieldEvent: notifyRunWieldEventQuietly,
    });
    try {
        await args.runtime.promptUserTurn(args.sessionId, {
            initialRequest: args.initialRequest,
            initialImages: args.initialImages,
        });
    } finally {
        adapter.dispose();
    }
}

function getRuntimeSnapshot(runtime: SessionRuntime, sessionId: string) {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (!snapshot) throw new Error("Active runtime session is missing.");
    return snapshot;
}

export async function startInteractiveSession(
    initialUserRequest: string | null,
    options: StartInteractiveSessionOptions,
): Promise<UiAPI> {
    if (!(await confirmProjectDirectory(getCwd(), false, options.startupNotice))) {
        throw new DirectoryStartupCanceled("Project startup canceled");
    }
    const startupCwd = getCwd();
    const primaryRoot = projects.primaryRoot(startupCwd);
    let suppressAutomaticProjectOffers =
        projects.directory.inspect(startupCwd).classified || projects.directory.inspect(primaryRoot).classified;
    const chatBuiltinSlashNames = new Set<string>();
    for (const command of getSlashCommandDefinitions()) chatBuiltinSlashNames.add(command.name);
    const sessionStartMode = options.sessionStartMode || "new";
    const shouldDeferManagedActivation = sessionStartMode === "new";
    if (!(await confirmProjectDirectory(primaryRoot, false, options.startupNotice))) {
        throw new DirectoryStartupCanceled("Project startup canceled");
    }
    const explicitInitStartup = options.startupIntent === "init";
    const opensLocalProject = !options.remoteSessionControl && !suppressAutomaticProjectOffers && !explicitInitStartup;
    const startupProject = opensLocalProject ? await admitProjectWithIdentityChoice(startupCwd) : undefined;
    if (startupProject === false) {
        throw new DirectoryStartupCanceled("Project startup canceled");
    }
    const continuation =
        !options.remoteSessionControl && sessionStartMode === "continue"
            ? await resolveSessionContinuation(startupCwd, options.resumeSessionId)
            : null;
    if (continuation?.kind === "checkout_unavailable") throw new Error(SESSION_CHECKOUT_UNAVAILABLE);
    if (continuation) {
        for (const root of [continuation.cwd, projects.primaryRoot(continuation.cwd)]) {
            const confirmed = continuation.managed
                ? await confirmMissingManagedProjectDirectory(root)
                : await confirmProjectDirectory(root);
            if (!confirmed) throw new DirectoryStartupCanceled("Project startup canceled");
            suppressAutomaticProjectOffers ||= (
                continuation.managed ? projects.directory.inspectMissingManaged(root) : projects.directory.inspect(root)
            ).classified;
        }
    }
    const sessionCwd = continuation?.resumeCwd ?? startupCwd;
    const sessionStore =
        options.remoteSessionControl || shouldDeferManagedActivation ? null : openLocalFileSessionStore();
    const sessionRuntime = createSessionRuntime({
        sessionStore,
        remoteSessionControl: options.remoteSessionControl,
        ownerProcessKind: "tui",
    });
    const disposables: Array<() => void | Promise<void>> = [startMetricsExportScheduler()];
    let uiAPIForDispose: UiAPI | null = null;
    let lifecycleDisposed = false;
    const historyReplay = new AbortController();
    let activeInputController: ChatInputController | null = null;
    const lifecycleHandle: InteractiveLifecycleHandle = {
        isProcessingSubmission: () => activeInputController?.isProcessingSubmission() || false,
        dispose: async () => {
            if (lifecycleDisposed) return;
            lifecycleDisposed = true;
            historyReplay.abort();
            const cleanupErrors: Error[] = [];
            const recordCleanupError = (error: Error): void => {
                cleanupErrors.push(error);
            };
            for (const dispose of disposables.toReversed()) {
                try {
                    await dispose();
                } catch (error) {
                    recordCleanupError(error instanceof Error ? error : new Error(String(error)));
                }
            }
            try {
                uiAPIForDispose?.dispose?.();
            } catch (error) {
                recordCleanupError(error instanceof Error ? error : new Error(String(error)));
            }
            try {
                await sessionRuntime.closeAllSessions?.();
            } catch (error) {
                recordCleanupError(error instanceof Error ? error : new Error(String(error)));
            }
            try {
                sessionStore?.close();
            } catch (error) {
                recordCleanupError(error instanceof Error ? error : new Error(String(error)));
            }
            if (cleanupErrors.length > 0) {
                throw new AggregateError(cleanupErrors, "Interactive TUI cleanup failed.");
            }
        },
    };
    options.onLifecycleReady?.(lifecycleHandle);
    try {
        const explicitOnboardingStartup = options.startupIntent === "onboard";
        const resumedSession =
            sessionStartMode === "continue"
                ? await sessionRuntime.resumeSession({
                      cwd: sessionCwd,
                      sessionId: continuation?.sessionId ?? options.resumeSessionId,
                      sessionPath: continuation && !continuation.managed ? continuation.sessionPath : undefined,
                  })
                : null;
        const session =
            resumedSession ??
            (await sessionRuntime.createSession({
                cwd: sessionCwd,
                deferPersistenceUntilFirstMessage: shouldDeferManagedActivation,
            }));
        let sessionId = session.sessionId;
        const sessionStartedAt = "startedAt" in session ? session.startedAt : new Date().toISOString();
        const runtimeSnapshot = () => getRuntimeSnapshot(sessionRuntime, sessionId);
        options.onSessionReady?.(sessionId, sessionRuntime);
        const documentLinks = new DocumentLinkHost(runtimeSnapshot().cwd);
        disposables.push(() => documentLinks.dispose());
        initSettings(runtimeSnapshot().cwd);
        let sessionStartedEmptyProjectDirectory = false;
        try {
            sessionStartedEmptyProjectDirectory =
                !suppressAutomaticProjectOffers && (await isEmptyProjectDirectory(primaryRoot));
        } catch {
            sessionStartedEmptyProjectDirectory = false;
        }
        await sessionRuntime.setProjectStateContext(
            sessionId,
            sessionStartedEmptyProjectDirectory ? EMPTY_PROJECT_DIRECTORY_PROMPT_NOTE : "",
        );
        const initialAgentInternalName = options.initialAgentName || primaryAgentIds.ROUTER;
        const tui = initTUI(options.browser);
        setTerminalTitleForName(runtimeSnapshot().name);
        const suppressStartupHeader = options.sessionStartMode === "continue";
        const view = await createChatView({
            browser: options.browser,
            documentLinks,
            tui,
            sessionRuntime,
            getSessionId: () => sessionId,
            suppressStartupHeader,
            setActiveModel: (model, provider) => setActiveSessionModel(sessionRuntime, sessionId, model, provider),
            configureUiAPI: options.configureUiAPI,
            onWorkflowAction: async (action, snapshot) => {
                if (action.kind === "review_plan") {
                    const result = await sessionRuntime.reopenPlanReview(sessionId);
                    if ("url" in result && result.url) {
                        if (!(await options.browser.open(result.url))) {
                            uiAPIForDispose?.appendSystemMessage(result.url, false, "Plan review");
                        }
                    } else if (result.message) {
                        uiAPIForDispose?.appendSystemMessage(result.message, false, "Plan review");
                    }
                    return;
                }
                if (action.kind === "review_code") {
                    const reviewUrl = snapshot.workflowContext?.liveReviewUrl || "";
                    if (!reviewUrl || !(await options.browser.open(reviewUrl))) {
                        uiAPIForDispose?.appendSystemMessage(
                            reviewUrl || "The Code Review is starting. Try again when it is ready.",
                            false,
                            "Code Review",
                        );
                    }
                    return;
                }
                if (action.kind !== "run" && action.kind !== "resume" && action.kind !== "recover") return;
                const workflow = snapshot.activeExecutionWorkflow;
                const context = snapshot.workflowContext;
                const planName = workflow?.planName || context?.planName || context?.planId || "";
                if (!planName) throw new Error("Plan workflow evidence is unavailable.");
                const triageMeta = {
                    ...(workflow?.triageMeta || {}),
                    ...(context?.planId ? { planId: context.planId } : {}),
                    ...(context?.classification ? { classification: context.classification } : {}),
                    ...(context?.status ? { status: context.status } : {}),
                };
                const status = String(triageMeta.status || "");
                const validationStatus = [
                    PlanStatuses.IMPLEMENTED,
                    "validated_ci",
                    PlanStatuses.REVIEWED,
                    "validated",
                ].includes(status);
                const result =
                    validationStatus || action.kind === "recover"
                        ? await sessionRuntime.runValidation(sessionId, {
                              ...workflow,
                              planName,
                              planContent: "",
                              triageMeta,
                          })
                        : await sessionRuntime.executePlan(sessionId, {
                              ...workflow,
                              planName,
                              triageMeta,
                          });
                if (result?.error) throw new Error(result.error);
            },
        });
        disposables.push(() => view.dispose());
        const footer = createChatFooterController({
            runtime: sessionRuntime,
            getSessionId: () => sessionId,
            requestRender: () => tui.requestRender(),
        });
        disposables.push(() => footer.dispose());
        view.footerContainer.addChild(footer.component);
        const uiAPI = view.uiAPI;
        uiAPIForDispose = uiAPI;
        let tuiRuntimeAdapter = attachTuiRuntimeAdapter({
            runtime: sessionRuntime,
            sessionId,
            uiAPI,
            browser: options.browser,
            notifyRunWieldEvent: notifyRunWieldEventQuietly,
            onSessionReplaced: ({ newSessionId }) => replaceRuntimeSession(newSessionId, { oldRetired: true }),
            pauseTutorialPresentation: sessionStartMode === "continue",
            onSessionComplete: (completedSessionId, workRecordFailed, workRecordPlanName) =>
                activeInputController?.offerSessionCompletion(completedSessionId, workRecordFailed, workRecordPlanName),
        });
        disposables.push(() => tuiRuntimeAdapter.dispose());
        view.requestRender();
        if (!options.skipModelWelcome) {
            await agentRegistry.list(runtimeSnapshot().cwd);
            if (!remotePersonalResourcesActive()) await requireRuntimeBinary("mnemoteca");
            await requireRuntimeBinary("cymbal");
            await requireRuntimeBinary("ketch");
        }
        let [promptTemplates, skills] = options.skipModelWelcome
            ? [[], []]
            : await Promise.all([
                  sessionRuntime.listSessionPromptTemplates(sessionId),
                  sessionRuntime.listSessionSkills(sessionId),
              ]);
        let invokablePromptTemplates = promptTemplates;
        let blockedPromptTemplates = promptTemplates.slice(0, 0);
        const refreshPromptTemplateCommandGroups = (): void => {
            const builtinSlashInvocationNames = new Set(
                Array.from(chatBuiltinSlashNames).flatMap((name) => getCommandInvocationNames(commandRegistry[name])),
            );
            invokablePromptTemplates = promptTemplates.filter(
                (template) => !builtinSlashInvocationNames.has(template.name),
            );
            blockedPromptTemplates = promptTemplates.filter((template) =>
                builtinSlashInvocationNames.has(template.name),
            );
        };
        let unsubscribeInputEvents: (() => void) | null = null;
        let catalogRevision = 0;
        const subscribeInputEvents = (): void => {
            unsubscribeInputEvents?.();
            catalogRevision += 1;
            unsubscribeInputEvents = sessionRuntime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.BUSY_CHANGED && !event.busy) {
                    activeInputController?.drainQueuedSubmissions();
                }
                if (event.type !== RuntimeEventTypes.COMMAND_CATALOG_CHANGED) return;
                catalogRevision += 1;
                promptTemplates = event.promptTemplates;
                skills = event.skills;
                refreshPromptTemplateCommandGroups();
                installAutocompleteProvider();
                view.requestRender();
            });
        };
        const replaceRuntimeSession = (nextSessionId: string, replaceOptions: { oldRetired?: boolean } = {}): void => {
            const previousSessionId = sessionId;
            tuiRuntimeAdapter.dispose();
            if (!replaceOptions.oldRetired && previousSessionId !== nextSessionId) {
                sessionRuntime.closeSession(previousSessionId);
            }
            sessionId = nextSessionId;
            documentLinks.rebind(runtimeSnapshot().cwd);
            options.onSessionReplaced?.(sessionId, sessionRuntime);
            footer.rebindSession(sessionId);
            tuiRuntimeAdapter = attachTuiRuntimeAdapter({
                runtime: sessionRuntime,
                sessionId,
                uiAPI,
                browser: options.browser,
                notifyRunWieldEvent: notifyRunWieldEventQuietly,
                onSessionReplaced: ({ newSessionId }) => replaceRuntimeSession(newSessionId, { oldRetired: true }),
                onSessionComplete: (
                    completedSessionId: string,
                    workRecordFailed?: boolean,
                    workRecordPlanName?: string,
                ) =>
                    activeInputController?.offerSessionCompletion(
                        completedSessionId,
                        workRecordFailed,
                        workRecordPlanName,
                    ),
            });
            subscribeInputEvents();
            const replacementId = sessionId;
            const revision = catalogRevision;
            promptTemplates = [];
            skills = [];
            refreshPromptTemplateCommandGroups();
            installAutocompleteProvider();
            if (!options.skipModelWelcome) {
                void Promise.all([
                    sessionRuntime.listSessionPromptTemplates(replacementId),
                    sessionRuntime.listSessionSkills(replacementId),
                ])
                    .then(([templates, replacementSkills]) => {
                        if (catalogRevision !== revision || lifecycleDisposed) return;
                        promptTemplates = templates;
                        skills = replacementSkills;
                        refreshPromptTemplateCommandGroups();
                        installAutocompleteProvider();
                        view.requestRender();
                    })
                    .catch((error: Error) => {
                        if (catalogRevision !== revision || lifecycleDisposed) return;
                        uiAPI.appendSystemMessage(error.message, true, "Commands");
                    });
            }
            view.resetForSessionReplacement();
            tui.requestRender();
        };
        refreshPromptTemplateCommandGroups();
        const getInitProjectId = () => {
            const { cwd, managed } = runtimeSnapshot();
            return (
                managed?.projectId ??
                (cwd === startupCwd && startupProject ? startupProject.id : projects.identify(cwd).id)
            );
        };
        const checkInitComplete = () =>
            isProjectInitComplete(getInitProjectId(), projects.primaryRoot(runtimeSnapshot().cwd));
        const reportInitReadFailure = (error: Error): undefined => {
            if (!(error instanceof InitStateReadError)) throw error;
            uiAPI.appendSystemMessage(error.message, true);
            return undefined;
        };
        let initComplete = options.skipModelWelcome ? true : await checkInitComplete().catch(reportInitReadFailure);
        let initOfferSessionId: string | undefined;
        const canOfferInit = async (projectId: ProjectId | undefined) =>
            initOfferSessionId !== sessionId && (await isInitOffered(projectId).catch(reportInitReadFailure)) === false;
        if (!suppressStartupHeader && !sessionStartedEmptyProjectDirectory) {
            await renderBootBanner({
                uiAPI,
                sessionRuntime,
                sessionId,
                invokablePromptTemplates,
                blockedPromptTemplates,
                chatPromptAgentName: CHAT_PROMPT_AGENT_NAME,
                projectRoot: runtimeSnapshot().cwd,
            });
        }
        const explicitStartupAvailability = explicitOnboardingStartup
            ? getSelectedDefaultModelAvailability(runtimeSnapshot().cwd)
            : null;
        if (options.startupNotice) uiAPI.appendSystemMessage(options.startupNotice);
        const modelWelcomeResult: ModelWelcomeResult = options.skipModelWelcome
            ? { shown: false, suppressBootBanner: false, noModel: false, setupCompleted: false }
            : explicitOnboardingStartup
              ? {
                    shown: false,
                    suppressBootBanner: false,
                    noModel: !explicitStartupAvailability?.available,
                    setupCompleted: false,
                    availabilityError: explicitStartupAvailability?.error,
                }
              : await maybeShowModelWelcome({
                    uiAPI,
                    editor: view.editor,
                    tui,
                    sessionId,
                    sessionRuntime,
                    initialAgentInternalName,
                    initialAgentModel: options.initialAgentModel,
                    projectRoot: runtimeSnapshot().cwd,
                    deferRootActivation: shouldDeferManagedActivation,
                });
        if (modelWelcomeResult.exitRequested) return uiAPI;
        if (!modelWelcomeResult.noModel && shouldDeferManagedActivation && !explicitOnboardingStartup) {
            sessionRuntime.markPromptReadyAgent(sessionId, {
                agentName: initialAgentInternalName,
                model: options.initialAgentModel,
            });
        }
        const isModelSetupRecoveryCommand = (userRequest: string): boolean => {
            const commandName = userRequest.trim().slice(1).split(/\s+/, 1)[0];
            return [
                COMMAND_NAMES.LOGIN,
                COMMAND_NAMES.MODEL,
                COMMAND_NAMES.ONBOARD,
                COMMAND_NAMES.QUIT,
                COMMAND_NAMES.EXIT,
            ].includes(commandName);
        };
        let modelSetupRequired = modelWelcomeResult.noModel;
        const shouldBlockForModelSetup = (): boolean => {
            if (!modelSetupRequired) return false;
            const availability = getSelectedDefaultModelAvailability(runtimeSnapshot().cwd);
            if (availability.available) {
                modelSetupRequired = false;
                view.editor.disableSubmit = false;
                return false;
            }
            return true;
        };
        if (
            !suppressAutomaticProjectOffers &&
            !options.startupIntent &&
            !sessionStartedEmptyProjectDirectory &&
            initComplete === false &&
            !modelWelcomeResult.noModel
        ) {
            const projectId = getInitProjectId();
            if (await canOfferInit(projectId)) {
                initOfferSessionId = sessionId;
                const choice = await uiAPI.promptSelect("Would you like to run /init to bootstrap RunWield?", [
                    {
                        value: "yes",
                        label: "Yes",
                    },
                    { value: "no", label: "No" },
                ]);
                // Startup dismissal has the same effect as No.
                if (projectId) await recordInitOffered(projectId);
                if (choice === "yes") {
                    await commandRegistry[COMMAND_NAMES.INIT].execute([], { uiAPI, sessionId, sessionRuntime });
                    initComplete = await checkInitComplete();
                }
                view.focusEditor();
                view.requestRender();
            }
        }
        refreshPromptTemplateCommandGroups();
        const installAutocompleteProvider = (): void => {
            const autocompleteProvider = new CombinedAutocompleteProvider(
                [
                    ...Array.from(chatBuiltinSlashNames).map((name) => {
                        const { description, getArgumentCompletions } = commandRegistry[name];
                        return {
                            name,
                            description:
                                name === "init" && initComplete === true
                                    ? "Already initialized for this project"
                                    : description,
                            getArgumentCompletions: getArgumentCompletions
                                ? (prefix: string) => getArgumentCompletions(prefix, runtimeSnapshot().cwd)
                                : undefined,
                        };
                    }),
                    ...invokablePromptTemplates.map((template) => ({
                        name: template.name,
                        argumentHint: template.argumentHint,
                        description: template.description,
                    })),
                    ...skills
                        .filter((skill) => skill.description && skill.description !== "No description provided")
                        .map((skill) => ({ name: `skill:${skill.name}`, description: skill.description })),
                ],
                runtimeSnapshot().cwd,
                "fd",
            );
            view.installAutocompleteProvider(autocompleteProvider);
        };
        installAutocompleteProvider();
        const markOnboardingOfferHandled = async (): Promise<void> => {
            await setCustomSetting(
                ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY,
                true,
                "global",
                runtimeSnapshot().cwd,
            );
        };
        const beginOnboarding = async (): Promise<void> => {
            const projectRoot = runtimeSnapshot().cwd;
            const choice = await uiAPI.promptSelect(`${ONBOARDING_WARNING}\n\nProject: ${projectRoot}`, [
                { value: "start", label: "Start tutorial" },
                { value: "skip", label: "Skip" },
            ]);
            await markOnboardingOfferHandled();
            if (choice !== "start") {
                view.focusEditor();
                view.requestRender();
                return;
            }

            let snapshot = runtimeSnapshot();
            if (snapshot.tutorialContext?.recapShown) {
                const completedChoice = await uiAPI.promptSelect(
                    "This Session completed its tutorial. Start another tutorial in a new Session?",
                    [
                        { value: "new", label: "Start new Session" },
                        { value: "cancel", label: "Keep current Session" },
                    ],
                );
                if (completedChoice !== "new") return;
                await commandRegistry[COMMAND_NAMES.NEW].execute(["Onboarding tutorial"], {
                    uiAPI,
                    sessionId,
                    sessionRuntime,
                    replaceRuntimeSession,
                });
                snapshot = runtimeSnapshot();
            }
            if (snapshot.tutorialContext) {
                const action = await uiAPI.promptSelect(
                    "This Session already has tutorial guidance. Choose how to continue.",
                    [
                        { value: "resume", label: "Continue tutorial" },
                        { value: "without", label: "Continue without tutorial" },
                        { value: "pause", label: "Pause tutorial" },
                    ],
                );
                if (action === "without") {
                    await sessionRuntime.updateTutorialContext(sessionId, { guidanceEnabled: false });
                    uiAPI.appendSystemMessage(
                        "Tutorial guidance is off. Your current workflow continues unchanged.",
                        false,
                        "Tutorial",
                    );
                } else if (action === "pause") {
                    const result = sessionRuntime.cancelSession(sessionId);
                    uiAPI.appendSystemMessage(
                        result.aborted
                            ? "Cancellation requested. RunWield will report the settled workflow state."
                            : "No active operation needed cancellation. Your saved work is unchanged.",
                        false,
                        "Tutorial",
                    );
                } else if (action === "resume") {
                    await sessionRuntime.updateTutorialContext(sessionId, { guidanceEnabled: true });
                    uiAPI.appendSystemMessage(
                        "Tutorial guidance is on. Existing Plan and workflow progress will be reused.",
                        false,
                        "Tutorial",
                    );
                }
                view.focusEditor();
                view.requestRender();
                return;
            }

            if (snapshot.workflowContext?.planId || snapshot.activeExecutionWorkflow) {
                const activeChoice = await uiAPI.promptSelect(
                    "This Session already has planned work. Start the tutorial in a new Session?",
                    [
                        { value: "new", label: "Start new Session" },
                        { value: "cancel", label: "Keep current Session" },
                    ],
                );
                if (activeChoice !== "new") return;
                await commandRegistry[COMMAND_NAMES.NEW].execute(["Onboarding tutorial"], {
                    uiAPI,
                    sessionId,
                    sessionRuntime,
                    replaceRuntimeSession,
                });
                snapshot = runtimeSnapshot();
            }

            if (shouldBlockForModelSetup()) {
                const setup = await maybeShowModelWelcome({
                    uiAPI,
                    editor: view.editor,
                    tui,
                    sessionId,
                    sessionRuntime,
                    initialAgentInternalName: primaryAgentIds.PLANNER,
                    initialAgentModel: options.initialAgentModel,
                    projectRoot,
                    deferRootActivation: shouldDeferManagedActivation,
                    cancelBehavior: "return-to-input",
                });
                modelSetupRequired = setup.noModel;
                if (setup.noModel) return;
            } else if (explicitOnboardingStartup && shouldDeferManagedActivation) {
                sessionRuntime.markPromptReadyAgent(sessionId, {
                    agentName: primaryAgentIds.PLANNER,
                    model: options.initialAgentModel,
                });
            }

            initComplete = await checkInitComplete().catch(reportInitReadFailure);
            const projectId = getInitProjectId();
            if (initComplete === false && (await canOfferInit(projectId))) {
                initOfferSessionId = sessionId;
                const initChoice = await uiAPI.promptSelect(
                    "Run /init before the tutorial? Init is optional and records useful project context.",
                    [
                        { value: "yes", label: "Run Init" },
                        { value: "no", label: "Continue without Init" },
                    ],
                );
                if (projectId && (initChoice === "yes" || initChoice === "no")) await recordInitOffered(projectId);
                if (initChoice === "yes") {
                    await commandRegistry[COMMAND_NAMES.INIT].execute([], { uiAPI, sessionId, sessionRuntime });
                    initComplete = await checkInitComplete();
                    if (!initComplete) {
                        view.focusEditor();
                        view.requestRender();
                        return;
                    }
                } else if (initChoice !== "no") {
                    view.focusEditor();
                    view.requestRender();
                    return;
                }
            }

            uiAPI.appendSystemMessage(ONBOARDING_DISCOVERY_EXPLANATION, false, "Tutorial · Choose an improvement");
            await activeInputController?.submitTutorialRequest(
                ONBOARDING_TUTORIAL_REQUEST,
                createInitialTutorialContext(),
            );
        };
        const inputController = createChatInputController({
            view,
            uiAPI,
            runtime: sessionRuntime,
            getSessionId: () => sessionId,
            getProjectRoot: () => runtimeSnapshot().cwd,
            sessionStartedAt,
            isModelSetupRecoveryCommand,
            shouldBlockForModelSetup,
            replaceRuntimeSession,
            markCtrlCPendingExit: footer.markCtrlCPendingExit,
            isCtrlCPendingExit: footer.isCtrlCPendingExit,
            beginOnboarding,
        });
        activeInputController = inputController;
        disposables.push(() => inputController.dispose());
        subscribeInputEvents();
        disposables.push(() => unsubscribeInputEvents?.());
        const savedThinkingLevel = modelPreferences.defaults(runtimeSnapshot().cwd).thinkingLevel;
        if (sessionStartMode === "new" && savedThinkingLevel) {
            await sessionRuntime.setSessionThinkingLevel(sessionId, savedThinkingLevel);
        }
        view.requestRender();
        if (
            !suppressStartupHeader &&
            sessionStartedEmptyProjectDirectory &&
            !initialUserRequest &&
            !modelWelcomeResult.noModel
        ) {
            uiAPI.appendSystemMessage(EMPTY_PROJECT_DIRECTORY_WELCOME_BODY, false, EMPTY_PROJECT_DIRECTORY_HEADER, {
                headingColor: "success",
                bodyColor: "accent",
            });
        }
        if (startupProject && !suppressStartupHeader && !explicitOnboardingStartup) {
            const notice = await importNotice(startupProject);
            if (notice) uiAPI.appendSystemMessage(notice, false, "RunWield 0.16", { headingColor: "mdHeading" });
        }
        if (shouldReplaySessionHistory(options.sessionStartMode)) {
            await sessionRuntime.replaySession(sessionId, { signal: historyReplay.signal });
            const tutorialContext = runtimeSnapshot().tutorialContext;
            if (tutorialContext?.recapShown) {
                await restoreVerifiedTutorialRecap({ runtime: sessionRuntime, sessionId, uiAPI });
            }
            if (tutorialContext?.guidanceEnabled && !tutorialContext.recapShown) {
                const resumeChoice = await uiAPI.promptSelect("Resume tutorial guidance for this saved Session?", [
                    { value: "resume", label: "Resume guidance" },
                    { value: "without", label: "Continue without tutorial" },
                ]);
                if (resumeChoice !== "resume") {
                    await sessionRuntime.updateTutorialContext(sessionId, { guidanceEnabled: false });
                    tuiRuntimeAdapter.resumeTutorialPresentation({ discard: true });
                } else {
                    tuiRuntimeAdapter.resumeTutorialPresentation();
                }
            } else {
                tuiRuntimeAdapter.resumeTutorialPresentation({ discard: true });
            }
        }
        const automaticOnboardingEligible =
            !suppressAutomaticProjectOffers &&
            !options.startupIntent &&
            sessionStartMode === "new" &&
            !initialUserRequest &&
            getCustomSetting(ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY, "global", runtimeSnapshot().cwd) !== true;
        if (explicitOnboardingStartup || automaticOnboardingEligible) await beginOnboarding();
        if (initialUserRequest && !modelWelcomeResult.noModel) {
            view.editor.setText(initialUserRequest);
            await view.editor.onSubmit?.(initialUserRequest);
        }
        return uiAPI;
    } catch (error) {
        try {
            await lifecycleHandle.dispose();
        } catch (cleanupError) {
            console.error(`Interactive TUI cleanup failed after startup error: ${cleanupError}`);
        }
        throw error;
    }
}
