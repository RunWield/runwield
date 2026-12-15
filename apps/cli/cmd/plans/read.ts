import { stdout } from "node:process";
import type { SavedMarkdownOptions } from "@runwield/browser-review/saved-markdown";
import type { Plan, WorkRecord } from "@runwield/plan-store";
import { printCommandHelp } from "../help/index.ts";
import { archivedEntry } from "./archive.ts";
import { inspectLocalPlanStore, parseStoreArgs } from "./local-store.ts";

export async function readSavedMarkdown(
    document: Plan | WorkRecord,
    print: boolean,
    noOpen: boolean,
    readAttachment?: SavedMarkdownOptions["readAttachment"],
): Promise<void> {
    if (print) {
        stdout.write(document.body);
        return;
    }
    const [{ startSavedMarkdownReadSurface }, { NO_OPEN_BROWSER_PORT, SYSTEM_BROWSER_PORT }] = await Promise.all([
        import("@runwield/browser-review/saved-markdown"),
        import("@runwield/resources/browser"),
    ]);
    const server = await startSavedMarkdownReadSurface({
        markdown: document.body,
        title: document.name,
        readAttachment,
        browser: noOpen ? NO_OPEN_BROWSER_PORT : SYSTEM_BROWSER_PORT,
    });
    const label = document.kind === "plan" ? "Plan" : "Work Record";
    console.log(`[RunWield] ${label} read-only view: ${server.url}`);
    if (!server.opened && !noOpen) {
        console.log(
            "[RunWield] Could not open your browser automatically. Open the URL above, then choose Close when finished.",
        );
    }
    try {
        await server.waitForDecision();
    } finally {
        await server.stop();
    }
}

export async function runPlansReadCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv, { boolean: ["stdout", "no-open"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length !== 1 || (parsed.stdout && parsed["no-open"])) {
        throw new Error("Usage: wld plans read <plan-name-or-id> [--stdout | --no-open]");
    }
    const target = String(parsed._[0]);
    const store = await inspectLocalPlanStore();
    if (!store) throw new Error(`Plan not found: ${target}. No saved Project for this folder.`);
    const { plans } = store;
    const ref = target.startsWith("archived/") ? archivedEntry(await plans.list(true), target).id : target;
    const plan = await plans.get(ref);
    await readSavedMarkdown(plan, Boolean(parsed.stdout), Boolean(parsed["no-open"]), (digest) =>
        plans.attachment(plan.id, digest),
    );
}
