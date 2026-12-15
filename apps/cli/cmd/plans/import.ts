import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { getCwd } from "@runwield/resources/home";
import { printCommandHelp } from "../help/index.ts";
import { openLocalProject, parseStoreArgs } from "./local-store.ts";

interface ImportSource {
    path: string;
    archived: boolean;
}

async function findMarkdown(path: string, archived: boolean, includeArchived: boolean): Promise<ImportSource[]> {
    const sources: ImportSource[] = [];
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
        const source = join(path, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
            const childArchived = archived || entry.name.toLowerCase() === "archived";
            if (!childArchived || includeArchived)
                sources.push(...(await findMarkdown(source, childArchived, includeArchived)));
        } else if (entry.isFile() && extname(source).toLowerCase() === ".md") {
            sources.push({ path: source, archived });
        }
    }
    return sources;
}

function sourceKey(projectRoot: string, path: string) {
    const source = relative(projectRoot, path);
    if (isAbsolute(source) || source === ".." || source.startsWith(`..${sep}`)) {
        return `external:${createHash("sha256").update(path).digest("hex")}`;
    }
    return `project:${source.split(sep).join("/")}`;
}

export async function runPlansImportCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv, { boolean: ["include-archived"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length !== 1) throw new Error("Usage: wld plans import <file-or-folder> [--include-archived]");
    const path = await realpath(resolve(getCwd(), String(parsed._[0])));
    const archived = path
        .split(sep)
        .slice(0, -1)
        .some((name) => name.toLowerCase() === "archived");
    const selection = await stat(path);
    const archivedFolder = archived || basename(path).toLowerCase() === "archived";
    const sources = selection.isDirectory()
        ? await findMarkdown(path, archivedFolder, Boolean(parsed["include-archived"]) || archivedFolder)
        : selection.isFile() && extname(path).toLowerCase() === ".md"
          ? [{ path, archived }]
          : [];
    if (!sources.length) throw new Error(`No Markdown Plans found in ${path}.`);
    const project = await openLocalProject();
    const { plans } = openPlanStore(project);
    const [active, archive] = await Promise.all([plans.list(), plans.list(true)]);
    const existing = new Set([...active, ...archive].map(({ id }) => id));
    for (const source of sources) {
        const plan = await plans.import({
            name: basename(source.path, extname(source.path)),
            body: await readFile(source.path, "utf8"),
            sourceKey: sourceKey(project.root, source.path),
            archived: source.archived,
        });
        const action = existing.has(plan.id) ? "Already imported" : "Imported";
        console.log(`[RunWield] ${action} Plan ${plan.name} (${plan.id}).`);
        existing.add(plan.id);
    }
}
