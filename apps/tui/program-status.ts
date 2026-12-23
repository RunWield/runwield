import { Buffer } from "node:buffer";
import { env, stdout } from "node:process";
import type { RuntimeInteractionType } from "@runwield/session-runtime/interactions";

type BlockedKind = "permission" | "question" | "auth";

interface ProgramStatusReport {
    state: "idle" | "working" | "blocked" | "done" | "error" | "clear";
    kind?: BlockedKind;
    msg?: string;
}

interface ProgramStatusReporterOptions {
    enabled: boolean;
    write: (sequence: string) => void;
}

interface PendingInteraction {
    id: string;
    type?: RuntimeInteractionType;
    prompt?: string;
}

interface SessionStatusOptions {
    agentName?: string;
    busy?: boolean;
    enabled?: boolean;
    pendingInteractions?: readonly PendingInteraction[];
}

const interactionKinds: Record<RuntimeInteractionType, BlockedKind> = {
    approval: "permission",
    plan_review: "permission",
    artifact_review: "permission",
    code_review: "permission",
    pair_checkpoint: "permission",
    plan_deviation_confirmation: "permission",
    select: "question",
    text: "question",
    link: "question",
};

export function encodeProgramStatusReport({ state, kind, msg }: ProgramStatusReport): string {
    if (state === "clear") return "\x1b]7501;state=clear\x1b\\";
    const line = msg
        ? Array.from(msg.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim())
              .slice(0, 200)
              .join("")
        : "";
    const kindField = state === "blocked" && kind ? `:kind=${kind}` : "";
    const messageField = line ? `:msg=${Buffer.from(line, "utf8").toString("base64")}` : "";
    return `\x1b]7501;state=${state}:app=runwield${kindField}${messageField}\x1b\\`;
}

export type ProgramStatusReporter = ReturnType<typeof createProgramStatusReporter>;

export function createProgramStatusReporter({ enabled, write }: ProgramStatusReporterOptions) {
    const pending = new Map<string, PendingInteraction>();
    let agentName = "RunWield";
    let busy = false;
    let finished = false;
    let lastWritten: string | undefined;

    function emit(report: ProgramStatusReport): void {
        if (!enabled || !stdout.isTTY || env.WLD_GOLDEN_TUI !== undefined || env.WLD_GOLDEN_TUI_CHILD !== undefined)
            return;
        const sequence = encodeProgramStatusReport(report);
        if (sequence === lastWritten) return;
        try {
            write(sequence);
            lastWritten = sequence;
        } catch {
            // Status is optional terminal output. A write failure must not interrupt the TUI.
        }
    }

    function reportCurrent(): void {
        const interaction = Array.from(pending.values()).at(-1);
        if (interaction)
            emit({
                state: "blocked",
                kind: interaction.type && interactionKinds[interaction.type],
                msg: interaction.prompt,
            });
        else if (busy) emit({ state: "working", msg: `${agentName} is working` });
        else if (finished) emit({ state: "done", msg: `${agentName} finished` });
        else emit({ state: "idle" });
    }

    function setEnabled(nextEnabled: boolean): void {
        if (!nextEnabled && lastWritten !== undefined) emit({ state: "clear" });
        enabled = nextEnabled;
        reportCurrent();
    }

    return {
        reset(options: SessionStatusOptions = {}) {
            pending.clear();
            for (const interaction of options.pendingInteractions ?? []) pending.set(interaction.id, interaction);
            agentName = options.agentName || "RunWield";
            busy = options.busy ?? false;
            finished = false;
            setEnabled(options.enabled ?? enabled);
        },
        setEnabled,
        setBusy(nextBusy: boolean, replay = false) {
            if (nextBusy) finished = false;
            else if (busy && !replay) finished = true;
            busy = nextBusy;
            reportCurrent();
        },
        setAgentName(name: string) {
            agentName = name || "RunWield";
            reportCurrent();
        },
        addInteraction(id: string, type?: RuntimeInteractionType, prompt?: string) {
            pending.set(id, { id, type, prompt });
            reportCurrent();
        },
        removeInteraction(id: string) {
            pending.delete(id);
            reportCurrent();
        },
        clear() {
            emit({ state: "clear" });
        },
    };
}
