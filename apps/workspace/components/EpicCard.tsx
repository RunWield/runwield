import { PlanStatuses } from "@runwield/plan-lifecycle/status";
import type { PlanReadAvailability, WorkspacePlanMetadata, PlanChildProgress } from "@runwield/owner-coordination/plan-presentation-contract";
import type { PlanCardActions, PlanCardDragActions } from "./PlanCard.tsx";
import { detailHref } from "./PlanCard.tsx";
import { RunWieldCard } from "@runwield/design-system/components/react/RunWieldPrimitives";

export interface ProjectCardChild {
    planId: string;
}

export interface ProjectCardHealth {
    held?: ProjectCardChild[];
    failed?: ProjectCardChild[];
    blocked?: ProjectCardChild[];
    missingDependencies?: ProjectCardChild[];
}

export type ProjectCardDragActions = PlanCardDragActions;
export type ProjectCardActions = PlanCardActions;

export type ProjectCardProgress = PlanChildProgress;

export interface ProjectCardData {
    planId: string;
    planName: string;
    status: string;
    attrs?: Partial<Pick<WorkspacePlanMetadata, "type" | "classification">>;
    readAvailability?: PlanReadAvailability;
    summary?: string;
    heldFromStatus?: string;
    heldAt?: string;
    holdReason?: string;
    childProgress?: ProjectCardProgress;
    childHealth?: ProjectCardHealth;
    actions?: ProjectCardActions | null;
    childCount?: number;
    doneEnough?: boolean;
}

export interface ProjectCardProps {
    epic: ProjectCardData;
    url: URL | string;
    draggableCard?: boolean;
    onOpenPlan?: (planId: string) => void;
}

function holdMetadata(plan: ProjectCardData) {
    const metadata = [];
    if (plan.heldFromStatus) metadata.push(`held from ${plan.heldFromStatus}`);
    if (plan.heldAt) metadata.push(`held at ${plan.heldAt}`);
    if (plan.holdReason) metadata.push(`reason: ${plan.holdReason}`);
    return metadata.length ? metadata.join("; ") : "No hold metadata provided.";
}

export function EpicCard({ epic, url, draggableCard = false, onOpenPlan }: ProjectCardProps) {
    const label = epic.attrs?.type === "sequence" ? "Sequence" : "Epic";
    const progress: ProjectCardProgress = epic.childProgress || {
        verified: 0,
        userVerified: 0,
        total: 0,
        active: 0,
        remaining: 0,
        failed: 0,
        byStatus: {},
    };
    const held = epic.childHealth?.held?.length || 0;
    const failed = epic.childHealth?.failed?.length || progress.failed || 0;
    const blocked = epic.childHealth?.blocked?.length || 0;
    const missing = epic.childHealth?.missingDependencies?.length || 0;
    const implemented = progress.byStatus?.implemented || 0;
    const href = onOpenPlan ? undefined : detailHref(epic, url);
    const allowedTargetStatuses = (
        epic.actions?.dnd?.allowedTargetStatuses ||
        epic.actions?.allowedManualTargetStatuses ||
        []
    ).join(" ");
    const canDrag =
        draggableCard &&
        Boolean(epic.planId) &&
        epic.readAvailability?.kind !== "pending" &&
        Boolean(allowedTargetStatuses);
    return (
        <RunWieldCard
            className="epic-card clickable-card"
            data-draggable-plan-card={canDrag ? "true" : undefined}
            draggable={canDrag}
            data-plan-id={epic.planId}
            data-plan-search-card={epic.planId}
            data-plan-name={epic.planName}
            data-status={epic.status}
            data-allowed-target-statuses={canDrag ? allowedTargetStatuses : undefined}
            aria-describedby={canDrag ? `drag-help-${epic.planId}` : undefined}
        >
            {onOpenPlan
                ? <button type="button" className="card-hit-area" aria-label={`Open ${epic.planName} details`} onClick={() => onOpenPlan(epic.planId)} />
                : <a className="card-hit-area" href={href} aria-label={`Open ${epic.planName} details`}></a>}
            <div className="card-header">
                <div>
                    <p className="card-kicker">{label}</p>
                    <span className="card-title">{epic.planName}</span>
                </div>
                {canDrag ? (
                    <span className="drag-grip" aria-hidden="true" title="Drag to move status">
                        ⋮⋮
                    </span>
                ) : null}
            </div>
            {canDrag ? (
                <span id={`drag-help-${epic.planId}`} className="sr-only">
                    Drag this {label} Card to an allowed status column: {allowedTargetStatuses.replaceAll(" ", ", ")}.
                </span>
            ) : null}
            <p>{epic.summary || `No ${label} summary provided.`}</p>
            {epic.readAvailability?.kind === "pending" ? (
                <p className="notice muted">{epic.readAvailability.message}</p>
            ) : null}
            {epic.status === PlanStatuses.ON_HOLD ? <p className="hold-summary">{holdMetadata(epic)}</p> : null}
            <div className="progress-meter" aria-label={`${label} child progress`}>
                <span>
                    {progress.verified} RunWield / {progress.userVerified || 0} user / {progress.total} complete
                </span>
                {label === "Sequence" && progress.userVerified > 0 && progress.remaining === 0 ? (
                    <span>All children complete</span>
                ) : null}
                {progress.active ? <span>{progress.active} active</span> : null}
                {implemented ? <span>{implemented} implemented</span> : null}
                {progress.remaining ? <span>{progress.remaining} remaining</span> : null}
            </div>
            <div className="badge-row">
                <span className="badge">{epic.childCount || progress.total || 0} child Plans</span>
                {epic.doneEnough ? <span className="badge success">Done enough</span> : null}
                {failed ? <span className="badge danger">{failed} failed</span> : null}
                {held ? <span className="badge muted">{held} on hold</span> : null}
                {blocked ? <span className="badge warning">{blocked} blocked</span> : null}
                {missing ? <span className="badge danger">{missing} missing deps</span> : null}
            </div>
        </RunWieldCard>
    );
}
