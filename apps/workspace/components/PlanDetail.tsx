import { PlanStatuses } from "@runwield/plan-lifecycle/status";
import type { WorkflowPresentationInput } from "@runwield/workflow-presentation";
import type { PlanBodyEditorPlan } from "../islands/PlanBodyEditor.tsx";
import type { LifecycleActions, PlanLifecycleActionPlan } from "../islands/PlanLifecycleActions.tsx";
import type { BoardCardData, BoardColumnData } from "./BoardColumn.tsx";
import type { ProjectCardProgress } from "./EpicCard.tsx";
import type { PlanCardData } from "./PlanCard.tsx";
import type {
    WorkspacePlanDependency,
    WorkspacePlanDocument,
    WorkspacePlanMetadata,
    WorkspaceTicketReference,
} from "../server/plan-adapter.ts";
import { PlanBodyEditor } from "../islands/PlanBodyEditor.tsx";
import { PlanLifecycleActions } from "../islands/PlanLifecycleActions.tsx";
import { BoardColumn } from "./BoardColumn.tsx";
import { MarkdownView } from "./MarkdownView.tsx";
import { ComplexityLabel, workspaceHref } from "./PlanCard.tsx";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";
import { WorkflowSidebar } from "../react/WorkflowSidebar.tsx";

type DependencyState = WorkspacePlanDependency;
type HoldMetadata = Pick<PlanLifecycleActionPlan, "holdReason"> & Pick<PlanCardData, "heldFromStatus" | "heldAt">;
type DetailProgressSummary = Pick<ProjectCardProgress, "verified" | "userVerified" | "total" | "active" | "remaining">;
type DetailPlanFields = Partial<
    Pick<
        WorkspacePlanMetadata,
        | "classification"
        | "workKind"
        | "parentPlan"
        | "worktreeBranch"
        | "failureReason"
        | "failedAt"
        | "implementedAt"
        | "verifiedAt"
        | "userVerifiedAt"
        | "closedWithoutVerificationAt"
        | "executionMode"
        | "deliveryEvidence"
        | "epicDoneEnoughSummary"
        | "epicDoneEnoughAt"
        | "type"
    >
>;

interface DetailChild
    extends
        HoldMetadata,
        Pick<PlanCardData, "planId" | "planName" | "missingDependencyCount" | "unverifiedDependencyCount"> {
    title?: string;
    failureReason?: WorkspacePlanMetadata["failureReason"];
    dependencyStates: DependencyState[];
}

interface DetailChildHealth {
    failed?: DetailChild[];
    held?: DetailChild[];
    blocked?: DetailChild[];
    missingDependencies?: DetailChild[];
}

interface DetailChildColumn extends BoardColumnData {
    orphanChildren: BoardCardData[];
}

export interface PlanDetailData
    extends
        PlanBodyEditorPlan,
        PlanLifecycleActionPlan,
        DetailPlanFields,
        HoldMetadata,
        Pick<
            PlanCardData,
            "planName" | "hierarchyRole" | "complexity" | "summary" | "readAvailability" | "blockedByDependencies"
        > {
    title?: string;
    statusLabel?: string;
    path?: string;
    markdown?: string;
    frontMatter?: WorkspacePlanMetadata;
    attrs?: WorkspacePlanMetadata;
    packageDocument?: WorkspacePlanDocument;
    relativePath?: string;
    worktreeStatus?: WorkspacePlanMetadata["worktreeStatus"] | "";
    humanReviewMode?: WorkspacePlanMetadata["humanReviewMode"] | "";
    workRecord?: WorkspacePlanMetadata["workRecord"] | null;
    epicCompletionMode?: WorkspacePlanMetadata["epicCompletionMode"] | "";
    dependsOn?: string[];
    dependencyStates?: DependencyState[];
    orphanReason?: string;
    inheritedEpicTickets?: WorkspaceTicketReference[];
    isEpic?: boolean;
    doneEnough?: boolean;
    childProgress?: DetailProgressSummary;
    childHealth?: DetailChildHealth;
    childColumns?: DetailChildColumn[];
    children?: DetailChild[];
}

type PlanDetailProgressPlan = Pick<WorkflowPresentationInput, "status" | "validationPhase">;
interface PlanDetailProgressSession {
    state?: string;
    runwieldSessionId?: string;
}
interface PlanDetailDegradation {
    message?: string;
}
interface PlanDetailProgress extends Pick<WorkflowPresentationInput, "progressFacts"> {
    plan?: PlanDetailProgressPlan | null;
    session?: PlanDetailProgressSession | null;
    degraded?: PlanDetailDegradation | null;
}

interface DetailPlanProps {
    plan: PlanDetailData;
}

interface PlanWorkflowSummaryProps extends DetailPlanProps {
    progress?: PlanDetailProgress | null;
    projectId?: string;
    runwieldSessionId?: string;
}

export interface PlanDetailProps extends PlanWorkflowSummaryProps {
    url: URL | string;
    editIntent?: boolean;
    staticRender?: boolean;
}

interface EpicSummaryProps {
    epic: PlanDetailData;
}

interface EpicDetailSectionsProps extends EpicSummaryProps {
    url: URL | string;
}

type MetadataValue = string | number | boolean | null | undefined | MetadataValue[] | Metadata;
interface Metadata {
    [key: string]: MetadataValue;
}
type TicketLink = WorkspaceTicketReference;

interface MetadataEntry {
    key: string;
    label: string;
    value: MetadataValue;
}

interface MetadataGroupProps {
    title: string;
    entries: MetadataEntry[];
}

interface TicketReferenceGroupProps {
    title: string;
    tickets: TicketLink[];
}

const CLOSED_STATUSES = new Set<string>([
    "validated",
    PlanStatuses.VERIFIED,
    PlanStatuses.USER_VERIFIED,
    PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
]);

export function tabForPlanStatus(status: string) {
    if (status === PlanStatuses.ON_HOLD) return "on-hold";
    if (CLOSED_STATUSES.has(status)) return "closed";
    return "active";
}

export function boardHrefForPlanStatus(status: string, url: URL | string) {
    const currentUrl = new URL(String(url));
    if (currentUrl.searchParams.get("from") === "dashboard") return "/";
    const tab = tabForPlanStatus(status);
    if (tab === "closed") return workspaceHref("/closed", url);
    if (tab === "on-hold") return workspaceHref("/on-hold", url);
    return workspaceHref("/", url);
}

function holdMetadata(plan: HoldMetadata) {
    const metadata = [];
    if (plan.heldFromStatus) metadata.push(`held from ${plan.heldFromStatus}`);
    if (plan.heldAt) metadata.push(`held at ${plan.heldAt}`);
    if (plan.holdReason) metadata.push(`reason: ${plan.holdReason}`);
    return metadata.length ? metadata.join("; ") : "No hold metadata provided.";
}

function isEpicDetail(plan: PlanDetailData) {
    return Boolean(plan.isEpic || plan.classification === "PROJECT");
}

function dependencyLabel(entry: DependencyState) {
    return `${entry.name || entry.dependency}: ${entry.state}${entry.status ? ` (${entry.status})` : ""}`;
}

const HIDDEN_METADATA_KEYS: Set<string> = new Set(["worktreePath", "tickets", "title"]);
const RESOURCE_METADATA_KEYS = Object.freeze({
    relativePath: "relativePath",
    dependencyState: "dependencyState",
    repairParent: "repairParent",
});

const METADATA_LABELS: Record<string, string> = Object.freeze({
    ["planId"]: "Plan ID",
    [RESOURCE_METADATA_KEYS.relativePath]: "Path",
    ["origin"]: "Origin",
    ["classification"]: "Plan Classification",
    ["workKind"]: "Work Kind",
    ["complexity"]: "Complexity",
    ["summary"]: "Summary",
    ["affectedPaths"]: "Affected paths",
    ["tickets"]: "Ticket references",
    ["createdAt"]: "Created at",
    ["updatedAt"]: "Updated at",
    ["parentPlan"]: "Epic",
    ["dependencies"]: "Depends on",
    [RESOURCE_METADATA_KEYS.dependencyState]: "Dependency state",
    [RESOURCE_METADATA_KEYS.repairParent]: "Repair parent",
    ["status"]: "Status",
    ["failureReason"]: "Failure reason",
    ["failedAt"]: "Failed at",
    ["implementedAt"]: "Implemented at",
    ["verifiedAt"]: "RunWield verified at",
    ["userVerifiedAt"]: "User verified at",
    ["userVerificationNote"]: "User verification note",
    ["closedWithoutVerificationReason"]: "Closed without verification reason",
    ["closedWithoutVerificationAt"]: "Closed without verification at",
    ["workRecord"]: "Work Record",
    ["executionMode"]: "Execution mode",
    ["deliveryEvidence"]: "Delivery Evidence",
    ["executionBaselineTree"]: "Execution baseline tree",
    ["worktreeId"]: "Worktree ID",
    ["worktreeBranch"]: "Worktree branch",
    ["worktreeStatus"]: "Worktree status",
    ["humanReviewMode"]: "Code review mode",
    ["humanReviewDecision"]: "Code review decision",
    ["humanReviewedAt"]: "Code reviewed at",
    ["epicCompletionMode"]: "Epic completion mode",
    ["epicDoneEnoughAt"]: "Epic done enough at",
    ["epicDoneEnoughSummary"]: "Epic done enough summary",
    ["heldFromStatus"]: "Held from status",
    ["heldAt"]: "Held at",
    ["holdReason"]: "Hold reason",
    ["holdStalenessBaseline"]: "Hold staleness baseline",
});

const METADATA_GROUPS = Object.freeze([
    {
        title: "Identity",
        keys: ["planId", RESOURCE_METADATA_KEYS.relativePath, "origin"],
    },
    {
        title: "Planning",
        keys: [
            "classification",
            "type",
            "workKind",
            "complexity",
            "summary",
            "affectedPaths",
            "createdAt",
            "updatedAt",
        ],
    },
    {
        title: "Hierarchy & dependencies",
        keys: [
            "parentPlan",
            "parentPlanId",
            "dependencies",
            RESOURCE_METADATA_KEYS.dependencyState,
            RESOURCE_METADATA_KEYS.repairParent,
        ],
    },
    {
        title: "Lifecycle",
        keys: [
            "status",
            "failureReason",
            "failedAt",
            "implementedAt",
            "verifiedAt",
            "userVerifiedAt",
            "userVerificationNote",
            "closedWithoutVerificationReason",
            "closedWithoutVerificationAt",
            "workRecord",
        ],
    },
    {
        title: "Execution worktree",
        keys: [
            "executionMode",
            "deliveryEvidence",
            "executionBaselineTree",
            "worktreeId",
            "worktreeBranch",
            "worktreeStatus",
        ],
    },
    {
        title: "Review",
        keys: ["humanReviewMode", "humanReviewDecision", "humanReviewedAt"],
    },
    {
        title: "Epic completion",
        keys: ["epicCompletionMode", "epicDoneEnoughAt", "epicDoneEnoughSummary"],
    },
    {
        title: "Hold",
        keys: ["heldFromStatus", "heldAt", "holdReason", "holdStalenessBaseline"],
    },
]);

function hasMetadataValue(value: MetadataValue) {
    return value !== undefined && value !== null && value !== "";
}

function metadataLabel(key: string) {
    if (METADATA_LABELS[key]) return METADATA_LABELS[key];
    return key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (char) => char.toUpperCase());
}

function planMetadata(plan: PlanDetailData): Metadata {
    const source = plan.frontMatter || plan.attrs || {};
    return {
        ...source,
        ["planId"]: source["planId"] ?? plan.planId,
        [RESOURCE_METADATA_KEYS.relativePath]: plan.relativePath,
        ["status"]: source["status"] ?? plan.status,
        ["classification"]: source["classification"] ?? plan.classification,
        ["workKind"]: source["workKind"] ?? plan.workKind,
        ["complexity"]: source["complexity"] ?? plan.complexity,
        ["summary"]: source["summary"] ?? plan.summary,
        ["tickets"]: source.tickets?.map(({ url }) => ({ url })),
        ["parentPlan"]: source["parentPlan"] ?? plan.parentPlan,
        ["dependencies"]: source["dependencies"] ?? plan.dependsOn,
        ["worktreeBranch"]: source["worktreeBranch"] ?? plan.worktreeBranch,
        ["worktreeStatus"]: source["worktreeStatus"] ?? plan.worktreeStatus,
        ["humanReviewMode"]: source["humanReviewMode"] ?? plan.humanReviewMode,
        ["heldFromStatus"]: source["heldFromStatus"] ?? plan.heldFromStatus,
        ["heldAt"]: source["heldAt"] ?? plan.heldAt,
        ["holdReason"]: source["holdReason"] ?? plan.holdReason,
        ["failureReason"]: source["failureReason"] ?? plan.failureReason,
        ["failedAt"]: source["failedAt"] ?? plan.failedAt,
        ["implementedAt"]: source["implementedAt"] ?? plan.implementedAt,
        ["verifiedAt"]: source["verifiedAt"] ?? plan.verifiedAt,
        ["userVerifiedAt"]: source["userVerifiedAt"] ?? plan.userVerifiedAt,
        ["userVerificationNote"]: source["userVerificationNote"] ?? plan.userVerificationNote,
        ["closedWithoutVerificationReason"]:
            source["closedWithoutVerificationReason"] ?? plan.closedWithoutVerificationReason,
        ["closedWithoutVerificationAt"]: source["closedWithoutVerificationAt"] ?? plan.closedWithoutVerificationAt,
        ["workRecord"]: source["workRecord"] ?? plan.workRecord,
        ["executionMode"]: source["executionMode"] ?? plan.executionMode,
        ["deliveryEvidence"]: source["deliveryEvidence"] ?? plan.deliveryEvidence,
        ["epicCompletionMode"]: source["epicCompletionMode"] ?? plan.epicCompletionMode,
        ["epicDoneEnoughSummary"]: source["epicDoneEnoughSummary"] ?? plan.epicDoneEnoughSummary,
        ["epicDoneEnoughAt"]: source["epicDoneEnoughAt"] ?? plan.epicDoneEnoughAt,
        [RESOURCE_METADATA_KEYS.dependencyState]: plan.dependencyStates?.length
            ? plan.dependencyStates.map(
                  (entry) =>
                      `${entry.name || entry.dependency}: ${entry.state}${entry.status ? ` (${entry.status})` : ""}`,
              )
            : undefined,
        [RESOURCE_METADATA_KEYS.repairParent]:
            plan.hierarchyRole === "orphan-child"
                ? plan.orphanReason || `parentPlan ${plan.parentPlan} does not resolve to a loaded Epic.`
                : undefined,
    };
}

function stringifyMetadataValue(value: MetadataValue): string {
    if (Array.isArray(value)) return value.length ? value.map(stringifyMetadataValue).join(", ") : "[]";
    if (value && typeof value === "object") return JSON.stringify(value);
    return String(value);
}

function metadataValue(key: string, value: MetadataValue) {
    if (key === "complexity" && hasMetadataValue(value)) {
        return <ComplexityLabel complexity={String(value)} />;
    }
    return stringifyMetadataValue(value);
}

function metadataEntries(metadata: Metadata, keys: string[], renderedKeys: Set<string>) {
    const entries = [];
    for (const key of keys) {
        renderedKeys.add(key);
        if (HIDDEN_METADATA_KEYS.has(key)) continue;
        const value = metadata[key];
        if (!hasMetadataValue(value)) continue;
        entries.push({ key, label: metadataLabel(key), value });
    }
    return entries;
}

function additionalMetadataEntries(metadata: Metadata, renderedKeys: Set<string>) {
    return Object.entries(metadata)
        .filter(([key, value]) => !renderedKeys.has(key) && !HIDDEN_METADATA_KEYS.has(key) && hasMetadataValue(value))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, label: metadataLabel(key), value }));
}

function ticketReferences(value: MetadataValue): TicketLink[] {
    return Array.isArray(value)
        ? value.flatMap((ticket) =>
              ticket && typeof ticket === "object" && !Array.isArray(ticket) && typeof ticket.url === "string"
                  ? [{ url: ticket.url }]
                  : [],
          )
        : [];
}

function safeHttpTicketReferenceUrl(label: string) {
    try {
        const url = new URL(label);
        return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
    } catch {
        return undefined;
    }
}

function TicketReferenceGroup({ title, tickets }: TicketReferenceGroupProps) {
    if (!tickets.length) return null;
    return (
        <section className="metadata-group metadata-reference-group" aria-label={`${title} metadata`}>
            <h4 className="metadata-group-title">{title}</h4>
            <ul className="metadata-reference-list">
                {tickets.map((ticket, index) => {
                    const label = String(ticket.url || "");
                    const href = safeHttpTicketReferenceUrl(label);
                    return (
                        <li key={`${label}-${index}`}>
                            {href ? (
                                <a
                                    className="metadata-reference-link"
                                    href={href}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                >
                                    {label}
                                </a>
                            ) : (
                                <span className="metadata-reference-text">{label}</span>
                            )}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}

function MetadataGroup({ title, entries }: MetadataGroupProps) {
    if (!entries.length) return null;
    return (
        <section className="metadata-group" aria-label={`${title} metadata`}>
            <h4 className="metadata-group-title">{title}</h4>
            <dl className="meta-list stacked">
                {entries.map((entry) => (
                    <div key={entry.key}>
                        <dt>{entry.label}</dt>
                        <dd>{metadataValue(entry.key, entry.value)}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
}

function DetailMetadata({ plan }: DetailPlanProps) {
    const metadata = planMetadata(plan);
    const renderedKeys = new Set<string>();
    const groups = METADATA_GROUPS.map((group) => ({
        title: group.title,
        entries: metadataEntries(metadata, group.keys, renderedKeys),
    })).filter((group) => group.entries.length);
    const additionalEntries = additionalMetadataEntries(metadata, renderedKeys);

    const directTickets = ticketReferences(metadata["tickets"]);
    const inheritedEpicTickets = plan.inheritedEpicTickets || [];

    return (
        <div className="metadata-section">
            <TicketReferenceGroup title="Ticket references" tickets={directTickets} />
            <TicketReferenceGroup title="Epic ticket references" tickets={inheritedEpicTickets} />
            {groups.map((group) => (
                <MetadataGroup key={group.title} title={group.title} entries={group.entries} />
            ))}
            <MetadataGroup title="Additional metadata" entries={additionalEntries} />
        </div>
    );
}

function EpicSummary({ epic }: EpicSummaryProps) {
    const progress = epic.childProgress || { verified: 0, userVerified: 0, total: 0, active: 0, remaining: 0 };
    const health: DetailChildHealth = epic.childHealth || {};
    const failed = health.failed?.length || 0;
    const held = health.held?.length || 0;
    const blocked = health.blocked?.length || 0;
    const missing = health.missingDependencies?.length || 0;

    return (
        <>
            <div className="progress-meter large" aria-label="Epic child progress">
                <span>
                    {progress.verified} RunWield verified / {progress.userVerified || 0} User Verified /{" "}
                    {progress.total} child Plans
                </span>
                <span>{progress.active} active or implemented</span>
                <span>{progress.remaining} remaining</span>
                {failed ? <span>{failed} failed</span> : null}
                {held ? <span>{held} on hold</span> : null}
                {blocked ? <span>{blocked} blocked by dependencies</span> : null}
                {missing ? <span>{missing} with missing dependencies</span> : null}
            </div>
            <div className="badge-row health-summary">
                {epic.doneEnough ? (
                    <span className="badge success">
                        Epic marked done enough{epic.epicDoneEnoughAt ? ` at ${epic.epicDoneEnoughAt}` : ""}
                    </span>
                ) : null}
                {epic.status === PlanStatuses.ON_HOLD ? (
                    <span className="badge muted">
                        Epic on hold{epic.heldFromStatus ? ` from ${epic.heldFromStatus}` : ""}
                        {epic.heldAt ? ` at ${epic.heldAt}` : ""}
                    </span>
                ) : null}
                {failed ? <span className="badge danger">{failed} failed child Plans</span> : null}
                {held ? <span className="badge muted">{held} child Plans on hold</span> : null}
                {blocked ? <span className="badge warning">{blocked} child Plans blocked</span> : null}
                {missing ? (
                    <span className="badge warning">{missing} child Plans with missing dependencies</span>
                ) : null}
            </div>
            {epic.doneEnough && epic.epicDoneEnoughSummary ? (
                <p className="notice success">Done enough: {epic.epicDoneEnoughSummary}</p>
            ) : null}
            {epic.status === PlanStatuses.ON_HOLD ? (
                <p className="notice muted">
                    Held Epic only blocks child work in UI context; child statuses are shown unchanged.{" "}
                    {holdMetadata(epic)}
                </p>
            ) : null}
        </>
    );
}

function EpicDetailSections({ epic, url }: EpicDetailSectionsProps) {
    const health: DetailChildHealth = epic.childHealth || {};
    const failed = health.failed?.length || 0;
    const held = health.held?.length || 0;
    const blocked = health.blocked?.length || 0;
    const missing = health.missingDependencies?.length || 0;
    const visibleColumns = (epic.childColumns || []).filter(
        (column) => column.cards.length || column.orphanChildren.length,
    );
    const childrenWithDependencies = (epic.children || []).filter((child) => child.dependencyStates?.length);

    return (
        <>
            <section className="child-plan-section">
                <h3>Child health</h3>
                {failed || held || blocked || missing ? (
                    <ul className="health-list">
                        {(health.failed || []).map((child) => (
                            <li key={`failed-${child.planId}`}>
                                <strong>Failed:</strong> {child.planName}{" "}
                                {child.failureReason || "needs recovery attention"}
                            </li>
                        ))}
                        {(health.held || []).map((child) => (
                            <li key={`held-${child.planId}`}>
                                <strong>Held:</strong> {child.planName} {holdMetadata(child)}
                            </li>
                        ))}
                        {(health.blocked || []).map((child) => (
                            <li key={`blocked-${child.planId}`}>
                                <strong>Blocked:</strong> {child.planName}
                                {" has"} {child.unverifiedDependencyCount || 0}
                                {" unverified and"} {child.missingDependencyCount || 0} missing dependencies.
                                {child.dependencyStates?.length ? (
                                    <ul>
                                        {child.dependencyStates.map((entry) => (
                                            <li key={`${child.planId}-${entry.dependency}`}>
                                                {dependencyLabel(entry)}
                                            </li>
                                        ))}
                                    </ul>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="empty">No failed, held, or dependency-blocked children.</p>
                )}
            </section>
            <section className="child-plan-section">
                <h3>Child dependencies</h3>
                {childrenWithDependencies.length ? (
                    <ul className="health-list dependency-health-list">
                        {childrenWithDependencies.map((child) => (
                            <li key={`dependencies-${child.planId}`}>
                                <strong>{child.planName}:</strong>{" "}
                                {child.dependencyStates.map(dependencyLabel).join(", ")}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="empty">No child planned change Plan dependencies declared.</p>
                )}
            </section>
            <section className="child-plan-section">
                <h3>Child Plans</h3>
                {visibleColumns.length ? (
                    <div className="status-board child-status-board">
                        {visibleColumns.map((column) => (
                            <BoardColumn key={column.status} column={column} url={url} />
                        ))}
                    </div>
                ) : (
                    <p className="empty">No child Plans are attached to this Epic.</p>
                )}
            </section>
        </>
    );
}

function StaticPlanBody({ plan }: DetailPlanProps) {
    const body = plan.body || "";
    const planBodyJson = JSON.stringify({ body }).replace(/</g, "\\u003c");
    return (
        <section className="plan-body-editor" data-editor-mode="read">
            <div data-plannotator-plan-body data-plan-id={plan.planId} data-plannotator-renderer="ssr-fallback">
                <script
                    type="application/json"
                    data-plannotator-plan-body-json
                    dangerouslySetInnerHTML={{ __html: planBodyJson }}
                />
                <div data-plannotator-plan-body-root>
                    <MarkdownView markdown={body} />
                </div>
            </div>
        </section>
    );
}

function PlanWorkflowSummary({ plan, progress, projectId = "", runwieldSessionId = "" }: PlanWorkflowSummaryProps) {
    const presentation = buildWorkflowPresentation({
        planName: plan.planName || plan.planId,
        epicName: plan.parentPlan,
        intent: plan.classification,
        classification: plan.classification,
        projectPlanType: plan.type || plan.attrs?.type,
        status: progress?.plan?.status || plan.status,
        validationPhase: progress?.plan?.validationPhase || plan.attrs?.validationPhase,
        progressFacts: progress?.progressFacts,
        degradedMessage:
            progress?.degraded?.message ||
            (plan.readAvailability?.kind === "pending" ? plan.readAvailability.message : ""),
        sessionState: typeof progress?.session?.state === "string" ? progress.session.state : "",
        hasWorkingSession: Boolean(progress?.session?.runwieldSessionId || runwieldSessionId),
    });
    const sessionId = progress?.session?.runwieldSessionId || runwieldSessionId;
    const sessionHref =
        projectId && sessionId
            ? `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`
            : "";
    return <WorkflowSidebar presentation={presentation} payload={{ sessionHref }} title="Plan workflow" />;
}

function StaticLifecycleActions({ plan }: DetailPlanProps) {
    const actions: LifecycleActions = plan.actions || {};
    return (
        <section className="lifecycle-actions compact" aria-label="Lifecycle actions">
            <div className="lifecycle-action-list">
                {(actions.manualTargetOptions || []).map((option) => (
                    <button
                        key={option.status}
                        type="button"
                        className="secondary-action lifecycle-action"
                        data-action-target-status={option.status}
                    >
                        Move to {option.label}
                    </button>
                ))}
                {actions.canPutOnHold ? (
                    <button type="button" className="secondary-action lifecycle-action hold-action">
                        Put on hold
                    </button>
                ) : null}
                {actions.canUserVerify ? (
                    <button type="button" className="primary-action lifecycle-action">
                        Mark as User Verified
                    </button>
                ) : null}
                {actions.canCloseWithoutVerification ? (
                    <button type="button" className="danger-action lifecycle-action">
                        Close without verification
                    </button>
                ) : null}
            </div>
        </section>
    );
}

export function PlanDetail({
    plan,
    url,
    editIntent = false,
    staticRender = false,
    progress = null,
    projectId = "",
    runwieldSessionId = "",
}: PlanDetailProps) {
    const isEpic = isEpicDetail(plan);
    const canEditBody = plan.capabilities?.bodyEditing !== false && !isEpic;
    const closeHref = boardHrefForPlanStatus(plan.status, url);
    return (
        <article
            className="detail rw-plan-detail-surface"
            data-plan-id={plan.planId}
            data-selected-tab={tabForPlanStatus(plan.status)}
        >
            <header className="detail-header rw-plan-detail-toolbar">
                <div className="detail-title-row">
                    <a className="detail-back-link" href={closeHref}>
                        {"< Back"}
                    </a>
                    <img className="rw-plan-detail-logo" src="/brand/logo.svg" alt="" aria-hidden="true" />
                    <div className="detail-title-group">
                        <div className="rw-plan-detail-title-copy">
                            <span className="kicker">{isEpic ? "Project Plan" : "Plan detail"}</span>
                            <h1>{plan.planName}</h1>
                        </div>
                        <span className={`status status-${plan.status}`}>{plan.status}</span>
                    </div>
                    <div className="rw-plan-detail-toolbar-actions">
                        <a className="detail-close-link" href={closeHref} aria-label="Close plan detail">
                            X
                        </a>
                    </div>
                </div>
            </header>
            <div className="rw-plan-detail-context">
                <p>{plan.summary || "No summary provided."}</p>
                {isEpic ? <EpicSummary epic={plan} /> : null}
                {!isEpic && plan.status === PlanStatuses.ON_HOLD ? (
                    <p className="notice muted">{holdMetadata(plan)}</p>
                ) : null}
                {plan.hierarchyRole === "orphan-child" || plan.blockedByDependencies ? (
                    <div className="detail-actions" aria-label="Plan warnings">
                        {plan.hierarchyRole === "orphan-child" ? (
                            <span className="badge warning">Missing parent Epic</span>
                        ) : null}
                        {plan.blockedByDependencies ? <span className="badge warning">Dependency blocked</span> : null}
                    </div>
                ) : null}
            </div>
            <section className="detail-grid rw-plan-detail-layout">
                <main className="rw-plan-detail-document-pane">
                    <div className="rw-plan-detail-document">
                        {staticRender ? (
                            <StaticPlanBody plan={plan} />
                        ) : (
                            <PlanBodyEditor plan={plan} initialEdit={canEditBody && editIntent} />
                        )}
                        {isEpic ? <EpicDetailSections epic={plan} url={url} /> : null}
                    </div>
                </main>
                <aside className="detail-sidebar rw-plan-detail-sidebar">
                    <PlanWorkflowSummary
                        plan={plan}
                        progress={progress}
                        projectId={projectId}
                        runwieldSessionId={runwieldSessionId}
                    />
                    <div className="detail-sidebar-actions" aria-label="Plan detail actions">
                        {plan.readAvailability?.kind === "pending" ? null : staticRender ? (
                            <StaticLifecycleActions plan={plan} />
                        ) : (
                            <PlanLifecycleActions plan={plan} compact epic={isEpic} />
                        )}
                    </div>
                    <p className="kicker">Plan controls</p>
                    <h2>Metadata</h2>
                    <DetailMetadata plan={plan} />
                </aside>
            </section>
        </article>
    );
}

export { DetailMetadata };
