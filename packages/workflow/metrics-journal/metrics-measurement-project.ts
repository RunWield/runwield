import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { adoptLegacyWorkflowMetricJournal } from "./metrics-journal.ts";
import { basename, join } from "node:path";
import { projects, type ProjectId, type Project } from "@runwield/projects";
import { personalGlobalRoot } from "@runwield/resources/personal";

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

function measurementProject(project: Project, requestedRoot: string): MeasurementProject {
    const journals = join(personalGlobalRoot(), "workflow-metrics");
    const journalPath = join(journals, project.id, "metrics.jsonl");
    const measurement = { root: project.root, projectId: project.id, journalPath };
    // Check older journal locations only before the first measurement in this Project.
    if (!existsSync(join(journals, project.id))) {
        const saved = projects.byIdSync(project.id);
        const roots = new Set([project.root, requestedRoot]);
        if (saved && !existsSync(saved.root)) roots.add(saved.root);
        const hashOf = (root: string) => createHash("sha256").update(root).digest("hex");
        const hashes = Array.from(roots, hashOf);
        try {
            for (const root of roots) {
                const hash = hashOf(root);
                const label = basename(root)
                    .replace(/[^a-zA-Z0-9_-]/g, "_")
                    .slice(0, 40);
                const key = "--" + root.split(/[\\/]/).filter(Boolean).join("-").replace(/:/g, "-") + "--";
                const legacy =
                    key.length <= 120 ? key : "--" + basename(root).slice(0, 40) + "-" + hash.slice(0, 32) + "--";
                adoptLegacyWorkflowMetricJournal(
                    journalPath,
                    join(journals, label + "-" + hash, "metrics.jsonl"),
                    hashes,
                    hash,
                    true,
                );
                adoptLegacyWorkflowMetricJournal(journalPath, join(journals, legacy, "metrics.jsonl"), hashes, hash);
                if (existsSync(join(journals, project.id))) break;
            }
        } catch {
            throw new MeasurementProjectUnavailableError(measurement);
        }
    }
    return measurement;
}

export function inspectMeasurementProject(root: string, expectedId?: ProjectId): MeasurementProject | undefined {
    const project = projects.inspect(root);
    if (!project || (expectedId && project.id !== expectedId)) return undefined;
    return measurementProject(project, root);
}

export async function admitMeasurementProject(root: string): Promise<MeasurementProject> {
    return measurementProject(await projects.open(root), root);
}

export function getWorkflowMetricsCapturePath(root: string): string | undefined {
    return inspectMeasurementProject(root)?.journalPath;
}

export function getWorkflowMetricsFilePath(cwd: string): string {
    return measurementProject(projects.openSync(cwd), cwd).journalPath;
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
