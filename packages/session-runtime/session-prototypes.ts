import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PrototypeListItem, PrototypeRevision, PrototypeScreen, PrototypeState } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { assertContainedPath, atomicWriteTextFile } from "@runwield/resources/fs";
import { bundleDir } from "@runwield/session-files";
import { projectSessionDirectory } from "./persistence/file-session-storage.ts";

const MAX_PROTOTYPE_BYTES = 8 * 1024 * 1024;
const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const INIT_HOOK_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$.]{0,63}$/;
const MANIFEST_FILE = "manifest.json";

export interface SessionPrototypeRef {
    sessionId: string;
    prototypeId: string;
    revisionId: string;
}

export interface SessionPrototypeEntry {
    prototypeId: string;
    title: string;
    retiredAt?: string;
    revisions: PrototypeRevision[];
}

export interface SessionPrototypesManifest {
    version: 1;
    items: SessionPrototypeEntry[];
}

export interface SubmitSessionPrototypeInput {
    prototypeId: string;
    title: string;
    html: string;
    screens?: PrototypeScreen[];
    states?: PrototypeState[];
    initHook?: string;
}

export interface SubmitSessionPrototypeResult {
    ref: SessionPrototypeRef;
    revision: PrototypeRevision;
    deduplicated: boolean;
}

export interface ReadSessionPrototypeResult {
    ref: SessionPrototypeRef;
    title: string;
    revision: PrototypeRevision;
    html: string;
    retiredAt?: string;
}

export interface SessionPrototypeArtifactData {
    sessionId: string;
    item: PrototypeListItem;
    revision: PrototypeRevision;
    html: string;
}

function checkedSafeId(value: string, label: string): string {
    const trimmed = value.trim();
    if (!SAFE_ID_PATTERN.test(trimmed) || trimmed.includes("..")) {
        throw new Error(`Invalid ${label}: "${value}".`);
    }
    return trimmed;
}

function isNonEmptyString(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function normalizePrototypeItems(
    items: ReadonlyArray<{ id: string; label: string }>,
    kind: "screen" | "state",
): Array<{ id: string; label: string }> {
    const seen = new Set<string>();
    const normalized: Array<{ id: string; label: string }> = [];
    for (const item of items) {
        if (!item || typeof item.id !== "string" || !SAFE_ID_PATTERN.test(item.id) || item.id.includes("..")) {
            throw new Error(`Invalid prototype ${kind} id: "${item?.id ?? ""}".`);
        }
        const label = typeof item.label === "string" ? item.label.trim() : "";
        if (!label) throw new Error(`Prototype ${kind} "${item.id}" label must not be empty.`);
        if (seen.has(item.id)) throw new Error(`Duplicate prototype ${kind} id: "${item.id}".`);
        seen.add(item.id);
        normalized.push({ id: item.id, label });
    }
    return normalized;
}

function manifestKey(manifest: {
    title: string;
    screens: PrototypeScreen[];
    states: PrototypeState[];
    initHook?: string;
}): string {
    return JSON.stringify({
        title: manifest.title,
        screens: manifest.screens,
        states: manifest.states,
        initHook: manifest.initHook ?? null,
    });
}

function validateSessionPrototypesManifest(raw: SessionPrototypesManifest): SessionPrototypesManifest {
    if (!raw || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.items)) {
        throw new Error("Malformed Session prototypes manifest.");
    }
    const seenProtoIds = new Set<string>();
    for (const entry of raw.items) {
        if (
            !entry ||
            !SAFE_ID_PATTERN.test(entry.prototypeId) ||
            entry.prototypeId.includes("..") ||
            !isNonEmptyString(entry.title)
        ) {
            throw new Error("Malformed Session prototypes manifest: invalid entry.");
        }
        if (seenProtoIds.has(entry.prototypeId)) {
            throw new Error(`Malformed Session prototypes manifest: duplicate prototypeId "${entry.prototypeId}".`);
        }
        seenProtoIds.add(entry.prototypeId);
        if (entry.retiredAt !== undefined && !isNonEmptyString(entry.retiredAt)) {
            throw new Error("Malformed Session prototypes manifest: invalid retiredAt.");
        }
        if (!Array.isArray(entry.revisions) || entry.revisions.length === 0) {
            throw new Error(`Malformed Session prototypes manifest: "${entry.prototypeId}" must have revisions.`);
        }
        const seenRevIds = new Set<string>();
        for (const rev of entry.revisions) {
            if (
                !rev ||
                !SAFE_ID_PATTERN.test(rev.revisionId) ||
                rev.revisionId.includes("..") ||
                !isNonEmptyString(rev.title) ||
                !/^[a-f0-9]{64}$/.test(rev.digest) ||
                !isNonEmptyString(rev.submittedAt)
            ) {
                throw new Error(`Malformed Session prototypes manifest: invalid revision in "${entry.prototypeId}".`);
            }
            if (seenRevIds.has(rev.revisionId)) {
                throw new Error(
                    `Malformed Session prototypes manifest: duplicate revisionId "${rev.revisionId}" in "${entry.prototypeId}".`,
                );
            }
            seenRevIds.add(rev.revisionId);
            if (!Array.isArray(rev.screens) || !Array.isArray(rev.states)) {
                throw new Error(
                    `Malformed Session prototypes manifest: invalid screens/states in "${entry.prototypeId}".`,
                );
            }
        }
    }
    return raw;
}

function prototypesRoot(project: Project, runwieldSessionId: string): string {
    const safeSessionId = checkedSafeId(runwieldSessionId, "Session ID");
    const sessionDir = projectSessionDirectory(project);
    return join(bundleDir(sessionDir, safeSessionId), "prototypes");
}

async function readManifest(root: string): Promise<SessionPrototypesManifest> {
    const path = join(root, MANIFEST_FILE);
    await assertContainedPath(root, path);
    try {
        const text = await readFile(path, "utf8");
        const parsed: SessionPrototypesManifest = JSON.parse(text);
        return validateSessionPrototypesManifest(parsed);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return { version: 1, items: [] };
        }
        throw error;
    }
}

async function writeManifest(root: string, manifest: SessionPrototypesManifest): Promise<void> {
    await mkdir(root, { recursive: true });
    const path = join(root, MANIFEST_FILE);
    await assertContainedPath(root, path);
    await atomicWriteTextFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function toListItem(entry: SessionPrototypeEntry): PrototypeListItem {
    return {
        prototypeId: entry.prototypeId,
        title: entry.title,
        ...(entry.retiredAt ? { retiredAt: entry.retiredAt } : {}),
        latestRevision: entry.revisions[entry.revisions.length - 1],
        revisions: [...entry.revisions],
    };
}

export async function submitSessionPrototype(
    project: Project,
    runwieldSessionId: string,
    input: SubmitSessionPrototypeInput,
): Promise<SubmitSessionPrototypeResult> {
    const prototypeId = checkedSafeId(input.prototypeId, "prototype ID");
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) throw new Error("Prototype title must not be empty.");
    if (typeof input.html !== "string" || !input.html.trim()) {
        throw new Error("Prototype HTML must not be empty.");
    }
    if (Buffer.byteLength(input.html, "utf8") > MAX_PROTOTYPE_BYTES) {
        throw new Error(`Prototype HTML exceeds ${MAX_PROTOTYPE_BYTES} bytes.`);
    }
    const screens = normalizePrototypeItems(input.screens ?? [], "screen");
    const states = normalizePrototypeItems(input.states ?? [], "state");
    const initHook = input.initHook !== undefined ? input.initHook.trim() : undefined;
    if (initHook !== undefined && !INIT_HOOK_PATTERN.test(initHook)) {
        throw new Error(`Invalid prototype initHook: "${initHook}".`);
    }
    const digest = createHash("sha256").update(input.html, "utf8").digest("hex");
    const targetManifest = manifestKey({ title, screens, states, initHook });
    const root = prototypesRoot(project, runwieldSessionId);
    const manifest = await readManifest(root);
    const existingEntry = manifest.items.find((item) => item.prototypeId === prototypeId);
    const matchingRevision = existingEntry?.revisions.find(
        (rev) => rev.digest === digest && manifestKey(rev) === targetManifest,
    );
    if (matchingRevision && existingEntry) {
        if (existingEntry.retiredAt) {
            const updatedItems = manifest.items.map((item) =>
                item.prototypeId === prototypeId
                    ? { prototypeId: item.prototypeId, title: item.title, revisions: item.revisions }
                    : item,
            );
            await writeManifest(root, { version: 1, items: updatedItems });
        }
        return {
            ref: { sessionId: runwieldSessionId, prototypeId, revisionId: matchingRevision.revisionId },
            revision: matchingRevision,
            deduplicated: true,
        };
    }
    const usedRevisionIds = new Set(existingEntry?.revisions.map((rev) => rev.revisionId) ?? []);
    let nextNumber = (existingEntry?.revisions.length ?? 0) + 1;
    let revisionId = `rev-${nextNumber}`;
    while (usedRevisionIds.has(revisionId)) {
        nextNumber += 1;
        revisionId = `rev-${nextNumber}`;
    }
    const protoDir = join(root, prototypeId);
    await assertContainedPath(root, protoDir);
    await mkdir(protoDir, { recursive: true });
    const htmlPath = join(protoDir, `${revisionId}.html`);
    await assertContainedPath(root, htmlPath);
    await atomicWriteTextFile(htmlPath, input.html);

    const newRevision: PrototypeRevision = {
        revisionId,
        title,
        screens,
        states,
        ...(initHook ? { initHook } : {}),
        digest,
        submittedAt: new Date().toISOString(),
    };
    const updatedEntry: SessionPrototypeEntry = existingEntry
        ? { prototypeId, title, revisions: [...existingEntry.revisions, newRevision] }
        : { prototypeId, title, revisions: [newRevision] };
    const updatedItems = existingEntry
        ? manifest.items.map((item) => (item.prototypeId === prototypeId ? updatedEntry : item))
        : [...manifest.items, updatedEntry];
    await writeManifest(root, { version: 1, items: updatedItems });
    return {
        ref: { sessionId: runwieldSessionId, prototypeId, revisionId },
        revision: newRevision,
        deduplicated: false,
    };
}

export async function listSessionPrototypes(
    project: Project,
    runwieldSessionId: string,
    options?: { includeRetired?: boolean },
): Promise<PrototypeListItem[]> {
    const root = prototypesRoot(project, runwieldSessionId);
    const manifest = await readManifest(root);
    return manifest.items.filter((item) => options?.includeRetired || !item.retiredAt).map(toListItem);
}

export async function readSessionPrototype(
    project: Project,
    ref: SessionPrototypeRef,
): Promise<ReadSessionPrototypeResult> {
    const prototypeId = checkedSafeId(ref.prototypeId, "prototype ID");
    const revisionId = checkedSafeId(ref.revisionId, "revision ID");
    const root = prototypesRoot(project, ref.sessionId);
    const manifest = await readManifest(root);
    const entry = manifest.items.find((item) => item.prototypeId === prototypeId);
    if (!entry) throw new Error(`Prototype "${prototypeId}" not found on Session "${ref.sessionId}".`);
    const revision = entry.revisions.find((rev) => rev.revisionId === revisionId);
    if (!revision) {
        throw new Error(`Prototype "${prototypeId}" revision "${revisionId}" not found on Session "${ref.sessionId}".`);
    }
    const htmlPath = join(root, prototypeId, `${revisionId}.html`);
    await assertContainedPath(root, htmlPath);
    const html = await readFile(htmlPath, "utf8");
    const actualDigest = createHash("sha256").update(html, "utf8").digest("hex");
    if (actualDigest !== revision.digest) {
        throw new Error(`Prototype "${prototypeId}" revision "${revisionId}" failed integrity check.`);
    }
    return {
        ref: { sessionId: ref.sessionId, prototypeId, revisionId },
        title: entry.title,
        revision,
        html,
        ...(entry.retiredAt ? { retiredAt: entry.retiredAt } : {}),
    };
}

export async function retireSessionPrototype(
    project: Project,
    runwieldSessionId: string,
    prototypeId: string,
): Promise<void> {
    const safePrototypeId = checkedSafeId(prototypeId, "prototype ID");
    const root = prototypesRoot(project, runwieldSessionId);
    const manifest = await readManifest(root);
    const entry = manifest.items.find((item) => item.prototypeId === safePrototypeId);
    if (!entry) throw new Error(`Prototype "${safePrototypeId}" not found on Session "${runwieldSessionId}".`);
    if (entry.retiredAt) return;
    const retiredAt = new Date().toISOString();
    const updatedItems = manifest.items.map((item) =>
        item.prototypeId === safePrototypeId ? { ...item, retiredAt } : item,
    );
    await writeManifest(root, { version: 1, items: updatedItems });
}

export async function readSessionPrototypeForArtifact(
    project: Project,
    runwieldSessionId: string,
    prototypeId: string,
    revisionId?: string,
): Promise<SessionPrototypeArtifactData> {
    const items = await listSessionPrototypes(project, runwieldSessionId, { includeRetired: true });
    const item = items.find((candidate) => candidate.prototypeId === prototypeId);
    if (!item) {
        throw new Error(`Prototype "${prototypeId}" not found on Session "${runwieldSessionId}".`);
    }
    const targetRevisionId = revisionId?.trim() || item.latestRevision.revisionId;
    const result = await readSessionPrototype(project, {
        sessionId: runwieldSessionId,
        prototypeId: item.prototypeId,
        revisionId: targetRevisionId,
    });
    return {
        sessionId: runwieldSessionId,
        item,
        revision: result.revision,
        html: result.html,
    };
}
