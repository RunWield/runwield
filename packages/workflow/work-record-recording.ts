import { PlanStatuses } from "@runwield/plan-lifecycle";
import {
    openPlanStore,
    type Plan,
    type PlanStore,
    type WorkRecord,
    type WorkRecordProposal,
} from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { ToolParameters } from "@runwield/tools";
import { renderFindingDecisions, renderPlanDeviations } from "./plan-deviation-context.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { ValidationHostRejected, ValidationHostShutdown, ValidationHostWait } from "./host-contract.ts";

export interface GeneratedWorkRecordSections extends ToolParameters<"work_record_completed"> {
    deviationsFromPlan?: string;
    deferredWork?: string;
}

export interface WorkRecordRecorderTask {
    cwd: string;
    prompt: string;
    plan: Plan;
    acceptSections(sections: GeneratedWorkRecordSections): Promise<GeneratedWorkRecordSections>;
}

export type WorkRecordRecorderResult =
    { kind: "submitted"; sections: GeneratedWorkRecordSections } | { kind: "failed"; error: string };

export type WorkRecordRecorder = (
    task: WorkRecordRecorderTask,
    signal?: AbortSignal,
) => Promise<WorkRecordRecorderResult>;

export interface WorkRecordRecordingHost {
    runRecorder: WorkRecordRecorder;
    beforeWrite?: () => Promise<void>;
    signal?: AbortSignal;
    store?: PlanStore;
}

export type WorkRecordResult = { planName: string; message: string } & (
    | { status: "disabled" }
    | { status: "skipped"; reason: string }
    | { status: "failed"; error: string }
    | {
          status: "generated" | "linked";
          recordId: string;
          supersessionProposals: WorkRecordProposal[];
      }
);

export interface WorkRecordRecording {
    delivery(plan: Plan): Promise<WorkRecordResult>;
    automatic(planRef: string): Promise<WorkRecordResult>;
    retry(planRef: string): Promise<WorkRecordResult>;
    previewBackfill(): Promise<Plan[]>;
    backfill(reviewed: Plan): Promise<WorkRecordResult>;
}

export function formatWorkRecordRetryCommand(planName: string): string {
    const argument = /^[a-zA-Z0-9_./+-]+$/.test(planName) ? planName : `'${planName.replaceAll("'", "'\\''")}'`;
    return `wld wr retry ${planName.startsWith("-") ? "-- " : ""}${argument}`;
}

export function isInPlaceDelivery(plan: Plan) {
    return (
        plan.state.execution?.mode === "non_git_in_place" &&
        plan.state.status === PlanStatuses.REVIEWED &&
        plan.state.validation.status === "passed"
    );
}

function completionMode(plan: Plan): WorkRecord["completionMode"] {
    if (plan.state.completion?.kind === "sequence") return undefined;
    return plan.state.status === PlanStatuses.VERIFIED || plan.state.status === PlanStatuses.USER_VERIFIED
        ? plan.state.status
        : undefined;
}

function formatCompletion(plan: Plan): string {
    const { completion } = plan.state;
    if (completion?.kind === "user") return `User verified on ${completion.at}.\n\n${completion.note}`;
    if (completion?.kind === "runwield") {
        return `RunWield verified on ${completion.at}.`;
    }
    if (isInPlaceDelivery(plan)) return "Validation passed in place.";
    return plan.state.status === PlanStatuses.USER_VERIFIED ? "User verified." : "RunWield verified.";
}

function recorderPrompt(plan: Plan): string {
    return [
        `Prepare a Work Record for ${plan.name} (${plan.id}).`,
        formatCompletion(plan),
        "Summarize the delivered work using the saved Plan and available Project evidence. Include limitations and follow-up work where relevant. Use Work Record search and read before proposing supersession. Call work_record_completed to submit the record.",
        "## Saved Plan",
        plan.body,
    ].join("\n\n");
}

function recordBody(plan: Plan, sections: GeneratedWorkRecordSections, children: readonly Plan[]): string {
    const deviations =
        plan.type === "epic"
            ? renderPlanDeviations(
                  [plan, ...children].map(({ name, state }) => ({ name, deviations: state.deviations })),
              )
            : plan.state.deviations.map(({ reason }) => "- " + reason).join("\n");
    const decisions = renderFindingDecisions(plan.state.findingDecisions);
    return (
        [
            `# ${sections.title}`,
            `## Summary\n\n${sections.summary}`,
            `## Completion\n\n${formatCompletion(plan)}`,
            ...(sections.outOfScope ? [`## Out of scope\n\n${sections.outOfScope}`] : []),
            ...(deviations ? [`## Approved Plan changes\n\n${deviations}`] : []),
            ...(decisions ? [`## Deferred findings\n\n${decisions}`] : []),
            ...(sections.deviationsFromPlan ? [`## Recorder notes\n\n${sections.deviationsFromPlan}`] : []),
            ...(sections.deferredWork ? [`## Deferred work\n\n${sections.deferredWork}`] : []),
            ...(sections.futurePlanningNotes ? [`## Future planning notes\n\n${sections.futurePlanningNotes}`] : []),
        ].join("\n\n") + "\n"
    );
}

function sourceKey(plan: Plan) {
    return `plan:${plan.id}`;
}

class RecordingSourceChanged extends Error {}

function matchesSource(reviewed: Plan, current: Plan) {
    return (
        reviewed.name === current.name &&
        reviewed.body === current.body &&
        reviewed.state.status === current.state.status &&
        JSON.stringify(reviewed.state.deviations) === JSON.stringify(current.state.deviations) &&
        JSON.stringify(reviewed.state.findingDecisions) === JSON.stringify(current.state.findingDecisions) &&
        JSON.stringify(reviewed.state.completion) === JSON.stringify(current.state.completion) &&
        JSON.stringify(reviewed.state.publication) === JSON.stringify(current.state.publication)
    );
}

function recorded(plan: Plan, record: WorkRecord, status: "generated" | "linked"): WorkRecordResult {
    const supersessionProposals = record.proposals?.filter((proposal) => !proposal.decision) ?? [];
    const pending = supersessionProposals.length
        ? ` Run wld wr supersede ${record.id} to review pending proposals.`
        : "";
    return {
        status,
        planName: plan.name,
        recordId: record.id,
        supersessionProposals,
        message: `Work Record ${status}: ${record.name} (${record.id}).${pending}`,
    };
}

export function openWorkRecordRecording(
    checkout: string,
    { runRecorder, signal, store: providedStore, beforeWrite }: WorkRecordRecordingHost,
): WorkRecordRecording {
    const store = () => {
        if (providedStore) return providedStore;
        const project = projects.inspect(checkout);
        return project && openPlanStore(project);
    };
    const skip = (planName: string, reason: string): WorkRecordResult => ({
        status: "skipped",
        planName,
        reason,
        message: `Work Record skipped for ${planName}: ${reason}.`,
    });

    async function record(
        planRef: string,
        reviewed?: Plan,
        action: "automatic" | "delivery" | "retry" = "retry",
    ): Promise<WorkRecordResult> {
        let planName = reviewed?.name ?? planRef;
        try {
            signal?.throwIfAborted();
            if (
                action === "automatic" &&
                !workflowExecutionPreferences.read(checkout).publication.autoGenerateRecords
            ) {
                return {
                    status: "disabled",
                    planName,
                    message: "Automatic Work Record generation is disabled.",
                };
            }
            const opened = store();
            if (!opened) return skip(planName, "no saved Project for this folder");
            const { plans, workRecords } = opened;
            const plan = await plans.get(planRef);
            planName = plan.name;
            if (plan.state.completion?.kind === "sequence")
                return skip(planName, "the child Plans own their Work Records");
            const mode = completionMode(plan);
            if (!mode && !(action === "delivery" && isInPlaceDelivery(plan)))
                return skip(planName, "the Plan has not been verified");
            if (reviewed && !matchesSource(reviewed, plan)) return skip(planName, "the Plan changed after the preview");
            const existing = (await workRecords.list(true)).find((entry) => entry.planIds.includes(plan.id));
            if (existing) return recorded(plan, existing, "linked");

            let saved: WorkRecord | undefined;
            const acceptSections: WorkRecordRecorderTask["acceptSections"] = async (sections) => {
                if (saved) throw new Error("The Work Record is already saved.");
                const title = sections.title.replace(/\s+/g, " ").trim();
                const summary = sections.summary.trim();
                if (!title || !summary) throw new Error("Provide a non-empty title and summary.");
                const proposals: WorkRecordProposal[] = [];
                for (const candidate of sections.supersessionProposals ?? []) {
                    const recordId = candidate.recordId.trim().toLowerCase();
                    const reason = candidate.reason.trim();
                    if (!reason) throw new Error(`Give a reason for superseding ${recordId}.`);
                    if (proposals.some((proposal) => proposal.recordId === recordId)) {
                        throw new Error(`Propose supersession only once for ${recordId}.`);
                    }
                    const predecessor = await workRecords.get(recordId);
                    if (predecessor.id !== recordId || predecessor.archived || predecessor.supersededBy) {
                        throw new Error(`Work Record ${recordId} is no longer current.`);
                    }
                    proposals.push({ recordId, reason });
                }
                const accepted = { ...sections, title, summary, supersessionProposals: proposals };
                if (!matchesSource(plan, await plans.get(plan.id)))
                    throw new RecordingSourceChanged("The Plan changed during recording.");
                await beforeWrite?.();
                const children =
                    plan.type === "epic"
                        ? await Promise.all(
                              [
                                  ...new Set(
                                      [...(await plans.list()), ...(await plans.list(true))]
                                          .filter((entry) => entry.parentId === plan.id)
                                          .map(({ id }) => id),
                                  ),
                              ].map(plans.readSavedById),
                          )
                        : [];
                signal?.throwIfAborted();
                // A native tool can acknowledge submission before the Agent turn finishes.
                // Save first so a disconnect after acknowledgement cannot lose the result.
                saved = await workRecords.write({
                    name: plan.name,
                    body: recordBody(plan, accepted, children),
                    planIds: [plan.id],
                    sourceKey: sourceKey(plan),
                    completionMode: mode,
                    proposals,
                });
                return accepted;
            };
            const result = await runRecorder(
                { cwd: checkout, prompt: recorderPrompt(plan), plan, acceptSections },
                signal,
            );
            if (!saved) {
                signal?.throwIfAborted();
                if (result.kind === "failed") throw new Error(result.error);
                await acceptSections(result.sections);
            }
            if (!saved) throw new Error("The Recorder did not save a Work Record.");
            return recorded(plan, saved, "generated");
        } catch (caught) {
            if (caught instanceof RecordingSourceChanged) return skip(planName, "the Plan changed during recording");
            if (
                caught instanceof ValidationHostWait ||
                caught instanceof ValidationHostRejected ||
                caught instanceof ValidationHostShutdown
            )
                throw caught;
            const detail = caught instanceof Error ? caught.message : String(caught);
            const error = signal?.aborted
                ? "Recorder turn canceled."
                : detail.replace(/\s+/g, " ").trim().slice(0, 240);
            return {
                status: "failed",
                planName,
                error,
                message: `Work Record failed for ${planName}. ${error} Retry with ${formatWorkRecordRetryCommand(planRef)}.`,
            };
        }
    }

    return {
        automatic: (planRef) => record(planRef, undefined, "automatic"),
        delivery: (plan) => record(plan.id, plan, "delivery"),
        retry: (planRef) => record(planRef),
        async previewBackfill() {
            const opened = store();
            if (!opened) return [];
            const { plans, workRecords } = opened;
            const [active, archived, saved] = await Promise.all([
                plans.list(),
                plans.list(true),
                workRecords.list(true),
            ]);
            const recordedSources = new Set(saved.flatMap((entry) => entry.planIds));
            const candidates = [...active, ...archived].filter(({ id }) => !recordedSources.has(id));
            const sources = await Promise.all(candidates.map(({ id }) => plans.get(id)));
            return sources.filter(completionMode);
        },
        backfill: (reviewed) => record(reviewed.id, reviewed),
    };
}
