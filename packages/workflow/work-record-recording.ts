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
import { publishedCommitLines } from "./publication.ts";
import { epicChildRecordingSkipReason, isEpicChild, isEpicRepair } from "./epic-child-policy.ts";
import { renderFindingDecisions, renderPlanDeviations } from "./plan-deviation-context.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { ValidationHostRejected, ValidationHostShutdown, ValidationHostWait } from "./host-contract.ts";
import { planTriage } from "./state.ts";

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
        const publication = plan.state.publication;
        const delivery =
            publication.status === "published" && publication.hookAdjustments?.length
                ? publishedCommitLines(publication)
                : undefined;
        return [`RunWield verified on ${completion.at}.`, delivery].filter(Boolean).join("\n\n");
    }
    if (isInPlaceDelivery(plan)) return "Validation passed in place.";
    return plan.state.status === PlanStatuses.USER_VERIFIED ? "User verified." : "RunWield verified.";
}

async function epicChildOutcomes(plan: Plan, plans: PlanStore["plans"]) {
    if (plan.type !== "epic") return [];
    const [active, archived] = await Promise.all([plans.list(), plans.list(true)]);
    const childIds = new Set(
        [...active, ...archived].filter(({ parentId }) => parentId === plan.id).map(({ id }) => id),
    );
    const children = await Promise.all(
        Array.from(childIds, async (id) => {
            const child = await plans.readSavedById(id);
            const { order, summary } = planTriage(child);
            return { child, order: order ?? Infinity, summary: summary?.trim() };
        }),
    );
    return children.sort(
        (a, b) => a.order - b.order || a.child.name.localeCompare(b.child.name, undefined, { numeric: true }),
    );
}

type EpicChildOutcome = Awaited<ReturnType<typeof epicChildOutcomes>>[number];

function formatChildOutcome({ child, summary }: EpicChildOutcome): string {
    const { status, closedWithoutVerificationReason, deviations } = child.state;
    return [
        `### ${child.name}`,
        `Status: ${status}${child.archived ? " (archived)" : ""}`,
        ...(summary ? [`Saved summary: ${summary}`] : []),
        ...(closedWithoutVerificationReason ? [`Close reason: ${closedWithoutVerificationReason}`] : []),
        ...(deviations.length
            ? ["Confirmed deviations:\n" + deviations.map(({ reason }) => `- ${reason}`).join("\n")]
            : []),
        ...(!summary || isEpicRepair(child) ? ["Saved Plan body:\n\n" + child.body] : []),
    ].join("\n\n");
}

function recorderPrompt(plan: Plan, children: EpicChildOutcome[]): string {
    return [
        `Prepare a Work Record for ${plan.name} (${plan.id}).`,
        formatCompletion(plan),
        "Summarize the delivered work using the saved Plan and available Project evidence. Include limitations and follow-up work where relevant. Use Work Record search and read before proposing supersession. Call work_record_completed to submit the record.",
        "## Saved Plan",
        plan.body,
        ...(children.length ? ["## Child Plan outcomes", ...children.map(formatChildOutcome)] : []),
    ].join("\n\n");
}

function recordBody(plan: Plan, children: EpicChildOutcome[], sections: GeneratedWorkRecordSections): string {
    const deviations =
        plan.type === "epic"
            ? renderPlanDeviations(
                  [plan, ...children.map(({ child }) => child)].map(({ name, state }) => ({
                      name,
                      deviations: state.deviations,
                  })),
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
        action: "automatic" | "backfill" | "delivery" | "retry",
        reviewed?: Plan,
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
            const epicChild = (action === "automatic" || action === "backfill") && (await isEpicChild(plan, plans));
            if (epicChild && action === "backfill") return skip(planName, epicChildRecordingSkipReason);
            const mode = completionMode(plan);
            if (!epicChild && !mode && !(action === "delivery" && isInPlaceDelivery(plan)))
                return skip(planName, "the Plan has not been verified");
            if (reviewed && !matchesSource(reviewed, plan)) return skip(planName, "the Plan changed after the preview");
            const existing = (await workRecords.list(true)).find((entry) => entry.planIds.includes(plan.id));
            if (existing) return recorded(plan, existing, "linked");
            if (epicChild) return skip(planName, epicChildRecordingSkipReason);

            const children = await epicChildOutcomes(plan, plans);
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
                const current = await plans.get(plan.id);
                if (!matchesSource(plan, current))
                    throw new RecordingSourceChanged("the Plan changed during recording");
                if (action === "backfill" && (await isEpicChild(current, plans)))
                    throw new RecordingSourceChanged(epicChildRecordingSkipReason);
                await beforeWrite?.();
                signal?.throwIfAborted();
                // A native tool can acknowledge submission before the Agent turn finishes.
                // Save first so a disconnect after acknowledgement cannot lose the result.
                saved = await workRecords.write({
                    name: plan.name,
                    body: recordBody(plan, children, accepted),
                    planIds: [plan.id],
                    sourceKey: sourceKey(plan),
                    completionMode: mode,
                    proposals,
                });
                return accepted;
            };
            const result = await runRecorder(
                { cwd: checkout, prompt: recorderPrompt(plan, children), plan, acceptSections },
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
            if (caught instanceof RecordingSourceChanged) return skip(planName, caught.message);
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
        automatic: (planRef) => record(planRef, "automatic"),
        delivery: (plan) => record(plan.id, "delivery", plan),
        retry: (planRef) => record(planRef, "retry"),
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
            const parents = new Map<string, Promise<boolean>>();
            const candidatesByPolicy = await Promise.all(
                sources.filter(completionMode).map(async (plan) => {
                    if (!plan.parentId) return plan;
                    const epicChild = parents.get(plan.parentId) ?? isEpicChild(plan, plans);
                    parents.set(plan.parentId, epicChild);
                    return (await epicChild) ? undefined : plan;
                }),
            );
            return candidatesByPolicy.filter((plan) => plan !== undefined);
        },
        backfill: (reviewed) => record(reviewed.id, "backfill", reviewed),
    };
}
