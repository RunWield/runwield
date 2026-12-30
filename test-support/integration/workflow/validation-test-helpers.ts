import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { getCwd } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { approvalHash, openPlanStore, planRevision, type PlanType } from "@runwield/plan-store";
import type { PlanStatus } from "@runwield/plan-lifecycle";
import { projects, projectGit } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import type { runCodeReview } from "@runwield/browser-review/code-review";
import type { UiAPI } from "../../../apps/tui/api.ts";
import { HostedSession, type SessionRuntimeEventSink } from "@runwield/session-runtime/host";
import {
    createSessionRuntimeEvent,
    type RuntimeSystemStatusEvent,
    type RuntimeToolTitleArgs,
} from "@runwield/session-runtime/events";
import {
    runValidationLoop as runValidationLoopImpl,
    runValidationPhase as runValidationPhaseImpl,
    type ValidationLoopArgs,
} from "@runwield/session-runtime/host/validation";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planSettingsFromTriage, type TriageMeta } from "@runwield/workflow/state";
export async function git(cwd: string, args: string[]) {
    const output = await captureForegroundProcess("git", { cwd, args });
    const text = new TextDecoder().decode(output.stdout);
    if (!output.success) throw new Error(new TextDecoder().decode(output.stderr));
    return text.trim();
}

type ReviewSurfaceReadyMeta = Pick<Parameters<typeof runCodeReview>[0], "onSurfaceReady">;
type StatusEventFields = Pick<RuntimeSystemStatusEvent, "header" | "level" | "validationProgress">;
type RecordedStatusEvent = Pick<RuntimeSystemStatusEvent, "message"> & Partial<StatusEventFields>;
type CommandInput = Pick<RuntimeToolTitleArgs, "command">;

interface RecordedSystemCall extends Pick<RecordedStatusEvent, "message" | "validationProgress"> {
    isError: boolean;
    header: string;
    level: StatusEventFields["level"];
}

interface RecordedToolCall {
    id: string;
    name: string;
    args: string;
}

interface RecordedToolResult extends Pick<RecordedToolCall, "id" | "name"> {
    result: string;
    isError: boolean;
    durationMs: number | null;
}

interface ToolInvocation extends Pick<RecordedToolCall, "id" | "name"> {
    input: CommandInput;
}

export function makeUi() {
    const messages: string[] = [];
    const systemCalls: RecordedSystemCall[] = [];
    const promptSelections: string[] = [];
    const busyStates: boolean[] = [];
    const toolCalls: RecordedToolCall[] = [];
    const toolOutputs: string[] = [];
    const toolResults: RecordedToolResult[] = [];
    const promptSelect: UiAPI["promptSelect"] = () => {
        promptSelections.push("prompted");
        return Promise.resolve("stop");
    };
    const promptText: UiAPI["promptText"] = () => Promise.resolve("bun run test");
    const recorder = {
        messages,
        systemCalls,
        promptSelections,
        busyStates,
        toolCalls,
        toolOutputs,
        toolResults,
        appendSystemMessage: (msg: string, isError = false, header = "") => {
            messages.push(String(msg));
            systemCalls.push({ message: String(msg), isError, header, level: isError ? "error" : "info" });
        },
        promptSelect,
        promptText,
        setBusy: (busy: boolean) => busyStates.push(busy),
        startToolExecution: (id: string, name: string, args: string) => {
            toolCalls.push({ id, name, args });
            return {
                headerText: args,
                setTitle: () => {},
                setOutput: (text: string) => toolOutputs.push(text),
                endExecution: (isError: boolean, durationMs: number | null) => {
                    toolResults.push({ id, name, result: "", isError, durationMs });
                },
                bodyText: "",
                startTime: Date.now(),
            };
        },
        addToolInvoked: (event: ToolInvocation) => {
            toolCalls.push({ id: event.id, name: event.name, args: event.input.command || "" });
        },
        addToolResult: (event: RecordedToolResult) => {
            toolResults.push(event);
        },
    };
    return recorder;
}

export type ValidationUiRecorder = ReturnType<typeof makeUi>;

export function attachRecorder(session: HostedSession, recorder: ValidationUiRecorder): HostedSession {
    session.setEventSink((partialEvent: Parameters<SessionRuntimeEventSink["emit"]>[0]) => {
        const event = createSessionRuntimeEvent(session.id, partialEvent);
        if (event.type === "system_status" || event.type === "terminal_error") {
            // Terminal errors can also carry optional status fields.
            const status: RecordedStatusEvent = event;
            const message = String(event.message || "");
            recorder.messages.push(message);
            recorder.systemCalls.push({
                message,
                isError: status.level === "error" || event.type === "terminal_error",
                header: status.header || "",
                level: status.level || (event.type === "terminal_error" ? "error" : "info"),
                ...(status.validationProgress ? { validationProgress: status.validationProgress } : {}),
            });
        } else if (event.type === "busy_changed") {
            recorder.busyStates.push(Boolean(event.busy));
        } else if (event.type === "tool_start") {
            recorder.toolCalls.push({
                id: event.toolCallId,
                name: event.toolName,
                args: (event.args as CommandInput | null | undefined)?.command || "",
            });
        } else if (event.type === "tool_update") {
            recorder.toolOutputs.push(event.output);
        } else if (event.type === "tool_end") {
            recorder.toolOutputs.push(event.output);
            recorder.toolResults.push({
                id: event.toolCallId,
                name: event.toolName,
                result: event.output,
                isError: Boolean(event.isError),
                durationMs: Number(event.durationMs || 0),
            });
        }
    });
    session.setInteractionAdapter({
        requestInteraction: async (request) => {
            if (request.type === "text") {
                const value = await recorder.promptText(request.prompt, request);
                return value === null ? { outcome: "canceled" } : { outcome: "text", value };
            }
            if (request.type === "code_review") {
                const meta = (request._meta || {}) as ReviewSurfaceReadyMeta;
                meta.onSurfaceReady?.({ url: "http://127.0.0.1/review/code?token=test", opened: true });
            }
            const value = await recorder.promptSelect(request.prompt, request.options || []);
            return value === null ? { outcome: "canceled" } : { outcome: "selected", value };
        },
    });
    return session;
}

export function makeRecordedSession(id: string, recorder: ValidationUiRecorder): HostedSession {
    return attachRecorder(new HostedSession({ id, cwd: getCwd() }), recorder);
}

export function noOpRecordPlanEvent() {
    return Promise.resolve({});
}

/**
 * External model boundary for validation scenarios that must never start an
 * isolated Agent. Keeping the failure loud ensures a fixture cannot silently
 * call a real LLM when a phase boundary changes.
 */
export const NO_ISOLATED_AGENT_PORT = Object.freeze({
    runIsolatedAgentSession: () => Promise.reject(new Error("Unexpected isolated Agent session in validation test")),
});

interface ValidationFixtureInput extends Omit<TriageMeta, "status" | "humanReviewDecision"> {
    status?: PlanStatus;
    type?: PlanType;
    executionMode?: "non_git_in_place";
    humanReviewMode?: "none" | "ask" | "always";
    humanReviewDecision?: null;
}

/** Create one saved Plan through the same store and lifecycle operations a caller uses. */
export async function makeValidationProjectRoot(
    planName = "p",
    input: ValidationFixtureInput = {},
    body = `# ${planName}

Validation fixture.
`,
    existingRoot?: string,
) {
    const root = existingRoot ?? (await mkdtemp(join(tmpdir(), "runwield-validation-root-")));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const { status = "in_progress", type, dependencies, humanReviewDecision, ...triage } = input;
    const draft = await plans.write({
        name: planName,
        type: type ?? (triage.classification === "PROJECT" ? "epic" : "change"),
        dependencies,
        settings: planSettingsFromTriage(triage),
        body,
    });
    if (input.humanReviewMode) setExactProjectCustomSetting("codereview", input.humanReviewMode, project.root);
    if (status === "draft") return project.root;
    const writer = await plans.lock(draft.id, "validation fixture");
    try {
        const approved = await plans.approve(draft.id, approvalHash(draft.body), writer);
        if (status === "ready_for_decomposition" || status === "ready_for_work") {
            await plans.advance(writer, { type: "set_status", status });
            return project.root;
        }
        if (status === "approved") return project.root;
        workflowExecutionPreferences.rememberNonGitConsent(project.root, "featurePlan");
        const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
        if (status === "in_progress") return project.root;
        const implemented = await plans.advance(writer, { type: "implement" }, planRevision(started));
        if (status === "implemented") return project.root;
        if (status !== "reviewed") throw new Error(`Unsupported validation fixture status: ${status}.`);
        const reviewed = await plans.advance(writer, { type: "set_status", status: "reviewed" });
        if (humanReviewDecision === null) {
            await plans.saveValidationCheckpoint(
                writer,
                JSON.stringify({
                    version: 2,
                    attemptId: implemented.state.executionId,
                    approval: reviewed.state.approvedHash,
                    generation: crypto.randomUUID(),
                    step: "human",
                    state: "ready",
                    expectedStatus: "reviewed",
                    updatedAt: new Date().toISOString(),
                    rounds: 1,
                    ledger: { items: [], sequence: 0 },
                    deliveryEvidence: [],
                }),
                planRevision(reviewed),
            );
        }
    } finally {
        await plans.unlock(writer);
    }
    return project.root;
}

const validationPorts = {
    git: projectGit,
    localCI: {
        run: () => Promise.reject(new Error("Unexpected Local CI run in validation test")),
    },
};

type FixturePortName = keyof typeof validationPorts;
export type ValidationTestArgs = Omit<ValidationLoopArgs, FixturePortName> &
    Partial<Pick<ValidationLoopArgs, FixturePortName>>;

export function runValidationLoop(args: ValidationTestArgs) {
    return runValidationLoopImpl({ ...validationPorts, ...args });
}

export function runValidationPhase(args: ValidationTestArgs) {
    return runValidationPhaseImpl({ ...validationPorts, ...args });
}
