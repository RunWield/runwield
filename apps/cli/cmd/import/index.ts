import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { stdin } from "node:process";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { openNativeFileLock } from "@runwield/resources/fs";
import { shellPlanStoreConfigured } from "@runwield/resources/personal";
import { printCommandHelp } from "../help/index.ts";
import { openLocalProject, parseStoreArgs, readAnswer } from "../plans/local-store.ts";
import { findMarkdown, importPlanSources } from "../plans/import.ts";
import { prepareMemories } from "./memories.ts";
import { markImportNotice } from "./notice.ts";
import { importRecords, readRepositoryRecords } from "./records.ts";

async function directory(path: string) {
    try {
        if ((await lstat(path)).isDirectory()) return true;
        throw new Error(`Expected a directory at ${path}.`);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

export async function runImportCommand(argv: string[]): Promise<void> {
    const args = parseStoreArgs(argv, { boolean: ["dry-run", "yes", "skip-memories"], string: ["memory-source"] });
    if (args.help) {
        printCommandHelp("import");
        return;
    }
    const dryRun = args["dry-run"];
    const source = args["memory-source"];
    if (args._.length || (dryRun && args.yes) || (source !== undefined && (!source || args["skip-memories"])))
        throw new Error("Usage: wld import [--dry-run | --yes] [--memory-source <collection> | --skip-memories]");
    if (shellPlanStoreConfigured()) throw new Error("Run wld import on the machine that owns the saved Project.");

    const root = projects.primaryRoot(getCwd());
    const docs = join(root, "docs");
    const plansPath = join(docs, "plans");
    const recordsPath = join(docs, "work-records");
    const hasDocs = await directory(docs);
    const plans = hasDocs && (await directory(plansPath)) ? await findMarkdown(plansPath, false, true) : [];
    const records = hasDocs && (await directory(recordsPath)) ? await readRepositoryRecords(recordsPath) : [];
    const name = source ?? (basename(root) === "global" ? "default" : basename(root));
    const project = dryRun ? projects.inspect(root) : await openLocalProject();
    // Serialize the export, duplicate check and append across linked worktrees.
    const lock = !dryRun && project ? openNativeFileLock(join(project.path, "import-0.16.lock")) : undefined;
    try {
        if (lock && !lock.tryLockSync(true)) throw new Error("Another import is running for this Project.");
        console.log(`[RunWield] Import from ${root} into Project ${project?.id ?? "(new)"}`);
        console.log(`  docs/plans: ${plans.length} Markdown files including archives. Plans start as drafts.`);
        console.log(`  docs/work-records: ${records.length} Work Records.`);
        const memories = args["skip-memories"]
            ? undefined
            : await prepareMemories(name, project?.id, source !== undefined);
        if (!args["skip-memories"]) {
            const count = memories?.count ?? 0;
            console.log(
                `  Mnemoteca: ${count} new ${count === 1 ? "memory" : "memories"} from ${JSON.stringify(name)}.`,
            );
            if (count) console.log("Check that this collection belongs to this Project.");
            else if (!memories) console.log("If you renamed the folder, use --memory-source <old-folder-name>.");
        }
        if (!plans.length && !records.length && !memories?.count) {
            console.log("[RunWield] Nothing to import.");
            return;
        }
        if (dryRun || !project) return;
        console.log(
            "Finish pending work with the old wld first. The import keeps the originals and cannot resume execution.",
        );
        if (!args.yes) {
            if (!stdin.isTTY) throw new Error("Run wld import --yes to confirm, or --dry-run to preview.");
            const answer = await readAnswer("Import into this Project? [y/N]");
            if (answer !== "y" && answer !== "yes") return;
        }
        if (plans.length) await importPlanSources(project, plans, "upgrade");
        if (records.length) await importRecords(openPlanStore(project), records);
        if (memories?.count) {
            await memories.copy(project.id);
            console.log(`[RunWield] Memories: ${memories.count} imported and verified.`);
        }
        await markImportNotice(project);
        console.log("[RunWield] Import complete. Check wld plans, wld plans list --archived and wld wr list --all.");
    } finally {
        lock?.close();
    }
}
