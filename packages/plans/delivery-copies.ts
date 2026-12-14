import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, opendir, readFile as fsReadFile, rm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import { mergeFrontMatterText, parsePlanFrontMatter } from "./format.ts";
import { documents, type WorkRecordResource } from "./work-records/documents.ts";

async function git(cwd: string, args: string[], stdinText?: string): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args, stdinText });
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}
/** Publication edits the checkout copies, never the personal Work Record owner. */
async function publicationRecordCopies(cwd: string) {
    const records = [];
    for await (const entry of await opendir(join(cwd, "docs/work-records"))) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const relativePath = `docs/work-records/${entry.name}`;
        const markdown = await fsReadFile(join(cwd, relativePath), "utf8");
        records.push({ ...documents.parse(markdown), markdown, relativePath });
    }
    return records;
}

async function sealedDocumentBytes(cwd: string, commit: string, path: string): Promise<Uint8Array | null> {
    const result = await captureForegroundProcess("git", { cwd, args: ["show", `${commit}:${path}`] });
    return result.success ? result.stdout : null;
}

async function sealedDocument(cwd: string, commit: string, path: string): Promise<string | null> {
    const bytes = await sealedDocumentBytes(cwd, commit, path);
    return bytes ? new TextDecoder().decode(bytes) : null;
}

/** Compare Git content, including the repository's configured clean filters and line endings. */
async function matchesGitDocument(
    cwd: string,
    path: string,
    actual: string | null,
    expected: string | null,
): Promise<boolean> {
    if (actual === expected) return true;
    if (actual === null || expected === null) return false;
    const hashes = await Promise.all(
        [actual, expected].map((text) => git(cwd, ["hash-object", `--path=${path}`, "--stdin"], text)),
    );
    return hashes[0] === hashes[1];
}

/** Match only the exact wrapper emitted by older publishers; never write this form. */
function legacyWrappedRecord(original: WorkRecordResource, sealedCommit: string, targetBranch?: string): string {
    if (original.attrs.status !== "pending_verification") {
        return documents.format({ ...original.attrs, status: "approved" }, original.body);
    }
    const body = [
        `# ${original.title}`,
        "",
        "## Summary",
        "",
        "Delivery metadata has been finalized for this validated change.",
        `Candidate containing the implementation and draft record: \`${sealedCommit}\`.`,
        ...(targetBranch ? [`Delivery destination: \`${targetBranch}\`.`] : []),
        "This record accompanies the delivery commit. The publication receipt confirms whether that commit reached its destination; this metadata alone does not prove a remote push or a merge into another branch.",
        "",
        "Validation scope is the configured workflow gate. See the delivery card's test results for the actual command output; no additional or full test suite is claimed here.",
        "",
        "## Historical pre-publication notes",
        "",
        "The recorder draft below is preserved verbatim as historical context. Its publication-pending and outstanding-validation statements describe the earlier snapshot, not the current delivery status. Implementation details, deviations and deferred work remain available here; consult the delivery evidence for final validation outcomes.",
        "",
        ...original.body.split("\n").map((line) => `> ${line}`),
    ].join("\n");
    return documents.format({ ...original.attrs, status: "approved" }, body);
}

/** Publication approves the sealed content without changing its prose. */
function finalizedRecord(original: WorkRecordResource): string {
    return documents.format({ ...original.attrs, status: "approved" }, original.body);
}

function matchesWorkRecordIdentity(
    record: WorkRecordResource,
    planId: string | undefined,
    recordId: string | undefined,
): boolean {
    return (
        record.attrs.recordId === recordId &&
        !!planId &&
        record.attrs.provenance?.sourcePlans?.includes(planId) === true
    );
}

/**
 * Called after the candidate has merged, before the target commit is published.
 * Exact sealed identities and bytes keep a retry from approving unrelated edits.
 * This writes documents only; the publication receipt owns runtime completion.
 */
export async function finalizePublicationLifecycle(
    cwd: string,
    planName: string,
    sealedCommit: string,
    allowedPlanPaths: string[] = [`docs/plans/${planName}.md`],
    targetBranch?: string,
): Promise<string[]> {
    const firstPath = `docs/plans/${planName}.md`;
    const first = await sealedDocument(cwd, sealedCommit, firstPath);
    // The publisher is also used for Git-only delivery without a Plan document.
    if (!first) return [];
    const source = parsePlanFrontMatter(first).attrs;
    const paths = [firstPath];
    const attestedParents = new Set<string>();
    if (source.parentPlan && allowedPlanPaths.includes(`docs/plans/${source.parentPlan}.md`)) {
        const parentPath = `docs/plans/${source.parentPlan}.md`;
        const parent = await sealedDocument(cwd, sealedCommit, parentPath);
        if (parent) {
            const attrs = parsePlanFrontMatter(parent).attrs;
            if (attrs.status === "reviewed" && attrs.epicCompletionMode === "done_enough") paths.push(parentPath);
        }
    }
    if (source.parentPlan) {
        const parentPath = `docs/plans/${source.parentPlan}.md`;
        const parent = await sealedDocument(cwd, sealedCommit, parentPath);
        if (parent) {
            const attrs = parsePlanFrontMatter(parent).attrs;
            if (attrs.status === "user_verified" && attrs.workRecord?.status === "generated") {
                paths.push(parentPath);
                attestedParents.add(parentPath);
            }
        }
    }
    const writes = new Map<string, string>();
    for (const path of paths) {
        const sealed = await sealedDocument(cwd, sealedCommit, path);
        if (!sealed) throw new Error(`Missing sealed Plan: ${path}`);
        const expected = parsePlanFrontMatter(sealed).attrs;
        const current = await fsReadFile(join(cwd, path), "utf8");
        const attrs = parsePlanFrontMatter(current).attrs;
        if (attrs.planId !== expected.planId) throw new Error(`Plan identity changed during publication: ${path}`);
        if (
            attestedParents.has(path)
                ? attrs.status !== "user_verified"
                : !["reviewed", "validated", "verified"].includes(attrs.status)
        ) {
            throw new Error(`Cannot finalize publication of ${path} at ${attrs.status}.`);
        }
        if (!attestedParents.has(path) && attrs.status !== "verified") {
            writes.set(path, mergeFrontMatterText(current, { status: "verified" }));
        }
        const recordPath = expected.workRecord?.path;
        if (!recordPath || expected.workRecord?.status !== "generated") continue;
        if (!/^docs\/work-records\/[^/]+\.md$/.test(recordPath)) {
            throw new Error("Invalid publication Work Record path.");
        }
        const recordText = await fsReadFile(join(cwd, recordPath), "utf8");
        const record = documents.parse(recordText);
        if (
            record.attrs.recordId !== expected.workRecord.recordId ||
            !record.attrs.provenance?.sourcePlans?.includes(expected.planId || "")
        ) {
            throw new Error(`Work Record identity changed during publication: ${recordPath}`);
        }
        const sealedRecord = await sealedDocument(cwd, sealedCommit, recordPath);
        if (!sealedRecord) throw new Error(`Work Record is absent from the sealed candidate: ${recordPath}`);
        const original = documents.parse(sealedRecord);
        const approved = finalizedRecord(original);
        const legacyWrapped = await matchesGitDocument(
            cwd,
            recordPath,
            recordText,
            legacyWrappedRecord(original, sealedCommit, targetBranch),
        );
        if (
            !(await matchesGitDocument(cwd, recordPath, recordText, sealedRecord)) &&
            !(await matchesGitDocument(cwd, recordPath, recordText, approved)) &&
            !legacyWrapped
        ) {
            throw new Error(`Work Record changed outside its sealed publication: ${recordPath}`);
        }
        if (!legacyWrapped && !(await matchesGitDocument(cwd, recordPath, recordText, approved))) {
            writes.set(recordPath, approved);
        }
        const predecessorIds =
            typeof record.attrs.supersedes === "string" ? [record.attrs.supersedes] : record.attrs.supersedes || [];
        if (predecessorIds.length) {
            const records = await publicationRecordCopies(cwd);
            for (const id of predecessorIds) {
                const predecessor = records.find(
                    (candidate) => candidate.attrs.recordId.toLowerCase() === id.toLowerCase(),
                );
                if (
                    !predecessor ||
                    (predecessor.attrs.supersededBy && predecessor.attrs.supersededBy !== record.attrs.recordId)
                ) {
                    throw new Error(`Supersession changed during publication: ${id}`);
                }
                const text = documents.format(
                    {
                        ...predecessor.attrs,
                        status: "superseded",
                        supersededBy: record.attrs.recordId,
                    },
                    predecessor.body,
                );
                if (!(await matchesGitDocument(cwd, predecessor.relativePath, predecessor.markdown, text))) {
                    writes.set(predecessor.relativePath, text);
                }
            }
        }
    }
    // Validate the complete scope before any filesystem mutation.
    for (const [path, text] of writes) await fsWriteFile(join(cwd, path), text);
    return [...writes.keys()];
}

async function matchesCleanedWorkRecord(
    cwd: string,
    gitRoot: string,
    commit: string,
    path: string,
    expectedForms: string[],
): Promise<boolean> {
    const blob = await captureForegroundProcess("git", {
        cwd: gitRoot,
        args: ["rev-parse", "--verify", `${commit}:${path}`],
    });
    if (!blob.success) return false;
    const oid = new TextDecoder().decode(blob.stdout).trim();
    // Remote evidence stays in the inspection repository. Run the clean
    // filter in the project checkout so its config and relative commands work.
    const env =
        cwd === gitRoot
            ? undefined
            : {
                  GIT_OBJECT_DIRECTORY: await git(gitRoot, [
                      "rev-parse",
                      "--path-format=absolute",
                      "--git-path",
                      "objects",
                  ]),
                  GIT_NO_REPLACE_OBJECTS: "1",
                  GIT_NO_LAZY_FETCH: "1",
              };
    // Apply the target tree's attributes only to the expected worktree bytes.
    // A second clean pass over the committed blob could hide an unexpected change.
    for (const stdinText of expectedForms) {
        const result = await captureForegroundProcess("git", {
            cwd,
            args: [`--attr-source=${commit}`, "hash-object", `--path=${path}`, "--stdin"],
            env,
            stdinText,
        });
        if (result.code === 129)
            return matchesWorkRecordWithHistoricalAttributes(cwd, gitRoot, commit, path, oid, expectedForms);
        if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
        if (new TextDecoder().decode(result.stdout).trim() === oid) return true;
    }
    return false;
}

/** Older Git reads only live attributes. Recreate the target's attribute files without checking out its files. */
async function matchesWorkRecordWithHistoricalAttributes(
    cwd: string,
    gitRoot: string,
    commit: string,
    path: string,
    oid: string,
    expectedForms: string[],
): Promise<boolean> {
    const temporary = await mkdtemp(join(tmpdir(), "runwield-publication-attributes-"));
    try {
        const format = await git(gitRoot, ["rev-parse", "--show-object-format"]);
        await git(temporary, ["init", "--quiet", "--template=", `--object-format=${format}`]);
        const attributePaths = [".gitattributes", "docs/.gitattributes", "docs/work-records/.gitattributes"];
        const attributeEntries = await git(gitRoot, ["ls-tree", commit, "--", ...attributePaths]);
        for (const entry of attributeEntries.split("\n")) {
            const attributePath = entry.split("\t")[1];
            if (!entry.startsWith("100") || !attributePaths.includes(attributePath)) continue;
            const bytes = await sealedDocumentBytes(gitRoot, commit, attributePath);
            if (!bytes) throw new Error(`Cannot read publication attributes: ${attributePath}`);
            await mkdir(join(temporary, dirname(attributePath)), { recursive: true });
            await fsWriteFile(join(temporary, attributePath), bytes);
        }
        const localAttributes = await git(cwd, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/attributes",
        ]);
        const localBytes = await fsReadFile(localAttributes).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        });
        if (localBytes) {
            await mkdir(join(temporary, ".git", "info"), { recursive: true });
            await fsWriteFile(join(temporary, ".git", "info", "attributes"), localBytes);
        }
        const config = await captureForegroundProcess("git", {
            cwd,
            args: [
                "config",
                "--null",
                "--get-regexp",
                "^(filter\\..*\\.(clean|process|required)|core\\.(autocrlf|eol|safecrlf|checkroundtripencoding))$",
            ],
        });
        if (!config.success && config.code !== 1) throw new Error(new TextDecoder().decode(config.stderr));
        const args: string[] = [];
        for (const entry of new TextDecoder().decode(config.stdout).split("\0").filter(Boolean)) {
            const separator = entry.indexOf("\n");
            const key = separator < 0 ? entry : entry.slice(0, separator);
            let value = separator < 0 ? "true" : entry.slice(separator + 1);
            if (value && /^filter\..*\.(clean|process)$/.test(key)) {
                // Only commands configured in the project can run. Their
                // relative paths must resolve in that checkout, never here.
                value = `cd -- "$RUNWIELD_PUBLICATION_FILTER_CWD" && ${value}`;
            }
            args.push("-c", `${key}=${value}`);
        }
        const globalAttributes = await captureForegroundProcess("git", {
            cwd,
            args: ["config", "--path", "--get", "core.attributesFile"],
        });
        if (globalAttributes.success) {
            const attributeFile = new TextDecoder().decode(globalAttributes.stdout).trimEnd();
            args.push("-c", `core.attributesFile=${attributeFile ? resolve(cwd, attributeFile) : attributeFile}`);
        } else if (globalAttributes.code !== 1) {
            throw new Error(new TextDecoder().decode(globalAttributes.stderr));
        }
        for (const stdinText of expectedForms) {
            const result = await captureForegroundProcess("git", {
                cwd: temporary,
                args: [...args, "hash-object", `--path=${path}`, "--stdin"],
                env: { RUNWIELD_PUBLICATION_FILTER_CWD: cwd },
                stdinText,
            });
            if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
            if (new TextDecoder().decode(result.stdout).trim() === oid) return true;
        }
        return false;
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

/** Recovery must see the finalized Plan in the commit, not only candidate ancestry. */
export async function hasFinalizedPublicationLifecycle(
    cwd: string,
    commit: string,
    planName: string,
    planId: string,
    sealedCommit?: string,
    planPaths: string[] = [`docs/plans/${planName}.md`],
    targetBranch?: string,
    gitRoot = cwd,
): Promise<boolean> {
    const text = await sealedDocument(gitRoot, commit, `docs/plans/${planName}.md`);
    if (!text) return false;
    const attrs = parsePlanFrontMatter(text).attrs;
    if (attrs.planId !== planId || attrs.status !== "verified") return false;
    if (!sealedCommit) return true;
    for (const path of planPaths) {
        const sourceText = await sealedDocument(gitRoot, sealedCommit, path);
        const targetText = await sealedDocument(gitRoot, commit, path);
        if (!sourceText || !targetText) return false;
        const source = parsePlanFrontMatter(sourceText).attrs;
        const target = parsePlanFrontMatter(targetText).attrs;
        if (source.planId !== target.planId || target.status !== "verified") return false;
        if (source.workRecord?.status === "generated" && source.workRecord.path) {
            const recordPath = source.workRecord.path;
            if (!/^docs\/work-records\/[^/]+\.md$/.test(recordPath)) return false;
            const originalText = await sealedDocument(gitRoot, sealedCommit, recordPath);
            const committedBytes = await sealedDocumentBytes(gitRoot, commit, recordPath);
            if (!originalText || !committedBytes) return false;
            const original = documents.parse(originalText);
            const recordId = source.workRecord.recordId;
            if (!matchesWorkRecordIdentity(original, source.planId, recordId)) return false;
            // Both historical wrapper publication and status-only approval remain valid proof.
            const expectedForms = [
                finalizedRecord(original),
                legacyWrappedRecord(original, sealedCommit, targetBranch),
            ];
            if (
                !expectedForms.some((text) => Buffer.from(text).equals(committedBytes)) &&
                !(await matchesCleanedWorkRecord(cwd, gitRoot, commit, recordPath, expectedForms))
            ) {
                return false;
            }
            const record = documents.parse(new TextDecoder().decode(committedBytes));
            if (record.attrs.status !== "approved" || !matchesWorkRecordIdentity(record, source.planId, recordId)) {
                return false;
            }
        }
    }
    return true;
}

/** Check the complete metadata scope before moving a ref or restoring any files. */
export async function checkLocalPublicationMetadata(
    cwd: string,
    beforeRef: string,
    afterRef: string,
): Promise<string[]> {
    const paths = (await git(cwd, ["diff", "--name-only", "-z", beforeRef, afterRef, "--"]))
        .split("\0")
        .filter(Boolean);
    const blockingPaths: string[] = [];
    for (const path of paths) {
        if (!/^docs\/(plans|work-records)\/.+\.md$/.test(path)) throw new Error("Unexpected delivery metadata path.");
        const before = await sealedDocument(cwd, beforeRef, path);
        const after = await sealedDocument(cwd, afterRef, path);
        const disk = await fsReadFile(join(cwd, path), "utf8").catch(() => null);
        const index = await sealedDocument(cwd, "", path);
        if (
            (!(await matchesGitDocument(cwd, path, disk, before)) &&
                !(await matchesGitDocument(cwd, path, disk, after))) ||
            (index !== before && index !== after)
        ) {
            blockingPaths.push(path);
        }
    }
    if (blockingPaths.length) {
        throw Object.assign(new Error(`Preserved edited delivery metadata: ${blockingPaths.join(", ")}`), {
            mergeFailureKind: "primary_checkout_dirty",
            blockingPaths,
        });
    }
    return paths;
}

/** Restore only exact old/new bytes after a metadata ref update interrupted the checkout refresh. */
export async function readPublishedWorkRecordIndex(
    projectRoot: string,
    gitRoot: string,
    commit: string,
    planPaths: string[],
    sourcePlanCommit = commit,
) {
    const planKinds = new Map<string, string>();
    const records: WorkRecordResource[] = [];
    const linkedIds = new Set<string>();
    for (const path of planPaths) {
        // The original delivery owns these record identities even if its Plan
        // was renamed, removed, or linked to a newer record on the target.
        const text = await sealedDocument(gitRoot, sourcePlanCommit, path);
        if (!text) continue;
        const source = parsePlanFrontMatter(text).attrs;
        if (source.planId && source.classification) planKinds.set(source.planId, source.classification);
        if (source.workRecord?.status === "generated" && source.workRecord.recordId) {
            linkedIds.add(source.workRecord.recordId);
        }
    }
    if (!linkedIds.size) return { planKinds, records };
    const paths = (await git(gitRoot, ["ls-tree", "-r", "--name-only", commit, "--", "docs/work-records/"]))
        .split("\n")
        .filter((path) => path.endsWith(".md"));
    for (const path of paths) {
        const text = await sealedDocument(gitRoot, commit, path);
        if (!text) continue;
        const record = documents.parse(text, { path: join(projectRoot, path), relativePath: path });
        if (
            linkedIds.has(record.attrs.recordId) ||
            (record.attrs.supersededBy && linkedIds.has(record.attrs.supersededBy))
        ) {
            records.push(record);
        }
    }
    return { planKinds, records };
}
