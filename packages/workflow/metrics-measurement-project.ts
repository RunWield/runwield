import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RUNWIELD_DIR_NAME } from "@runwield/project-runtime/legacy-paths";
import { ProjectIdentityEntryRequired, projects, type ProjectId, type ProjectIdentity } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { adoptLegacyWorkflowMetricJournal } from "./metrics-journal.ts";

const METRICS_DIR_NAME = "workflow-metrics";
const cwdHashCache = new Map<string, string>();

export type MeasurementProject = {
    root: string;
    projectId: ProjectId;
    journalPath: string;
};

/** A report can retain the canonical identity while withholding unavailable history. */
export class MeasurementProjectUnavailableError extends Error {
    declare project: MeasurementProject;

    constructor(project: MeasurementProject) {
        super("measurement_project_unavailable");
        this.project = project;
    }
}

/**
 * One identity for the primary checkout, including symlink and worktree aliases.
 */
function measurementProject(root: string, identity: ProjectIdentity): MeasurementProject {
    const canonical = realpathSync(projects.checkout.primaryRoot(identity.checkoutRoot));
    const projectId = identity.projectId;
    const directory = metricsDirectory();
    const project = { root: canonical, projectId, journalPath: join(directory, projectId, "metrics.jsonl") };
    if (existsSync(project.journalPath) || !existsSync(directory)) return project;
    try {
        const spellings = new Set([
            canonical,
            resolve(projects.checkout.primaryRoot(root)),
            ...projects.checkout.historicalRoots(identity),
        ]);
        const hashes = [...spellings].map((value) => createHash("sha256").update(value).digest("hex"));
        for (const spelling of spellings) {
            const label =
                basename(spelling)
                    .replace(/[^a-zA-Z0-9_-]/g, "_")
                    .slice(0, 40) || "project";
            const hash = createHash("sha256").update(spelling).digest("hex");
            const hashed = join(directory, `${label}-${hash}`, "metrics.jsonl");
            const shared = join(directory, projects.directory.sessionKey(spelling), "metrics.jsonl");
            if (
                (existsSync(hashed) || existsSync(join(dirname(hashed), "state.json")) || existsSync(shared)) &&
                !projects.checkout.isOtherProjectRoot(identity, spelling)
            ) {
                adoptLegacyWorkflowMetricJournal(project.journalPath, hashed, hashes, hash, true);
                adoptLegacyWorkflowMetricJournal(project.journalPath, shared, hashes, hash);
            }
        }
    } catch {
        throw new MeasurementProjectUnavailableError(project);
    }
    return project;
}

function metricsDirectory(): string {
    return join(getHomeDir() || "~", RUNWIELD_DIR_NAME, METRICS_DIR_NAME);
}

/** Passive lookup may adopt existing history for an admitted Project. */
export function inspectMeasurementProject(root: string, expectedId?: ProjectId): MeasurementProject | undefined {
    const inspected = projects.checkout.inspect(root);
    if (inspected.kind !== "existing" || (expectedId && inspected.identity.projectId !== expectedId)) return undefined;
    return measurementProject(root, inspected.identity);
}

/** Explicit measurement entry can wait for a concurrent first writer's admission. */
export async function admitMeasurementProject(root: string): Promise<MeasurementProject> {
    const inspected = inspectMeasurementProject(root);
    if (inspected) return inspected;
    const admitted = await projects.checkout.admit(root);
    if (admitted.kind !== "existing") throw new ProjectIdentityEntryRequired(admitted);
    return measurementProject(root, admitted.identity);
}

/** A recorder can capture the initial epoch before any writer admits the checkout. */
export function getWorkflowMetricsCapturePath(root: string): string | undefined {
    return inspectMeasurementProject(root)?.journalPath;
}

export function getWorkflowMetricsFilePath(cwd: string): string {
    return (inspectMeasurementProject(cwd) ?? measurementProject(cwd, projects.checkout.admitForStorage(cwd)))
        .journalPath;
}

export async function hashMetricCwd(value: string): Promise<string> {
    if (!value) throw new Error("hashMetricCwd: value is required");
    const cached = cwdHashCache.get(value);
    if (cached) return cached;
    const bytes = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    cwdHashCache.set(value, hash);
    return hash;
}
