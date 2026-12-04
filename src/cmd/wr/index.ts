import { workRecordCollections } from "@runwield/plans/project-store-collections";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { withLocalProjectAction, readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { previewRecordRetention, pendingPruneRequest, confirmPruneRequest } from "../../plan-store/index.ts";
import { workRecordOwnerLayout, WorkRecordReadError } from "@runwield/plans/work-record-files";
import { importWorkRecords } from "../../shared/work-records/import.ts";
/**
 * @module cmd/wr
 * List, search, read, index, and backfill canonical Work Records.
 */

import { retryWorkRecordForPlan } from "../../shared/work-records/auto-generation.ts";
import { parseArgs } from "../../shared/cli-args.ts";
import { getCwd } from "../../constants.ts";
import {
    confirmWorkRecordSupersessionProposal,
    listWorkRecordSupersessionProposals,
    rejectWorkRecordSupersessionProposal,
} from "@runwield/plans/work-record-supersession";
import {
    formatWorkRecordBackfillOutcomes,
    formatWorkRecordBackfillPreview,
    formatWorkRecordList,
    formatWorkRecordSearchResults,
    previewWorkRecordBackfill,
    runWorkRecordBackfill,
} from "../../shared/work-records/index.ts";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { NO_OPEN_BROWSER_PORT, SYSTEM_BROWSER_PORT } from "../../shared/browser-port.ts";
import { startArtifactReadSurface } from "../../ui/review/review-launcher.ts";
import { printCommandHelp } from "../help/index.ts";
import {
    resolveWorkRecordSupersessionProposals,
    type WorkRecordSupersessionDecision,
} from "../../shared/workflow/validation-helpers.ts";
import type { WorkRecordSupersessionCandidate } from "@runwield/plans/work-records";

export interface WorkRecordCommandOptions {
    uiAPI?: Pick<import("../../ui/tui/api.ts").UiAPI, "appendSystemMessage" | "promptSelect">;
    mnemotecaPort: WorkRecordMnemotecaPort;
}

async function chooseSupersessionDecision(
    proposal: WorkRecordSupersessionCandidate,
    options: WorkRecordCommandOptions,
): Promise<WorkRecordSupersessionDecision | null> {
    const promptText = `Supersede ${proposal.recordId}? Reason: ${proposal.reason}`;
    if (options.uiAPI) {
        const answer = await options.uiAPI.promptSelect(promptText, [
            { value: "confirm", label: "Confirm supersession" },
            { value: "reject", label: "Reject proposal" },
            { value: "later", label: "Decide later" },
        ]);
        return ["confirm", "reject", "later"].includes(String(answer))
            ? (answer as WorkRecordSupersessionDecision)
            : null;
    }
    const answer = prompt(`${promptText}\nType confirm, reject, or later:`)?.trim().toLowerCase();
    return answer === "confirm" || answer === "reject" || answer === "later" ? answer : null;
}

async function resolveCommandProposals(
    successorRecordId: string,
    proposals: WorkRecordSupersessionCandidate[],
    options: WorkRecordCommandOptions,
): Promise<void> {
    await resolveWorkRecordSupersessionProposals({
        projectRoot: getCwd(),
        successorRecordId,
        proposals,
        mnemotecaPort: options.mnemotecaPort,
        choose: (proposal) => chooseSupersessionDecision(proposal, options),
        notify: (message) => console.log(`[RunWield] ${message}`),
    });
}

function promptForBackfillConfirmation(message: string): boolean {
    const answer = prompt(`${message}\nType BACKFILL to continue:`) || "";
    return answer.trim() === "BACKFILL";
}

async function openWorkRecordReadSurface(
    record: Awaited<ReturnType<typeof workRecordIndex.read>>,
    options: { noOpen?: boolean } = {},
): Promise<void> {
    const noOpen = options.noOpen === true;
    const server = await startArtifactReadSurface({
        cwd: getCwd(),
        markdown: record.markdown,
        artifactKind: "work-record",
        title: record.title,
        path: record.path,
        notices: record.notices,
        browser: noOpen ? NO_OPEN_BROWSER_PORT : SYSTEM_BROWSER_PORT,
    });
    console.log(`[RunWield] Work Record read-only view: ${server.url}`);
    if (!server.opened && !noOpen) {
        console.log(
            "[RunWield] Could not open your browser automatically. Open the URL above, then choose Close when finished.",
        );
    }
    try {
        await server.waitForDecision();
    } finally {
        await stopReadSurface(server);
    }
}

async function stopReadSurface(
    server: Pick<Awaited<ReturnType<typeof startArtifactReadSurface>>, "stop">,
): Promise<void> {
    await Promise.race([Promise.resolve(server.stop()), new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
}

function rejectUnknownFlags(parsed: ReturnType<typeof parseArgs>, allowedFlags: string[] = []): void {
    const allowed = new Set(["_", "help", "h", ...allowedFlags]);
    for (const key of Object.keys(parsed)) {
        if (!allowed.has(key)) throw new Error(`Unsupported flag: --${key}`);
    }
}

function formatRebuildResult(result: Awaited<ReturnType<typeof workRecordIndex.rebuild>>): string {
    const lines = [
        `[RunWield] Rebuilt Work Record index: ${result.collection}`,
        `  canonical records: ${result.total}`,
        `  indexed: ${result.added}`,
        `  failed: ${result.failed}`,
    ];
    for (const failure of result.failures || []) {
        lines.push(`  WARNING: ${failure.recordId} (${failure.path}): ${failure.error}`);
    }
    return lines.join("\n");
}

export async function runWorkRecordsCommand(argv: string[], options: WorkRecordCommandOptions): Promise<void> {
    const flags = argv[0] === "retry" && argv[1] === "--" ? argv.slice(0, 1) : argv;
    if (flags.includes("--help") || flags.includes("-h") || argv[0] === "help") {
        printCommandHelp("wr");
        return;
    }
    const execute = () => runWorkRecordsCommandInOwner(argv, options);
    if (["import", "index", "rebuild", "backfill", "retry", "supersede"].includes(argv[0]))
        return await withLocalProjectAction(getCwd(), execute);
    return await readLocalHomeStore(getCwd(), execute, () =>
        console.log("[RunWield] No Work Records found. Use wld wr import <path> to import existing records."),
    );
}
async function runWorkRecordsCommandInOwner(argv: string[], options: WorkRecordCommandOptions): Promise<void> {
    const mnemotecaPort = options.mnemotecaPort;
    const subcommand = argv[0] && !argv[0].startsWith("-") ? argv[0] : "list";
    const rest = subcommand === "list" ? (argv[0] === "list" ? argv.slice(1) : argv) : argv.slice(1);

    if (subcommand === "prune") {
        const flags = parseArgs(rest, { boolean: ["dry-run", "yes"] });
        rejectUnknownFlags(flags, ["yes", "dry-run"]);
        if (flags._.length) throw new Error("Usage: wld wr prune [--dry-run] [--yes]");
        let approved = await pendingPruneRequest(getCwd(), "records");
        if (approved)
            console.log(`[RunWield] Interrupted prune has ${approved.length} approved Work Record(s) remaining.`);
        else {
            const { due, policy } = await previewRecordRetention(getCwd());
            console.log(
                `[RunWield] Work Record retention keeps the newest ${policy.keepLast} and records within ${policy.retentionDays} days. Due: ${due.length}`,
            );
            for (const record of due) console.log(`  ${record.recordId}  ${record.title}`);
            approved = due.map(({ token, recordId }) => ({ token, label: recordId }));
        }
        if (flags["dry-run"] || !approved.length) return;
        if (
            !flags.yes &&
            !/^(yes|y)$/i.test(prompt("Delete these Work Records? Type yes to continue:")?.trim() || "")
        ) {
            console.log("[RunWield] Work Record prune canceled.");
            return;
        }
        const { deleted, skipped } = await confirmPruneRequest(getCwd(), "records", approved, mnemotecaPort);
        console.log(`[RunWield] Pruned ${deleted.length} Work Record(s). Skipped ${skipped.length}.`);
        return;
    }

    if (subcommand === "import") {
        if (rest.length !== 1 || rest[0].startsWith("-")) throw new Error("Usage: wld wr import <path>");
        for (const result of await importWorkRecords(getCwd(), rest[0], { mnemotecaPort })) {
            console.log(`[RunWield] Imported Work Record: ${result.record.path}`);
            if (result.indexWarning) console.log(`[RunWield] Index warning: ${result.indexWarning}`);
        }
        return;
    }

    if (subcommand === "help") {
        printCommandHelp("wr");
        return;
    }

    if (subcommand === "retry") {
        const delimited = rest[0] === "--";
        const [planName, extra] = delimited ? rest.slice(1) : rest;
        if (!planName || extra !== undefined || (!delimited && planName.startsWith("-")))
            throw new Error("Usage: wld wr retry [--] <plan-name>");
        const result = await retryWorkRecordForPlan({ cwd: getCwd(), planName, mnemotecaPort });
        console.log(result.message);
        if (result.recordId && result.supersessionProposals?.length) {
            await resolveCommandProposals(result.recordId, result.supersessionProposals, options);
        }
        return;
    }

    if (subcommand === "backfill") {
        const parsed = parseArgs(rest, {
            boolean: ["help", "yes", "dry-run"],
            alias: { h: "help", y: "yes" },
        });
        if (parsed.help) {
            printCommandHelp("wr");
            return;
        }
        rejectUnknownFlags(parsed, ["yes", "y", "dry-run"]);
        if (parsed.yes && parsed["dry-run"]) throw new Error("Cannot combine --yes with --dry-run.");
        let backfillFinished = false;
        try {
            const preview = await previewWorkRecordBackfill(getCwd());
            console.log(formatWorkRecordBackfillPreview(preview));
            if (parsed["dry-run"]) {
                console.log("[RunWield] Dry run only; no Work Records or Plan backlinks were written.");
                return;
            }
            if (!preview.eligible.length) return;
            const confirmed =
                parsed.yes ||
                promptForBackfillConfirmation(
                    `[RunWield] Backfill will process ${preview.eligible.length} eligible source(s).`,
                );
            if (!confirmed) {
                console.log("[RunWield] Backfill canceled; no Work Records or Plan backlinks were written.");
                return;
            }
            const result = await runWorkRecordBackfill(getCwd(), { mnemotecaPort });
            backfillFinished = true;
            console.log(formatWorkRecordBackfillOutcomes(result.outcomes));
            for (const outcome of result.outcomes) {
                if (
                    (outcome.status === "generated" || outcome.status === "linked") &&
                    outcome.recordId &&
                    outcome.supersessionProposals?.length
                ) {
                    await resolveCommandProposals(outcome.recordId, outcome.supersessionProposals, options);
                }
            }
            return;
        } catch (error) {
            if (!(error instanceof WorkRecordReadError)) throw error;
            console.log(
                `[RunWield] Backfill stopped at ${error.filePath}. ${error.reason} ${
                    backfillFinished ? "Saved records were kept." : "No files were changed."
                } Fix this record, then run wld wr backfill again.`,
            );
            return;
        }
    }

    if (subcommand === "supersede") {
        const parsed = parseArgs(rest, {
            boolean: ["help"],
            string: ["confirm", "reject"],
            alias: { h: "help" },
        });
        if (parsed.help) {
            printCommandHelp("wr");
            return;
        }
        rejectUnknownFlags(parsed, ["confirm", "reject"]);
        const confirmCount = rest.filter((arg) => arg === "--confirm" || arg.startsWith("--confirm=")).length;
        const rejectCount = rest.filter((arg) => arg === "--reject" || arg.startsWith("--reject=")).length;
        if (confirmCount > 1 || rejectCount > 1) {
            throw new Error("--confirm and --reject each accept exactly one predecessorRecordId.");
        }
        if (parsed.confirm && parsed.reject) throw new Error("Cannot combine --confirm with --reject.");
        if (parsed._.length > 1) {
            throw new Error(
                "Usage: wld wr supersede [successorRecordId] [--confirm predecessorRecordId | --reject predecessorRecordId]",
            );
        }
        const proposals = await listWorkRecordSupersessionProposals(getCwd());
        const successorRecordId = parsed._.length === 1 ? String(parsed._[0]) : "";
        if (!successorRecordId) {
            if (parsed.confirm || parsed.reject) {
                throw new Error("A successorRecordId is required with --confirm or --reject.");
            }
            if (!proposals.length) {
                console.log("[RunWield] No pending Work Record supersession proposals.");
                return;
            }
            console.log("[RunWield] Pending Work Record supersession proposals:");
            for (const proposal of proposals) {
                console.log(
                    `  ${proposal.successorRecordId} may supersede ${proposal.predecessorRecordId}: ${proposal.reason}`,
                );
            }
            return;
        }
        const candidates = proposals.filter(
            (proposal) => proposal.successorRecordId.toLowerCase() === successorRecordId.toLowerCase(),
        );
        if (parsed.confirm || parsed.reject) {
            const predecessorRecordId = String(parsed.confirm || parsed.reject);
            const proposal = candidates.find(
                (item) => item.predecessorRecordId.toLowerCase() === predecessorRecordId.toLowerCase(),
            );
            if (!proposal) {
                throw new Error(
                    `Supersession proposal is not pending: ${predecessorRecordId} -> ${successorRecordId}.`,
                );
            }
            const decision = parsed.confirm ? "confirm" : "reject";
            const canonicalSuccessorRecordId = proposal.successorRecordId;
            const canonicalPredecessorRecordId = proposal.predecessorRecordId;
            const result =
                decision === "confirm"
                    ? await confirmWorkRecordSupersessionProposal(getCwd(), {
                          successorRecordId: canonicalSuccessorRecordId,
                          predecessorRecordId: canonicalPredecessorRecordId,
                          mnemotecaPort,
                      })
                    : await rejectWorkRecordSupersessionProposal(getCwd(), {
                          successorRecordId: canonicalSuccessorRecordId,
                          predecessorRecordId: canonicalPredecessorRecordId,
                          mnemotecaPort,
                      });
            console.log(
                `[RunWield] ${
                    decision === "confirm" ? "Confirmed" : "Rejected"
                } Work Record supersession proposal: ${canonicalPredecessorRecordId} -> ${canonicalSuccessorRecordId}.`,
            );
            if (result.indexWarning) console.log(`[RunWield] Warning: ${result.indexWarning}`);
            return;
        }
        if (!candidates.length) {
            console.log(`[RunWield] No pending supersession proposals for ${successorRecordId}.`);
            return;
        }
        await resolveCommandProposals(
            candidates[0].successorRecordId,
            candidates.map((proposal) => ({ recordId: proposal.predecessorRecordId, reason: proposal.reason })),
            options,
        );
        return;
    }

    if (subcommand === "search") {
        const parsed = parseArgs(rest, { boolean: ["help", "all"], alias: { h: "help" } });
        if (parsed.help) {
            printCommandHelp("wr");
            return;
        }
        rejectUnknownFlags(parsed, ["all"]);
        const query = parsed._.map(String).join(" ").trim();
        if (!query) throw new Error("Usage: wld wr search <query> [--all]");
        console.log(
            formatWorkRecordSearchResults(
                await workRecordIndex.search(getCwd(), query, { includeAll: Boolean(parsed.all), mnemotecaPort }),
            ),
        );
        return;
    }

    if (subcommand === "read") {
        const parsed = parseArgs(rest, { boolean: ["help", "no-open"], alias: { h: "help" } });
        if (parsed.help) {
            printCommandHelp("wr");
            return;
        }
        rejectUnknownFlags(parsed, ["no-open"]);
        if (parsed._.length !== 1) throw new Error("Usage: wld wr read <recordId> [--no-open]");
        await openWorkRecordReadSurface(
            await workRecordIndex.read(getCwd(), String(parsed._[0]), { accessMode: "all" }),
            { noOpen: Boolean(parsed["no-open"]) },
        );
        return;
    }

    if (subcommand === "index") {
        const action = rest[0] || "";
        if (action !== "rebuild") throw new Error("Usage: wld wr index rebuild");
        const parsed = parseArgs(rest.slice(1), { boolean: ["help"], alias: { h: "help" } });
        if (parsed.help) {
            printCommandHelp("wr");
            return;
        }
        rejectUnknownFlags(parsed);
        if (parsed._.length) throw new Error("Usage: wld wr index rebuild");
        console.log(formatRebuildResult(await workRecordIndex.rebuild(getCwd(), { mnemotecaPort })));
        return;
    }

    if (subcommand !== "list") throw new Error(`Unknown Work Records command: ${subcommand}. Try wld wr --help.`);

    const parsed = parseArgs(rest, { boolean: ["help", "all"], alias: { h: "help" } });
    if (parsed.help) {
        printCommandHelp("wr");
        return;
    }
    rejectUnknownFlags(parsed, ["all"]);
    if (parsed._.length) throw new Error("Usage: wld wr list [--all]");
    const owner = workRecordOwnerLayout();
    const cwd = getCwd();
    console.log(
        formatWorkRecordList(await workRecordCollections.forCheckout(cwd).list(), {
            includeAll: Boolean(parsed.all),
            displayPath: owner ? (record) => workRecordCollections.displayPath(cwd, record) : undefined,
        }),
    );
    try {
        const { due } = await previewRecordRetention(getCwd());
        if (due.length) console.log(`[RunWield] ${due.length} Work Record(s) past retention · run \`wld wr prune\``);
    } catch (error) {
        console.warn(`Work Record retention warning: ${error instanceof Error ? error.message : String(error)}`);
    }
}
