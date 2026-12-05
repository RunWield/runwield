import { projects } from "@runwield/projects";
import fs from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { withLocalProjectAction } from "../local-plan-owner.ts";
import { currentWorkRecordOwner, withWorkRecordMutation, withWorkRecordOwner } from "../work-record-files.ts";
import type { WorkRecordMnemotecaPort } from "../work-record-mnemoteca.ts";
import {
    listWorkRecords,
    restoreWorkRecordDocument,
    retainWorkRecordLocation,
    workRecordDigest,
} from "../work-record-store.ts";
import { documents } from "./documents.ts";
import { syncWorkRecordToIndex } from "./index-storage.ts";

/** The persisted identity and path for one selected file. */
export interface WorkRecordImportResult {
    recordId: string;
    path: string;
    /** Index write failure after the canonical record and its source location were saved. */
    indexWarning?: string;
}

/** Import explicitly selected Markdown into the personal owner for this checkout. */
export async function importWorkRecords(
    cwd: string,
    selection: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<WorkRecordImportResult[]> {
    const run = () => importInOwner(cwd, selection, mnemotecaPort);
    const owner = currentWorkRecordOwner();
    return owner ? await withWorkRecordOwner(cwd, owner, run) : await withLocalProjectAction(cwd, run);
}

async function importInOwner(
    cwd: string,
    selection: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<WorkRecordImportResult[]> {
    const owner = projects.home.current() ?? currentWorkRecordOwner();
    if (!owner) throw new Error("Work Record import requires explicit personal-store admission.");
    const checkout = projects.home.requireCheckout(owner);
    const selected = projects.checkout.inspect(cwd);
    if (
        selected.kind !== "existing" ||
        selected.identity.checkoutId !== checkout.checkoutId ||
        selected.identity.checkoutRoot !== checkout.checkoutRoot
    )
        throw new Error("Work Record import must use the admitted checkout.");
    const source = resolve(cwd, selection);
    // External inputs are provenance only. Never follow symlinks, including ancestor links.
    for (let cursor = source; ; cursor = resolve(cursor, "..")) {
        if ((await fs.lstat(cursor)).isSymbolicLink()) throw new Error(`Symbolic link in import path: ${cursor}`);
        if (resolve(cursor, "..") === cursor) break;
    }
    const stat = await fs.lstat(source);
    const paths = stat.isDirectory()
        ? (await fs.readdir(source))
              .filter((name) => name.endsWith(".md"))
              .sort()
              .map((name) => join(source, name))
        : [source];
    const results: WorkRecordImportResult[] = [];
    for (const path of paths) {
        try {
            const file = await fs.lstat(path);
            if (!file.isFile() || file.isSymbolicLink() || !path.endsWith(".md"))
                throw new Error("Expected a regular Markdown file.");
            const bytes = await fs.readFile(path);
            const markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            const parsed = documents.parse(markdown, { path, relativePath: basename(path) });
            const record = await withWorkRecordMutation(async () => {
                const existing = (await listWorkRecords(cwd)).filter(
                    (item) => item.attrs.recordId.toLowerCase() === parsed.attrs.recordId.toLowerCase(),
                );
                if (existing.length > 1 || (existing[0] && existing[0].markdown !== markdown))
                    throw new Error(
                        `Conflicting content for recordId ${parsed.attrs.recordId}; existing content preserved.`,
                    );
                const record =
                    existing[0] ||
                    (await restoreWorkRecordDocument(cwd, parsed.attrs, parsed.body, {
                        fileName: basename(path),
                        markdown,
                    }));
                const repoPath = relative(checkout.checkoutRoot, path).replaceAll("\\", "/");
                const contained = !isAbsolute(repoPath) && repoPath !== ".." && !repoPath.startsWith("../");
                await retainWorkRecordLocation(record.attrs.recordId, {
                    kind: "import",
                    sourcePath: path,
                    digest: workRecordDigest(markdown),
                    ...(contained ? { repositoryId: owner.repositoryId, repositoryPath: repoPath } : {}),
                });
                return record;
            });
            let indexWarning: string | undefined;
            try {
                await syncWorkRecordToIndex(cwd, record, { mnemotecaPort });
            } catch (error) {
                indexWarning = error instanceof Error ? error.message : String(error);
            }
            results.push({ recordId: record.attrs.recordId, path: record.path, indexWarning });
        } catch (error) {
            throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
    }
    return results;
}
