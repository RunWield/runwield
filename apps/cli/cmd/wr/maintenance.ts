import { stdin } from "node:process";
import { getCustomSetting } from "@runwield/pi-ai/settings";
import { getCwd } from "@runwield/resources/home";
import type { PlanStore, WorkRecordProposal } from "@runwield/plan-store";
import {
    openNativeWorkRecordRecording,
    resolveWorkRecordSupersessionProposals,
    type WorkRecordSupersessionDecision,
} from "@runwield/session-runtime/host/work-records";
import type { WorkRecordResult } from "@runwield/workflow/work-record-recording";
import type { UiAPI } from "../../../tui/api.ts";
import { inspectLocalPlanStore, parseStoreArgs, readAnswer } from "../plans/local-store.ts";

export interface WorkRecordCommandOptions {
    uiAPI?: Pick<UiAPI, "appendSystemMessage" | "promptSelect">;
}

interface WorkRecordSettings {
    retentionDays?: number;
    retentionKeepLast?: number;
}

async function chooseSupersessionDecision(
    { recordId, reason }: WorkRecordProposal,
    { uiAPI }: WorkRecordCommandOptions,
): Promise<WorkRecordSupersessionDecision | null> {
    const question = `Supersede ${recordId}? ${reason}`;
    const choices = [
        { value: "confirm", label: "Confirm supersession" },
        { value: "reject", label: "Reject proposal" },
        { value: "later", label: "Decide later" },
    ];
    const answer = uiAPI
        ? await uiAPI.promptSelect(question, choices)
        : stdin.isTTY
          ? await readAnswer(`${question} Type confirm, reject, or later:`)
          : undefined;
    return answer === "confirm" || answer === "reject" || answer === "later" ? answer : null;
}

async function reviewProposals(
    store: PlanStore,
    successorId: string,
    proposals: WorkRecordProposal[],
    options: WorkRecordCommandOptions,
) {
    return resolveWorkRecordSupersessionProposals({
        projectRoot: getCwd(),
        successorRecordId: successorId,
        store,
        proposals,
        choose: (proposal) => chooseSupersessionDecision(proposal, options),
        notify: (message) => console.log(`[RunWield] ${message}`),
    });
}

async function report(result: WorkRecordResult, store: PlanStore | undefined, options: WorkRecordCommandOptions) {
    console.log(`[RunWield] ${result.message}`);
    if (store && (result.status === "generated" || result.status === "linked") && result.supersessionProposals.length) {
        await reviewProposals(store, result.recordId, result.supersessionProposals, options);
    }
}

async function supersede(rest: string[], options: WorkRecordCommandOptions) {
    const parsed = parseStoreArgs(rest, { string: ["confirm", "reject"] });
    const [ref, extra] = parsed._;
    const decisions = rest.filter((arg) => /^(--confirm|--reject)(=|$)/.test(arg));
    const predecessor = parsed.confirm ?? parsed.reject;
    if (extra !== undefined || decisions.length > 1 || (decisions.length && (!ref || !predecessor))) {
        throw new Error(
            "Usage: wld wr supersede [<successor-id> [--confirm <predecessor-id> | --reject <predecessor-id>]]",
        );
    }
    const store = await inspectLocalPlanStore();
    if (!store) {
        console.log("[RunWield] No pending Work Record supersession proposals.");
        return;
    }
    const { workRecords } = store;
    const successorId = ref === undefined ? undefined : String(ref).toLowerCase();
    if (successorId && predecessor) {
        const decision = parsed.confirm ? "confirm" : "reject";
        const recordId = String(predecessor).toLowerCase();
        await workRecords.decide(successorId, recordId, decision);
        console.log(
            `[RunWield] ${decision === "confirm" ? "Confirmed" : "Rejected"} Work Record supersession: ${recordId} -> ${successorId}.`,
        );
        return;
    }
    const pending = await workRecords.pendingProposals(successorId);
    if (!pending.length) {
        console.log("[RunWield] No pending Work Record supersession proposals.");
        return;
    }
    if (successorId) return reviewProposals(store, successorId, pending, options);
    console.log("[RunWield] Pending Work Record supersession proposals:");
    for (const { recordId, successorId, reason } of pending) console.log(`  ${recordId} -> ${successorId} (${reason})`);
}

async function prune(rest: string[]) {
    const parsed = parseStoreArgs(rest, { boolean: ["dry-run", "yes"], string: ["retention-days", "keep-last"] });
    if (
        parsed._.length ||
        parsed["retention-days"] === "" ||
        parsed["keep-last"] === "" ||
        (parsed["dry-run"] && parsed.yes)
    ) {
        throw new Error("Usage: wld wr prune [--retention-days <days>] [--keep-last <count>] [--dry-run | --yes]");
    }
    const cwd = getCwd();
    const project = getCustomSetting("workRecords", "project", cwd) as WorkRecordSettings | undefined;
    const global = getCustomSetting("workRecords", "global", cwd) as WorkRecordSettings | undefined;
    const days =
        parsed["retention-days"] === undefined
            ? (project?.retentionDays ?? global?.retentionDays ?? 90)
            : Number(parsed["retention-days"]);
    const keepLast = Number(parsed["keep-last"] ?? project?.retentionKeepLast ?? global?.retentionKeepLast ?? 100);
    if (!Number.isSafeInteger(keepLast) || keepLast < 0) throw new Error("Invalid Work Record count");
    if (!Number.isFinite(days) || days < 0) throw new Error("Invalid retention period");
    const workRecords = (await inspectLocalPlanStore())?.workRecords;
    const due = workRecords ? await workRecords.previewPrune(days, keepLast) : [];
    console.log(`[RunWield] Archived Work Record retention: ${days} day(s). Due: ${due.length}.`);
    for (const { id, name } of due) console.log(`  ${name} (${id})`);
    if (!workRecords || parsed["dry-run"] || !due.length) return;
    if (!parsed.yes) {
        if (!stdin.isTTY) throw new Error("Confirm pruning archived Work Records with --yes.");
        const answer = await readAnswer("Permanently delete these archived Work Records? [y/N]");
        if (answer !== "yes" && answer !== "y") {
            console.log("[RunWield] Work Record prune canceled.");
            return;
        }
    }
    const removed = await workRecords.prune(days, { expected: due, keepLast });
    console.log(`[RunWield] Pruned ${removed.length} archived Work Record(s).`);
}

export async function runWorkRecordMaintenanceCommand(
    [subcommand, ...rest]: string[],
    options: WorkRecordCommandOptions,
): Promise<void> {
    if (subcommand === "supersede") return supersede(rest, options);
    if (subcommand === "prune") return prune(rest);

    if (subcommand === "retry") {
        const delimited = rest[0] === "--";
        const [ref, extra] = delimited ? rest.slice(1) : rest;
        if (!ref || extra !== undefined || (!delimited && ref.startsWith("-")))
            throw new Error("Usage: wld wr retry [--] <plan-name-or-id>");
        const store = await inspectLocalPlanStore();
        const recording = openNativeWorkRecordRecording(getCwd(), { store });
        return report(await recording.retry(ref), store, options);
    }

    const parsed = parseStoreArgs(rest, { boolean: ["yes", "dry-run"] });
    if (parsed._.length || (parsed.yes && parsed["dry-run"]))
        throw new Error("Usage: wld wr backfill [--dry-run | --yes]");
    const store = await inspectLocalPlanStore();
    if (!store) {
        console.log("[RunWield] No saved Project for this folder.");
        return;
    }
    const recording = openNativeWorkRecordRecording(getCwd(), { store });
    const plans = await recording.previewBackfill();
    console.log(`[RunWield] Work Record backfill: ${plans.length} eligible Plan(s).`);
    for (const { id, name, state } of plans) console.log(`  ${name} (${id}, ${state.status})`);
    if (!plans.length || parsed["dry-run"]) return;
    if (!parsed.yes) {
        if (!stdin.isTTY) throw new Error("Confirm Work Record backfill with --yes.");
        if ((await readAnswer("Generate Work Records for these Plans? Type BACKFILL to continue:")) !== "backfill") {
            console.log("[RunWield] Work Record backfill canceled.");
            return;
        }
    }
    for (const plan of plans) await report(await recording.backfill(plan), store, options);
}
