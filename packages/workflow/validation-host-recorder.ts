import { openPlanStore, type Plan } from "@runwield/plan-store";
import { toolRegistry } from "@runwield/tools";
import type { Project } from "@runwield/projects";
import { openWorkRecordRecording } from "./work-record-recording.ts";
import { ValidationHostRejected } from "./host-contract.ts";

const recorderTool = toolRegistry.get("work_record_completed");
type RecorderFields = Parameters<typeof recorderTool.validateSections>[0];
interface RecorderSections extends RecorderFields {
    deviationsFromPlan?: string;
    deferredWork?: string;
}

export function parseRecorderSections(json: string): RecorderSections {
    let sections: RecorderSections;
    try {
        sections = JSON.parse(json);
        if (!sections || typeof sections !== "object" || Array.isArray(sections)) throw new Error();
    } catch {
        throw new ValidationHostRejected("Submit the Work Record sections as a JSON object.");
    }
    const { deviationsFromPlan, deferredWork, ...fields } = sections;
    const error = recorderTool.validateSections(fields);
    if (error) throw new ValidationHostRejected(error);
    if ([deviationsFromPlan, deferredWork].some((field) => field !== undefined && typeof field !== "string"))
        throw new ValidationHostRejected("Deviations and deferred work must be text.");
    return sections;
}

export function recorderPrompt(plan: Plan): string {
    const landing = plan.state.publication;
    const delivery =
        landing.status === "published"
            ? `Published commit ${landing.commit} on ${landing.landingBranch}.`
            : plan.state.completion?.kind === "user" && plan.state.completion.withoutRepositoryChanges
              ? plan.state.completion.note
              : "Validation passed in place. Recording must finish before verification.";
    return [
        "Create a Work Record for the delivered Plan. Submit the work_record_completed sections.",
        "Read the execution report for the accepted implementation and validation evidence before writing.",
        delivery,
        "## Plan",
        plan.body,
    ].join("\n\n");
}

export async function writeDeliveryRecord(
    project: Project,
    plan: Plan,
    sections: RecorderSections,
    assertCurrent: () => Promise<void>,
) {
    const store = openPlanStore(project);
    const recording = openWorkRecordRecording(project.root, {
        store,
        beforeWrite: assertCurrent,
        runRecorder() {
            return Promise.resolve({ kind: "submitted" as const, sections });
        },
    });
    const result = await recording.delivery(plan);
    if (result.status === "failed") throw new Error(result.error);
    if (result.status === "skipped" || result.status === "disabled") throw new Error(result.message);
    if (result.status === "generated" || result.status === "linked")
        return { outcome: result, record: await store.workRecords.get(result.recordId) };
}
