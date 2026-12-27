import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openPlanStore, type Entry } from "@runwield/plan-store";
import { projects, type Project } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { printCommandHelp } from "../help/index.ts";
import { openLocalProject, parseStoreArgs } from "./local-store.ts";

interface ImportSource {
    path: string;
    archived: boolean;
}

export async function findMarkdown(path: string, archived: boolean, includeArchived: boolean): Promise<ImportSource[]> {
    const sources: ImportSource[] = [];
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.toSorted(
        (left, right) =>
            Number(left.isDirectory()) - Number(right.isDirectory()) || left.name.localeCompare(right.name),
    )) {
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

function projectPath(projectRoot: string, path: string) {
    const source = relative(projectRoot, path);
    if (isAbsolute(source) || source === ".." || source.startsWith(`..${sep}`)) return undefined;
    return source;
}

function sourceKey(projectRoot: string, path: string) {
    const source = projectPath(projectRoot, path);
    if (source === undefined) {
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
    if (parsed._.length > 1) throw new Error("Usage: wld plans import [file-or-folder] [--include-archived]");
    const root = projects.primaryRoot(getCwd());
    const selected = parsed._[0];
    const sourcePath = selected === undefined ? join(root, "docs", "plans") : resolve(getCwd(), String(selected));
    const path = await realpath(sourcePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT")
            throw new Error(
                `No Plans found at ${sourcePath}. Use wld plans import <file-or-folder> to choose another location.`,
            );
        throw error;
    });
    const selection = await stat(path);
    const archivePath = selection.isDirectory() ? relative(root, path) : (projectPath(root, dirname(path)) ?? "");
    const archived = archivePath.split(sep).some((name) => name.toLowerCase() === "archived");
    const sources = selection.isDirectory()
        ? await findMarkdown(path, archived, Boolean(parsed["include-archived"]) || archived)
        : selection.isFile() && extname(path).toLowerCase() === ".md"
          ? [{ path, archived }]
          : [];
    if (!sources.length) {
        const hint = parsed["include-archived"] ? "" : " Use --include-archived to include archived Plans.";
        throw new Error(`No Markdown Plans found in ${path}.${hint}`);
    }
    const project = await openLocalProject();
    if (selected === undefined) {
        console.log(
            "[RunWield] Import copies Markdown as drafts. Finish pending work with the old wld. Import does not resume execution or restore approval.",
        );
    }
    await importPlanSources(project, sources, selection.isFile() ? "file" : "folder");
}

export async function importPlanSources(
    project: Project,
    sources: ImportSource[],
    mode: "file" | "folder" | "upgrade",
) {
    const { plans } = openPlanStore(project);
    const [active, archive] = await Promise.all([plans.list(), plans.list(true)]);
    const existing = new Set([...active, ...archive].map(({ id }) => id));
    const parents = new Map<string, Entry>();
    let imported = 0;
    let kept = 0;
    for (const source of sources) {
        const folder = dirname(source.path);
        const parent = parents.get(folder);
        const name = basename(source.path, extname(source.path));
        if (parent && name === "manual-qa") {
            console.log(`[RunWield] Left the supporting checklist in ${source.path}.`);
            continue;
        }
        const body = await readFile(source.path, "utf8");
        // Only the family marker affects layout. Old status and approval fields are part of the imported text.
        const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1];
        const epic = !parent && header && /^classification:[ \t]*["']?PROJECT["']?[ \t]*$/im.test(header);
        const plan = await plans.import({
            name,
            body,
            parentId: parent?.id,
            type: epic ? "epic" : "change",
            sourceKey: sourceKey(project.root, source.path),
            archived: parent?.archived ?? source.archived,
        });
        if (plan.type === "epic" && name.toLowerCase() !== "archived") parents.set(join(folder, name), plan);
        if (parent && plan.parentId !== parent.id)
            console.log(
                `[RunWield] Kept the existing location of ${plan.name} (${plan.id}). It was previously imported separately.`,
            );
        const prior = existing.has(plan.id);
        if (prior) kept++;
        else imported++;
        if (mode !== "upgrade")
            console.log(`[RunWield] ${prior ? "Already imported" : "Imported"} Plan ${plan.name} (${plan.id}).`);
        if (mode === "file") {
            const command = plan.archived ? "plans read" : "load-plan";
            console.log(`Open with wld ${command} ${plan.id}`);
        }
        existing.add(plan.id);
    }
    if (mode === "upgrade") console.log(`[RunWield] Plans: ${imported} imported, ${kept} already saved.`);
}
