import { join } from "node:path";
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
    return {
        root: project.root,
        projectId: project.id,
        journalPath: join(personalGlobalRoot(), "workflow-metrics", project.id, "metrics.jsonl"),
    };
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
