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

function measurementProject(project: Project): MeasurementProject {
    const journals = join(personalGlobalRoot(), "workflow-metrics");
    const journalPath = join(journals, project.id, "metrics.jsonl");
    const measurement = { root: project.root, projectId: project.id, journalPath };
    // Check older journal locations only before the first measurement in this Project.
    if (!existsSync(join(journals, project.id))) {
        const hash = createHash("sha256").update(project.root).digest("hex");
        const label = basename(project.root);
        const key = "--" + project.root.split(/[\\/]/).filter(Boolean).join("-").replace(/:/g, "-") + "--";
        const legacy = key.length <= 120 ? key : "--" + label.slice(0, 40) + "-" + hash.slice(0, 32) + "--";
        try {
            adoptLegacyWorkflowMetricJournal(
                journalPath,
                join(journals, label + "-" + hash, "metrics.jsonl"),
                [hash],
                hash,
                true,
            );
            adoptLegacyWorkflowMetricJournal(journalPath, join(journals, legacy, "metrics.jsonl"), [hash], hash);
        } catch {
            throw new MeasurementProjectUnavailableError(measurement);
        }
    }
    return measurement;
}

export function inspectMeasurementProject(root: string, expectedId?: ProjectId): MeasurementProject | undefined {
    const project = projects.inspect(root);
    if (!project || (expectedId && project.id !== expectedId)) return undefined;
    return measurementProject(project);
}

export async function admitMeasurementProject(root: string): Promise<MeasurementProject> {
    return measurementProject(await projects.open(root));
}

export function getWorkflowMetricsCapturePath(root: string): string | undefined {
    return inspectMeasurementProject(root)?.journalPath;
}

export function getWorkflowMetricsFilePath(cwd: string): string {
    return measurementProject(projects.openSync(cwd)).journalPath;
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
