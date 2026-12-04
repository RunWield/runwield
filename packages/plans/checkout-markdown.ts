import { lstat, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { projects } from "@runwield/projects";
import { atomicWriteTextFile, type ContainedFileSnapshot } from "@runwield/resources/fs";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import {
    getPlanRevisionForText,
    parsePlanTextStrict,
    planDocumentMarkdown,
    PLANS_DIR_NAME,
    type PlanTextMalformed,
} from "./format.ts";
import { observePlanRevisions } from "./store-format.ts";
import { StalePlanWriteError } from "./store-errors.ts";

export type CheckoutReadIssue =
    | { kind: "not_found"; path: string }
    | { kind: "not_file"; path: string; message: string }
    | { kind: "unreadable"; path: string; error: Error };

type CheckoutMarkdown = { kind: "read"; markdown: string } | CheckoutReadIssue;
type CheckedSource = { kind: "loaded"; revision: string } | PlanTextMalformed | CheckoutReadIssue;

/** Read a regular checkout document and preserve the filesystem failure for its caller. */
export async function readCheckoutMarkdown(path: string): Promise<CheckoutMarkdown> {
    try {
        const stat = await lstat(path);
        if (!stat.isFile()) return { kind: "not_file", path, message: `Plan path is not a regular file: ${path}` };
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "not_found", path };
        return { kind: "unreadable", path, error: error instanceof Error ? error : new Error(String(error)) };
    }
    try {
        return { kind: "read", markdown: await readFile(path, "utf8") };
    } catch (error) {
        return { kind: "unreadable", path, error: error instanceof Error ? error : new Error(String(error)) };
    }
}

const writes = new Map<string, Awaited<ReturnType<typeof observePlanRevisions>>>();
const writeLimit = 512;

/** Rollback checks the exact bytes this process last wrote. Crash recovery uses the durable journal. */
export function getRecordedPlanWriteRevision(path: string): string | undefined {
    return writes.get(path)?.revision;
}

/** Identify an owned front matter edit when the user has separately changed the body. */
export function getRecordedPlanWriteFrontMatterRevision(path: string): string | undefined {
    return writes.get(path)?.frontMatterRevision;
}

/** Commit the generation already inspected under the store's lock and track it for rollback. */
export async function writeObservedCheckoutMarkdown(
    path: string,
    markdown: string,
    precondition?: { expectedRevision: string; current: CheckedSource },
    editTarget?: ContainedFileSnapshot,
): Promise<string> {
    if (precondition) {
        const { current, expectedRevision } = precondition;
        if (current.kind === "malformed") throw current.error;
        if (current.kind === "not_found") throw new Error(`Plan not found: ${path}`);
        if (current.kind === "not_file") throw new Error(current.message);
        if (current.kind === "unreadable") throw new Error(current.error.message || path);
        if (current.revision !== expectedRevision) throw new StalePlanWriteError(expectedRevision, current.revision);
    }
    const text = editTarget ? markdown : planDocumentMarkdown(markdown);
    await atomicWriteTextFile(path, text, editTarget);
    const revisions = await observePlanRevisions(text);
    writes.delete(path);
    writes.set(path, revisions);
    if (writes.size > writeLimit) {
        const oldest = writes.keys().next();
        if (!oldest.done) writes.delete(oldest.value);
    }
    const normalized = resolve(path).replaceAll("\\", "/");
    const marker = normalized.lastIndexOf(`/${PLANS_DIR_NAME}/`);
    if (marker >= 0) {
        const root = projects.checkout.primaryRoot(normalized.slice(0, marker));
        if (root) await requestWorkspaceSearchRefresh(root);
    }
    return revisions.revision;
}

/** Observe a retained document without accepting undecodable or changed bytes. */
export async function readExactRetainedPlanMarkdown(path: string): Promise<CheckoutMarkdown> {
    const source = await readCheckoutMarkdown(path);
    if (source.kind === "read" && !(await readFile(path)).equals(Buffer.from(source.markdown))) {
        throw new Error(`The saved Plan bytes changed or could not be decoded: ${path}`);
    }
    return source;
}

/** Replay a retained checkout write only while the proven original document is still present. */
export async function writeRetainedPlanMarkdown(
    path: string,
    markdown: string,
    expectedRevision: string,
): Promise<string> {
    return await writeExactRetainedPlanMarkdown(path, planDocumentMarkdown(markdown), expectedRevision);
}

/** Replace raw artifact bytes under the caller's lock without parsing them as Plan front matter. */
export async function writeExactCheckoutArtifact(path: string, markdown: string, expectedRevision: string) {
    return await writeExactCheckoutMarkdown(path, markdown, expectedRevision, false);
}

/** Restore proven checkout bytes without normalizing their retained metadata. */
export async function writeExactRetainedPlanMarkdown(
    path: string,
    markdown: string,
    expectedRevision: string,
): Promise<string> {
    return await writeExactCheckoutMarkdown(path, markdown, expectedRevision, true);
}

async function writeExactCheckoutMarkdown(
    path: string,
    markdown: string,
    expectedRevision: string,
    parsePlan: boolean,
) {
    const [parent, file] = await Promise.all([lstat(dirname(path), { bigint: true }), lstat(path, { bigint: true })]);
    const source = await readExactRetainedPlanMarkdown(path);
    const current =
        source.kind !== "read"
            ? source
            : parsePlan
              ? await parsePlanTextStrict(source.markdown, path)
              : { kind: "loaded" as const, revision: await getPlanRevisionForText(source.markdown) };
    return await writeObservedCheckoutMarkdown(path, markdown, { expectedRevision, current }, { parent, file });
}
