import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { field, jsonMap, type JsonMap } from "./claude/acceptance/evidence.ts";

interface EvidenceFile {
    path: string;
    text?: string;
}

const idPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const projectPrefix = "runwield-home/.wld/projects/";

function readJson(text?: string) {
    if (!text) return null;
    try {
        return jsonMap(JSON.parse(text));
    } catch {
        return null;
    }
}

export function newProjectMarker(files: EvidenceFile[], workflow: JsonMap | null) {
    const projectId = workflow?.projectId;
    if (typeof projectId !== "string" || !idPattern.test(projectId)) return false;
    const project = readJson(files.find((file) => file.path === projectPrefix + projectId + "/project.json")?.text);
    const marker = readJson(files.find((file) => file.path === "fixture/.wld/project.json")?.text);
    return (
        project?.id === projectId &&
        project.root === workflow?.projectRoot &&
        marker?.id === projectId &&
        marker.gitUri === project.gitUri &&
        Object.keys(marker).every((key) => key === "id" || key === "gitUri")
    );
}

export function snapshotAttachedWorkflow(files: EvidenceFile[]) {
    const workflows = files.flatMap((file) => {
        const record =
            file.path.startsWith(projectPrefix) && file.path.includes("/attached/workflows/")
                ? readJson(file.text)
                : null;
        if (!record || record.schemaVersion !== 1) return [];
        const { projectId, workflowId } = record;
        if (
            typeof projectId !== "string" ||
            !idPattern.test(projectId) ||
            typeof workflowId !== "string" ||
            !idPattern.test(workflowId) ||
            file.path !== `${projectPrefix}${projectId}/attached/workflows/${workflowId}.json`
        )
            return [];
        return [record];
    });
    return workflows.length === 1 ? workflows[0] : null;
}

function readDocument(metadata: EvidenceFile, body: EvidenceFile) {
    if (!body.text?.trim()) return null;
    const saved = readJson(metadata.text);
    if (!saved) return null;
    const pending = jsonMap(saved.pendingEdit);
    const matches = pending?.digest === createHash("sha256").update(body.text).digest("hex");
    return matches ? jsonMap(pending?.next) : saved;
}

/** Match an Attached workflow to the documents and worktree registered in its saved Project. */
export function snapshotPlanEvidence(files: EvidenceFile[], workflow?: JsonMap | null, captureRoot?: string) {
    const name = field(workflow, "plan", "planName");
    const id = field(workflow, "plan", "planId");
    const projectId = workflow?.projectId;
    const root = workflow?.projectRoot;
    if (
        typeof name !== "string" ||
        !name ||
        name === "." ||
        name === ".." ||
        /[/\\]/.test(name) ||
        typeof id !== "string" ||
        !idPattern.test(id) ||
        typeof projectId !== "string" ||
        !idPattern.test(projectId) ||
        typeof root !== "string"
    )
        return;

    const read = (path: string) => files.find((file) => file.path === path);
    const projectPath = projectPrefix + projectId;
    const project = readJson(read(projectPath + "/project.json")?.text);
    if (project?.id !== projectId || project.root !== root) return;

    const planPath = `${projectPath}/plans/${name}`;
    const planFile = read(`${planPath}/${id}.json`);
    const planBody = read(`${planPath}/body.md`);
    const plan = planFile && planBody && readDocument(planFile, planBody);
    if (!plan || plan.id !== id || plan.name !== name || plan.kind !== "plan" || plan.archived !== false) return;

    const state = jsonMap(plan.state);
    const execution = jsonMap(state?.execution);
    const checkpoint = typeof plan.validationCheckpoint === "string" ? readJson(plan.validationCheckpoint) : null;
    const validationCheckpoint =
        checkpoint?.attemptId === state?.executionId && checkpoint?.approval === state?.approvedHash
            ? checkpoint
            : null;
    const registration = jsonMap(readJson(read(projectPath + "/registry.json")?.text)?.[id]);
    const worktree = registration?.worktree === `worktrees/${id}` ? registration.worktree : undefined;
    const worktreePath = worktree ? `${projectPath}/${worktree}` : undefined;
    const executionCwd = worktreePath ? join(captureRoot ?? dirname(root), worktreePath) : undefined;
    const workRecordId = field(workflow, "closure", "workRecord", "id");
    const workRecords = files.flatMap((file) => {
        const prefix = projectPath + "/work-records/";
        if (typeof workRecordId !== "string" || !idPattern.test(workRecordId) || !file.path.startsWith(prefix))
            return [];
        const [recordName, filename, extra] = file.path.slice(prefix.length).split("/");
        if (!recordName || extra || filename !== workRecordId + ".json") return [];
        const body = read(`${prefix}${recordName}/body.md`);
        const document = body && readDocument(file, body);
        return document?.id === workRecordId && document.name === recordName && document.kind === "work-record"
            ? [document]
            : [];
    });
    return {
        state,
        execution,
        validationCheckpoint,
        publication: jsonMap(state?.publication),
        worktreePath,
        executionCwd,
        workRecord: workRecords.length === 1 ? workRecords[0] : undefined,
    };
}
