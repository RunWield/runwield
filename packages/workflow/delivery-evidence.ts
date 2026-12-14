/** Local immutable check receipts. Reporting failures never change delivery authority. */
import { Buffer } from "node:buffer";
import { opendir as fsOpendir, readdir as fsReaddir } from "node:fs/promises";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import type { PublicationAttempt } from "./publication.ts";
import { join, relative } from "node:path";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { readPublishedDeliverySources, readPublishedRecordMarkdown } from "@runwield/plans/published-sources";
import type {
    DeliveryEvidenceEntry,
    DeliveryEvidenceKind,
    DeliveryEvidenceSummary,
    DeliveryReportArtifact,
} from "./delivery-report.ts";

function hasEvidenceIdentity(plan: string, attempt: string): boolean {
    // Encoding leaves exact dot segments unchanged, and join would collapse these IDs into a parent directory.
    return [plan, attempt].every((part) => part !== "" && part !== "." && part !== "..");
}

async function exactDirectory(parent: string, name: string): Promise<string | null> {
    const entries = await fsReaddir(parent, { withFileTypes: true });
    return entries.some((entry) => entry.name === name && entry.isDirectory()) ? join(parent, name) : null;
}

async function createExactDirectory(parent: string, name: string): Promise<string | null> {
    try {
        await fsMkdir(join(parent, name));
    } catch (error) {
        // Another writer or a legacy alias may have won mkdir. Verify its spelling before using it.
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    return exactDirectory(parent, name);
}

async function fallbackDirectory(parent: string, encoded: string, create: boolean): Promise<string | null> {
    // Legacy names never contain a literal @. Lowercase hex preserves spelling on case-insensitive
    // filesystems. Chunking fits long names, and the closing @ separates a key from its extensions.
    const chunks =
        Buffer.from(encoded, "ascii")
            .toString("hex")
            .match(/.{1,120}/g) ?? [];
    let directory = parent;
    for (const name of ["@", ...chunks, "@"]) {
        const path = create ? await createExactDirectory(directory, name) : await exactDirectory(directory, name);
        if (!path) return null;
        directory = path;
    }
    return directory;
}

async function evidenceScope(parent: string, identity: string, create: boolean): Promise<string | null> {
    const encoded = encodeURIComponent(identity);
    const exact = await exactDirectory(parent, encoded);
    if (exact) return exact;

    const fromFallback = await fallbackDirectory(parent, encoded, false);
    if (fromFallback || !create) return fromFallback;

    return (await createExactDirectory(parent, encoded)) ?? (await fallbackDirectory(parent, encoded, true));
}

async function evidenceDirectory(
    evidenceRoot: string,
    plan: string,
    attempt: string,
    create: boolean,
): Promise<string | null> {
    if (create) await fsMkdir(evidenceRoot, { recursive: true });
    const planDirectory = await evidenceScope(evidenceRoot, plan, create);
    return planDirectory ? await evidenceScope(planDirectory, attempt, create) : null;
}

async function openEvidenceDirectory(root: string, plan: string, attempt: string): Promise<string | null> {
    const layout = await enterProjectRuntime(root);
    return evidenceDirectory(layout.primary.deliveryEvidenceRoot, plan, attempt, true);
}

export async function recordDeliveryEvidence(
    root: string,
    plan: string,
    attempt: string,
    kind: DeliveryEvidenceKind,
    outcome: string,
    detail = "",
): Promise<void> {
    if (!hasEvidenceIdentity(plan, attempt)) return;
    try {
        const dir = await openEvidenceDirectory(root, plan, attempt);
        if (!dir) return;
        const entry: DeliveryEvidenceEntry = {
            version: 1,
            kind,
            outcome,
            recordedAt: new Date().toISOString(),
            detail,
        };
        await fsWriteFile(join(dir, `${crypto.randomUUID()}.json`), JSON.stringify(entry), { flag: "wx" });
    } catch {
        // Missing receipts remain explicitly unavailable rather than blocking publication.
    }
}
interface DeliveryReceiptSnapshot {
    directory?: string;
    entries: DeliveryEvidenceEntry[];
}

async function readDeliveryReceiptSnapshot(
    root: string,
    plan: string,
    attempt: string,
): Promise<DeliveryReceiptSnapshot> {
    const entries: DeliveryEvidenceEntry[] = [];
    if (!hasEvidenceIdentity(plan, attempt)) return { entries };
    const evidenceRoot = resolveProjectRuntimeLayout(root).primary.deliveryEvidenceRoot;
    try {
        const directory = await evidenceDirectory(evidenceRoot, plan, attempt, false);
        if (!directory) return { entries };
        for await (const file of await fsOpendir(directory)) {
            if (!file.isFile() || !file.name.endsWith(".json")) continue;
            try {
                const entry: DeliveryEvidenceEntry = JSON.parse(await fsReadFile(join(directory, file.name), "utf8"));
                if (
                    entry.version === 1 &&
                    typeof entry.kind === "string" &&
                    typeof entry.detail === "string" &&
                    typeof entry.outcome === "string" &&
                    typeof entry.recordedAt === "string"
                )
                    entries.push(entry);
            } catch {
                /* An incomplete receipt cannot count as evidence. */
            }
        }
        entries.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
        return { directory, entries };
    } catch {
        return { entries };
    }
}

export async function readDeliveryEvidence(
    root: string,
    plan: string,
    attempt: string,
): Promise<DeliveryEvidenceEntry[]> {
    return (await readDeliveryReceiptSnapshot(root, plan, attempt)).entries;
}

export async function writeDeliveryEvidenceArtifacts(
    root: string,
    plan: string,
    attempt: string,
): Promise<DeliveryEvidenceSummary> {
    const { directory, entries } = await readDeliveryReceiptSnapshot(root, plan, attempt);
    const artifacts: DeliveryReportArtifact[] = [];
    if (!directory) return { entries, artifacts };
    try {
        const groups = [
            ["ci", "Test results"],
            ["ai", "Reviewer findings"],
            ["human", "Review decisions"],
        ] as const;
        for (const [kind, title] of groups) {
            const checks = entries.filter((entry) => entry.kind === kind);
            if (!checks.length) continue;
            const path = join(directory, `${kind}.md`);
            const markdown = [
                `# ${title}`,
                "",
                `Plan: ${plan}`,
                "",
                "Recorded checks only; older or unavailable history is not reconstructed.",
                "",
                ...checks.flatMap((entry, i) => [
                    `## ${i + 1}. ${entry.outcome}`,
                    "",
                    `Recorded: ${entry.recordedAt}`,
                    "",
                    entry.detail,
                    "",
                ]),
            ].join("\n");
            await fsWriteFile(path, markdown);
            artifacts.push({ title, kind: "report", path: relative(root, path).replaceAll("\\", "/") });
        }
    } catch {
        /* Readable receipts still survive a missing report export. */
    }
    return { entries, artifacts };
}

/** Export the checks and sealed documents for a proved delivery. */
export async function preparePublishedDeliveryEvidence(
    root: string,
    planName: string,
    publication: PublicationAttempt,
) {
    const sources = await readPublishedDeliverySources(root, publication);
    const evidence = await writeDeliveryEvidenceArtifacts(root, planName, publication.attemptId);
    const publicationArtifact = await savePublicationEvidence(root, publication);
    if (publicationArtifact) evidence.artifacts.push(publicationArtifact);
    const planArtifact = await saveDeliveredPlanEvidence(root, publication, sources.delivered.markdown);
    if (planArtifact) evidence.artifacts.push(planArtifact);
    const recordPath = sources.workRecordOwner?.attrs.workRecord?.path;
    const recordMarkdown = recordPath ? await readPublishedRecordMarkdown(root, publication, recordPath) : null;
    const recordArtifact =
        recordMarkdown === null ? null : await saveDeliveredWorkRecordEvidence(root, publication, recordMarkdown);
    if (recordArtifact) evidence.artifacts.push(recordArtifact);
    return {
        sources,
        evidence,
        workRecordArtifactPath: recordArtifact?.path,
        sealedArtifactsWritten: Boolean(
            publicationArtifact && planArtifact && (recordMarkdown === null || recordArtifact),
        ),
    };
}

/** A readable publication receipt links exact commits without guessing a forge URL. */
export async function savePublicationEvidence(
    root: string,
    publication: PublicationAttempt,
): Promise<DeliveryReportArtifact | null> {
    if (
        !hasEvidenceIdentity(publication.planName, publication.attemptId) ||
        !publication.verifiedAt ||
        !publication.publishedCommit
    )
        return null;
    try {
        const dir = await openEvidenceDirectory(root, publication.planName, publication.attemptId);
        if (!dir) return null;
        const path = join(dir, "publication.md");
        await fsWriteFile(
            path,
            [
                "# Merge confirmation",
                "",
                `Plan: ${publication.planName}`,
                "",
                "## Checked candidate",
                "",
                publication.validatedCommit,
                "",
                "## Delivered commit",
                "",
                publication.publishedCommit,
                "",
                `Landing branch: ${publication.targetBranch}`,
                "",
                `Publication mode: ${publication.publicationMode || "unavailable"}`,
                "",
                `Confirmed: ${publication.verifiedAt}`,
                "",
                "The candidate and delivered commit can differ after artifact commits or merge integration. This receipt does not claim CI ran on the delivered commit.",
            ].join("\n"),
        );
        return { title: "Merge confirmation", kind: "report", path: relative(root, path).replaceAll("\\", "/") };
    } catch {
        return null;
    }
}

/** Snapshot the approved Plan so the reader cannot accidentally show a stale primary document. */
export async function saveDeliveredPlanEvidence(
    root: string,
    publication: PublicationAttempt,
    markdown: string,
): Promise<DeliveryReportArtifact | null> {
    if (!hasEvidenceIdentity(publication.planName, publication.attemptId)) return null;
    try {
        const dir = await openEvidenceDirectory(root, publication.planName, publication.attemptId);
        if (!dir) return null;
        const path = join(dir, "plan.md");
        await fsWriteFile(path, markdown);
        return { title: "Approved Plan", kind: "plan", path: relative(root, path).replaceAll("\\", "/") };
    } catch {
        return null;
    }
}

export async function saveDeliveredWorkRecordEvidence(
    root: string,
    publication: PublicationAttempt,
    markdown: string,
): Promise<DeliveryReportArtifact | null> {
    if (!hasEvidenceIdentity(publication.planName, publication.attemptId)) return null;
    try {
        const dir = await openEvidenceDirectory(root, publication.planName, publication.attemptId);
        if (!dir) return null;
        const path = join(dir, "work-record.md");
        await fsWriteFile(path, markdown);
        return { title: "Work Record", kind: "work-record", path: relative(root, path).replaceAll("\\", "/") };
    } catch {
        return null;
    }
}
