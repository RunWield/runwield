import { createHash, randomUUID } from "node:crypto";
import {
    approvalHash,
    assertPlanningWrite,
    canResetExecution,
    completeSequence,
    evaluateProductEligibility,
    extractProductAgreement,
    initialState,
    isRunningPlanStatus,
    isUserVerifiedWithoutChanges,
    productAgreementHash,
    transition,
    validateProductHistory,
    type EpicFindingDecision,
    type PlanEvent,
    type PlanExecution,
    type PlanDependency,
    type PlanDelivery,
    type PlanProductHistory,
    type ProductAcceptanceEvidence,
    type ProductEligibilityAction,
    type ProductEligibilityResult,
    type ProductFeasibilityFinding,
    type ProductQueuedFeedbackItem,
    type ProductRevisionRef,
    type ProductTechnicalDestination,
    PlanStatuses,
} from "@runwield/plan-lifecycle";
import { openRegistry, projectGit, type Project } from "@runwield/projects";
import type {
    Entry,
    DocumentKind,
    Plan,
    PlanType,
    PlanSettings,
    PlanWriter,
    PlanSummary,
    PrototypeEntry,
    PrototypeListItem,
    PrototypeRevision,
    PrototypeRevisionRef,
    PrototypeScreen,
    PrototypeState,
    ReadPrototypeResult,
    StorageAdapter,
    SubmitPrototypeInput,
    SubmitPrototypeResult,
    ValidationMeasurement,
} from "./adapter.ts";
import { records } from "./work-records.ts";
import {
    activePrototypeRefs,
    addValidationMeasurements,
    availableName,
    resolve,
    validDocumentId,
    validatePrototypesMetadata,
    withPlanLocks,
    planRevision,
    planBodyHash,
} from "./adapter.ts";
import { epicReplacementLocations } from "./epic-replacements.ts";
import { filesystemStorage } from "./filesystem.ts";
import { management } from "./management.ts";

export type {
    Entry,
    DocumentKind,
    Plan,
    PlanPrototypesMetadata,
    PlanSummary,
    PlanType,
    PlanSettings,
    PlanWriter,
    PrototypeEntry,
    PrototypeListItem,
    PrototypeRevision,
    PrototypeRevisionRef,
    PrototypeScope,
    PrototypeScreen,
    PrototypeState,
    ReadPrototypeResult,
    StorageAdapter,
    StoredDocument,
    SubmitPrototypeInput,
    SubmitPrototypeResult,
    ReviewIssueCounts,
    ReviewRoundCounts,
    ValidationCounts,
    ValidationMeasurement,
    WorkRecord,
} from "./adapter.ts";
export { activePrototypeRefs, planRevision, planBodyHash, planTitle } from "./adapter.ts";
export { effectiveEpicReplacementOffsets } from "./epic-replacements.ts";
export { findRequirement } from "./requirement-quote.ts";
export { readWorkRecordSources } from "./filesystem.ts";
export {
    approvalHash,
    evaluateProductEligibility,
    extractProductAgreement,
    productAgreementHash,
    validateProductHistory,
} from "@runwield/plan-lifecycle";
export type {
    EpicFindingDecision,
    PlanEvent,
    PlanExecution,
    PlanProductHistory,
    PlanState,
    PlanStatus,
    ProductAcceptanceEvidence,
    ProductEligibilityAction,
    ProductEligibilityResult,
    ProductFeasibilityFinding,
    ProductPlanningPhase,
    ProductQueuedFeedbackItem,
    ProductRevisionRef,
    ProductSubmissionRecord,
    ProductTechnicalDestination,
} from "@runwield/plan-lifecycle";

export interface WritePlan {
    id?: string;
    name?: string;
    body?: string;
    expectedHash?: string;
    type?: PlanType;
    parentId?: string | null;
    dependencies?: string[];
    settings?: PlanSettings;
}

export function hasPlanEdits({ name, body, type, parentId, dependencies, settings }: WritePlan): boolean {
    return (
        [name, body, type, parentId, dependencies].some((value) => value !== undefined) ||
        (settings !== undefined && Object.keys(settings).length > 0)
    );
}

function checkBodyHash(body: string, expectedHash?: string) {
    if (expectedHash !== planBodyHash(body))
        throw new Error("The Plan changed or the hash is missing. Use read_plan and pass its hash as expectedHash.");
}

function mergeSettings(settings: PlanSettings, edit?: PlanSettings): PlanSettings {
    if (!edit) return settings;
    const next = { ...settings };
    for (const [key, value] of Object.entries(edit)) {
        if (value === "" || (Array.isArray(value) && !value.length)) delete next[key];
        else if (value !== undefined) next[key] = value;
    }
    return next;
}

interface ReadPlanOptions {
    refreshTitle?: boolean;
}

export interface ReviewDocumentDecision {
    writer: PlanWriter;
    expectedRevision: string;
    body?: string;
    delivery?: PlanDelivery;
}

export interface PlanReviewDecision {
    documents: ReviewDocumentDecision[];
    approved?: boolean;
    deviationReason?: string;
}

export interface AcceptProductRevisionInput {
    id: string;
    writer?: PlanWriter;
    expectedRevision?: string;
    expectedAgreementHash?: string;
    destination: ProductTechnicalDestination;
    acceptedBy: string;
    acceptedAt?: string;
    feasibilityFindings?: ProductFeasibilityFinding[];
    decisions?: string[];
    uncertainties?: string[];
    queuedFeedback?: ProductQueuedFeedbackItem[];
}

export interface AcceptProductRevisionResult {
    plan: Plan;
    revision: ProductRevisionRef;
    evidence: ProductAcceptanceEvidence;
    deduplicated: boolean;
}

export interface SubmitTechnicalPlanInput {
    id: string;
    writer?: PlanWriter;
    expectedRevision?: string;
    expectedPlanHash?: string;
    agentName: ProductTechnicalDestination;
    turnId: string;
    trustedSubmissionTurn: boolean;
    submittedAt?: string;
    targetType?: "change" | "epic";
}

export interface ReopenProductReviewInput {
    id: string;
    writer?: PlanWriter;
    expectedRevision?: string;
    reason?: string;
    reopenedAt?: string;
}

export class PlanReviewConflict extends Error {}

export type { PlanCleanup, PlanCleanupReceipt } from "./management.ts";
export { workRecordTitle, workRecordSummary } from "./work-records.ts";
export { configureRemoteWorkRecordSearch } from "./work-record-index.ts";
export type { WriteWorkRecord, PendingProposal } from "./work-records.ts";
export type { WorkRecordProposal } from "./adapter.ts";

export class PlanInUse extends Error {
    constructor(
        readonly id: string,
        readonly owner: string,
    ) {
        super(`Plan ${id} is in use by ${owner}. Confirm takeover to continue.`);
    }
}

export function canResetPlanExecution(plan: Plan): boolean {
    return plan.type === "change" && canResetExecution(plan.state);
}

export type OpenStorage = (project: Project) => StorageAdapter;

export function openPlanStore(project: Project, adapter: OpenStorage = filesystemStorage) {
    const storage = adapter(project);
    const list = (kind: DocumentKind, archived = false) => storage.list(kind, archived);
    const allPlans = async () => [...(await list("plan")), ...(await list("plan", true))];
    async function find(ref: string, exact = false) {
        const entries = await list("plan");
        if (entries.some((e) => e.id === ref)) return resolve(entries, ref, true);
        const archived = await list("plan", true);
        if (exact || archived.some((e) => e.id === ref)) return resolve(archived, ref, true);
        return resolve(entries.some((e) => e.name === ref) ? entries : archived, ref);
    }
    async function readPlan(entry: Entry, refreshTitle = false) {
        const document = await storage.read(entry, refreshTitle);
        if (document.kind !== "plan") throw new Error("Expected a Plan");
        return document;
    }
    function allChildrenVerified(entries: PlanSummary[], id: string) {
        const children = entries.filter(({ parentId }) => parentId === id);
        return children.length > 0 && children.every(({ status }) => status === PlanStatuses.VERIFIED);
    }
    async function reconcileSequence(plan: Plan, entries?: PlanSummary[]): Promise<Plan> {
        if (
            plan.archived ||
            plan.type !== "sequence" ||
            (plan.state.status !== PlanStatuses.APPROVED && plan.state.status !== PlanStatuses.READY_FOR_WORK) ||
            !allChildrenVerified(entries ?? (await storage.listPlanSummaries(false)), plan.id)
        )
            return plan;

        // The catalog lock stabilizes membership. Verified children cannot return to an open status.
        return storage.runExclusive("catalog", () =>
            storage.runExclusive(plan.id, async () => {
                const currentEntries = await storage.listPlanSummaries(false);
                const parent = currentEntries.find(({ id }) => id === plan.id);
                if (!parent || parent.type !== "sequence") return plan;
                const current = await readPlan(parent);
                if ((await storage.writer(plan.id)) || !allChildrenVerified(currentEntries, plan.id)) return current;
                const state = completeSequence(current.state, current.body, new Date().toISOString());
                if (state === current.state) return current;
                const next = { ...current, state };
                await storage.save(next, current);
                return next;
            }),
        );
    }
    const get = async (ref: string, options?: ReadPlanOptions) =>
        reconcileSequence(await readPlan(await find(ref), options?.refreshTitle));
    const readSavedById = async (id: string) => readPlan(await find(id, true));
    const getById = async (id: string) => reconcileSequence(await readSavedById(id));
    async function assertWriter(id: string, writer?: PlanWriter) {
        const held = await storage.writer(id);
        if (writer && (writer.id !== id || held?.token !== writer.token)) throw new Error("Plan lock lost");
        if (held && !writer) throw new PlanInUse(id, held.owner);
    }
    async function mutate<T>(
        ref: string,
        writer: PlanWriter | undefined,
        fn: (plan: Plan) => Promise<T>,
        relatedIds: string[] = [],
    ) {
        const { id } = await find(ref);
        return withPlanLocks(storage, [id, ...relatedIds], async () => {
            await assertWriter(id, writer);
            const plan = await readPlan(await find(id, true));
            if (plan.archived) throw new Error("Restore the archived Plan before editing.");
            return fn(plan);
        });
    }
    async function lock(
        ref: string,
        owner: string,
        confirm?: (owner: string) => Promise<boolean>,
        options?: { allowArchived: true },
    ) {
        const { id } = await find(ref);
        const previous = await storage.writer(id);
        // Never hold a filesystem lock while the user decides.
        if (previous && !(await confirm?.(previous.owner))) throw new PlanInUse(id, previous.owner);
        return storage.runExclusive(id, async () => {
            if (!options?.allowArchived && (await find(id, true)).archived)
                throw new Error("Cannot lock an archived Plan.");
            await assertWriter(id, previous);
            const writer: PlanWriter = { id, owner, token: randomUUID() };
            await storage.setWriter(id, writer);
            return writer;
        });
    }
    async function unlock(writer: PlanWriter) {
        await storage.runExclusive(writer.id, async () => {
            await assertWriter(writer.id, writer);
            await storage.setWriter(writer.id);
        });
    }

    async function clearLock(ref: string, confirm: (owner: string) => Promise<boolean>) {
        const writer = await storage.writer((await find(ref)).id);
        if (!writer || !(await confirm(writer.owner))) return false;
        await unlock(writer);
        return true;
    }

    function isProductPlan(plan: Pick<Plan, "productOrigin" | "product">): boolean {
        return Boolean(plan.productOrigin || plan.product !== undefined);
    }

    async function parentProductEligibility(plan: Plan): Promise<ProductEligibilityResult | undefined> {
        if (!plan.parentId) return undefined;
        const parent = await readPlan(await find(plan.parentId, true));
        if (!isProductPlan(parent)) return undefined;
        return evaluateProductEligibility({
            productOrigin: parent.productOrigin,
            product: parent.product,
            body: parent.body,
            prototypeRefs: activePrototypeRefs(parent),
            action: "technical_review",
            status: parent.state.status,
            heldFromStatus: parent.state.heldFromStatus,
        });
    }

    async function checkProductEligibility(
        plan: Plan,
        action: ProductEligibilityAction,
        options?: { agentName?: string; trustedSubmissionTurn?: boolean },
    ): Promise<ProductEligibilityResult> {
        const parentEligibility = await parentProductEligibility(plan);
        return evaluateProductEligibility({
            productOrigin: plan.productOrigin,
            product: plan.product,
            body: plan.body,
            prototypeRefs: activePrototypeRefs(plan),
            action,
            status: plan.state.status,
            heldFromStatus: plan.state.heldFromStatus,
            parentEligibility,
            agentName: options?.agentName,
            trustedSubmissionTurn: options?.trustedSubmissionTurn,
        });
    }

    async function assertProductEligibility(
        plan: Plan,
        action: ProductEligibilityAction,
        options?: { agentName?: string; trustedSubmissionTurn?: boolean },
    ): Promise<ProductEligibilityResult> {
        const result = await checkProductEligibility(plan, action, options);
        if (!result.eligible) {
            throw new Error(result.message ?? `Plan "${plan.name}" is not eligible for ${action}.`);
        }
        return result;
    }

    function maybeReopenProductOnChange(plan: Plan, reason: string, at = new Date().toISOString()): Plan {
        if (!isProductPlan(plan)) return plan;
        const validation = validateProductHistory(plan.productOrigin, plan.product);
        if (!validation.valid || !validation.history) return plan;
        const history = validation.history;
        if (history.phase === "product" || !history.currentAcceptedRevisionId) return plan;
        const accepted = history.acceptedRevisions.find(
            (rev) => rev.productRevisionId === history.currentAcceptedRevisionId,
        );
        if (!accepted) return plan;
        const currentHash = productAgreementHash(plan.body, activePrototypeRefs(plan));
        if (currentHash === accepted.agreementHash) return plan;
        return {
            ...plan,
            product: {
                ...history,
                phase: "product",
                submitted: undefined,
                lastReopenedFromRevisionId: accepted.productRevisionId,
                lastReopenedReason: reason,
                lastReopenedAt: at,
            },
        };
    }

    function maybeClearSubmittedOnTechnicalEdit(plan: Plan, previousBodyHash: string): Plan {
        if (!isProductPlan(plan)) return plan;
        const validation = validateProductHistory(plan.productOrigin, plan.product);
        if (!validation.valid || !validation.history) return plan;
        const history = validation.history;
        if (history.phase !== "submitted" || !history.submitted) return plan;
        if (approvalHash(plan.body) === previousBodyHash) return plan;
        return {
            ...plan,
            product: {
                ...history,
                phase: "technical",
                submitted: undefined,
            },
        };
    }

    function productHistoryOrThrow(plan: Plan): PlanProductHistory {
        const validation = validateProductHistory(plan.productOrigin, plan.product);
        if (!validation.valid || !validation.history) {
            throw new Error(validation.valid ? "This operation requires a product-origin Plan." : validation.reason);
        }
        return validation.history;
    }

    function initialProductHistory(): PlanProductHistory {
        return {
            version: 1,
            origin: "product",
            phase: "product",
            acceptedRevisions: [],
        };
    }

    async function beginProductDraft(input: WritePlan, writer?: PlanWriter, planningCwd?: string): Promise<Plan> {
        if (input.id !== undefined) {
            const existing = await getById(input.id);
            if (!isProductPlan(existing)) {
                throw new Error("Cannot attach product origin to an existing technical Plan.");
            }
            productHistoryOrThrow(existing);
            return existing;
        }
        if (writer || input.expectedHash !== undefined) throw new Error("Specify the saved Plan ID.");
        if (!input.name?.trim() || input.body === undefined || !input.body.trim()) {
            throw new Error("Give a new Product Draft a name and Markdown body.");
        }
        return insert({ ...input, name: input.name, body: input.body }, undefined, false, planningCwd, true);
    }

    function acceptProductRevision(input: AcceptProductRevisionInput): Promise<AcceptProductRevisionResult> {
        if (input.destination !== "planner" && input.destination !== "architect") {
            throw new Error('Choose "planner" or "architect" as the technical destination.');
        }
        if (!input.acceptedBy?.trim()) {
            throw new Error("Product acceptance requires an owner identity.");
        }
        return mutate(input.id, input.writer, async (plan) => {
            checkRevision(plan, input.expectedRevision);
            if (plan.state.status !== PlanStatuses.DRAFT) {
                throw new Error(`Product acceptance requires a draft Plan, not ${plan.state.status}.`);
            }
            const history = productHistoryOrThrow(plan);
            const extracted = extractProductAgreement(plan.body);
            if (extracted.kind === "missing") {
                throw new Error("Add a ## Product Agreement section before accepting the product revision.");
            }
            if (extracted.kind === "multiple") {
                throw new Error("Keep exactly one top-level ## Product Agreement section before accepting.");
            }
            const prototypeRefs = activePrototypeRefs(plan);
            const currentHash = productAgreementHash(plan.body, prototypeRefs);
            if (!currentHash) {
                throw new Error("Could not compute the Product Agreement hash.");
            }
            if (input.expectedAgreementHash !== undefined && input.expectedAgreementHash !== currentHash) {
                throw new Error(
                    "The Product Agreement or active prototypes changed since review opened. Reload before accepting.",
                );
            }
            const currentAccepted = history.currentAcceptedRevisionId
                ? history.acceptedRevisions.find((rev) => rev.productRevisionId === history.currentAcceptedRevisionId)
                : undefined;
            if (
                history.phase === "technical" &&
                currentAccepted &&
                currentAccepted.agreementHash === currentHash &&
                history.destination === input.destination
            ) {
                const raw = await storage.readAttachment(plan, currentAccepted.snapshotDigest);
                const evidence = JSON.parse(new TextDecoder().decode(raw)) as ProductAcceptanceEvidence;
                return { plan, revision: currentAccepted, evidence, deduplicated: true };
            }
            const usedIds = new Set(history.acceptedRevisions.map((rev) => rev.productRevisionId));
            let nextNum = history.acceptedRevisions.length + 1;
            let productRevisionId = `prod-rev-${nextNum}`;
            while (usedIds.has(productRevisionId)) {
                nextNum += 1;
                productRevisionId = `prod-rev-${nextNum}`;
            }
            const acceptedAt = input.acceptedAt ?? new Date().toISOString();
            const evidence: ProductAcceptanceEvidence = {
                version: 1,
                planId: plan.id,
                productRevisionId,
                agreementHash: currentHash,
                agreementText: extracted.text,
                prototypeRefs,
                feasibilityFindings: input.feasibilityFindings ? [...input.feasibilityFindings] : [],
                decisions: input.decisions ? [...input.decisions] : [],
                uncertainties: input.uncertainties ? [...input.uncertainties] : [],
                acceptedAt,
                acceptedBy: input.acceptedBy.trim(),
                destination: input.destination,
                ...(input.queuedFeedback?.length ? { queuedFeedback: [...input.queuedFeedback] } : {}),
            };
            const bytes = new TextEncoder().encode(JSON.stringify(evidence, null, 2));
            const snapshotDigest = createHash("sha256").update(bytes).digest("hex");
            // Write the digest-addressed snapshot before committing metadata so a crash cannot expose a partial acceptance.
            await storage.putAttachment(plan, snapshotDigest, bytes);
            const revision: ProductRevisionRef = {
                productRevisionId,
                agreementHash: currentHash,
                acceptedAt,
                acceptedBy: evidence.acceptedBy,
                destination: input.destination,
                snapshotDigest,
                prototypeRefs,
            };
            const next: Plan = {
                ...plan,
                productOrigin: true,
                product: {
                    ...history,
                    phase: "technical",
                    destination: input.destination,
                    acceptedRevisions: [...history.acceptedRevisions, revision],
                    currentAcceptedRevisionId: productRevisionId,
                    submitted: undefined,
                },
            };
            await storage.save(next, plan);
            return { plan: next, revision, evidence, deduplicated: false };
        });
    }

    async function readProductAcceptance(
        ref: string,
        productRevisionId?: string,
    ): Promise<ProductAcceptanceEvidence | undefined> {
        const plan = await get(ref);
        if (!isProductPlan(plan)) return undefined;
        const history = productHistoryOrThrow(plan);
        const targetId = productRevisionId ?? history.currentAcceptedRevisionId;
        if (!targetId) return undefined;
        const revision = history.acceptedRevisions.find((rev) => rev.productRevisionId === targetId);
        if (!revision) {
            throw new Error(`Product acceptance revision "${targetId}" not found on Plan "${plan.id}".`);
        }
        const bytes = await storage.readAttachment(plan, revision.snapshotDigest);
        const actualDigest = createHash("sha256").update(bytes).digest("hex");
        if (actualDigest !== revision.snapshotDigest) {
            throw new Error(`Product acceptance snapshot for "${revision.productRevisionId}" failed integrity check.`);
        }
        return JSON.parse(new TextDecoder().decode(bytes)) as ProductAcceptanceEvidence;
    }

    function submitTechnicalPlan(input: SubmitTechnicalPlanInput): Promise<Plan> {
        if (!input.turnId?.trim()) {
            throw new Error("Technical submission requires a live planning turn ID.");
        }
        const submit = (entries: Entry[] = []) =>
            mutate(input.id, input.writer, async (plan) => {
                checkRevision(plan, input.expectedRevision);
                if (input.expectedPlanHash !== undefined) {
                    checkBodyHash(plan.body, input.expectedPlanHash);
                }
                assertPlanningWrite(plan.state);
                if (plan.state.status !== PlanStatuses.DRAFT) {
                    throw new Error(`Technical submission requires a draft Plan, not ${plan.state.status}.`);
                }
                const eligibility = await assertProductEligibility(plan, "submit_technical", {
                    agentName: input.agentName,
                    trustedSubmissionTurn: input.trustedSubmissionTurn,
                });
                const history = productHistoryOrThrow(plan);
                const accepted = history.acceptedRevisions.find(
                    (rev) => rev.productRevisionId === history.currentAcceptedRevisionId,
                );
                if (!accepted || !eligibility.currentAgreementHash) {
                    throw new Error("Accept the current Product Agreement before technical submission.");
                }
                const targetType = input.targetType ?? plan.type;
                if (targetType !== plan.type) {
                    if (plan.type !== "change" || targetType !== "epic") {
                        throw new Error("Only same-ID conversion from a change draft to an Epic is permitted.");
                    }
                    if (input.agentName !== "architect") {
                        throw new Error("Same-ID conversion to an Epic requires Architect.");
                    }
                    if (plan.parentId) {
                        throw new Error("Detach the child Plan before converting it to an Epic.");
                    }
                    const children = entries.filter((entry) => entry.parentId === plan.id);
                    if (children.length) {
                        throw new Error("Remove or move children before converting the Plan type.");
                    }
                }
                const submittedPlanHash = approvalHash(plan.body);
                if (
                    history.phase === "submitted" &&
                    history.submitted &&
                    history.submitted.productRevisionId === accepted.productRevisionId &&
                    history.submitted.agreementHash === eligibility.currentAgreementHash &&
                    history.submitted.submittedByAgent === input.agentName &&
                    history.submitted.submittedPlanHash === submittedPlanHash &&
                    targetType === plan.type
                ) {
                    return plan;
                }
                const next: Plan = {
                    ...plan,
                    type: targetType,
                    productOrigin: true,
                    product: {
                        ...history,
                        phase: "submitted",
                        submitted: {
                            productRevisionId: accepted.productRevisionId,
                            agreementHash: eligibility.currentAgreementHash,
                            submittedAt: input.submittedAt ?? new Date().toISOString(),
                            submittedByAgent: input.agentName,
                            submittedTurnId: input.turnId.trim(),
                            submittedPlanHash,
                        },
                    },
                };
                await storage.save(next, plan);
                return next;
            });
        if (input.targetType !== undefined) {
            return storage.runExclusive("catalog", async () => submit(await list("plan")));
        }
        return submit();
    }

    function reopenProductReview(input: ReopenProductReviewInput): Promise<Plan> {
        return mutate(input.id, input.writer, async (plan) => {
            checkRevision(plan, input.expectedRevision);
            const history = productHistoryOrThrow(plan);
            const reopenedAt = input.reopenedAt ?? new Date().toISOString();
            const running =
                isRunningPlanStatus(plan.state.status) ||
                (plan.state.status === PlanStatuses.ON_HOLD && plan.state.heldFromStatus === PlanStatuses.IN_PROGRESS);
            let next: Plan = {
                ...plan,
                productOrigin: true,
                product: {
                    ...history,
                    phase: "product",
                    submitted: undefined,
                    ...(history.currentAcceptedRevisionId
                        ? { lastReopenedFromRevisionId: history.currentAcceptedRevisionId }
                        : {}),
                    ...(input.reason?.trim() ? { lastReopenedReason: input.reason.trim() } : {}),
                    lastReopenedAt: reopenedAt,
                },
            };
            if (
                !running &&
                (plan.state.status === PlanStatuses.APPROVED ||
                    plan.state.status === PlanStatuses.READY_FOR_WORK ||
                    plan.state.status === PlanStatuses.READY_FOR_DECOMPOSITION)
            ) {
                next = transitionPlan(next, { type: "revise_plan" });
            }
            await storage.save(next, plan);
            return next;
        });
    }

    async function write(input: WritePlan, writer?: PlanWriter, planningCwd?: string): Promise<Plan> {
        const { id, name, body, expectedHash, dependencies, settings } = input;
        if (body !== undefined && !body.trim()) throw new Error("Write a nonempty Markdown body.");
        if (id === undefined) {
            if (writer || expectedHash !== undefined) throw new Error("Specify the saved Plan ID.");
            if (!name?.trim() || body === undefined) throw new Error("Give a new Plan a name and Markdown body.");
            return insert({ ...input, name, body }, undefined, false, planningCwd);
        }
        if (!hasPlanEdits(input)) throw new Error("No Plan changes supplied. Use read_plan to read a saved Plan.");
        const update = async (entries: Entry[] = []) => {
            await find(id, true);
            const children = entries.filter((entry) => entry.parentId === id);
            return mutate(
                id,
                writer,
                async (plan) => {
                    if (body !== undefined || expectedHash !== undefined) checkBodyHash(plan.body, expectedHash);
                    assertPlanningWrite(plan.state);
                    const type = input.type ?? plan.type;
                    const parentId = input.parentId === undefined ? plan.parentId : (input.parentId ?? undefined);
                    const reshape = type !== plan.type || parentId !== plan.parentId;
                    if (reshape) {
                        if (type !== plan.type) {
                            if (isProductPlan(plan)) {
                                throw new Error(
                                    "Cannot change the type of a product-origin Plan through a general edit. Use submitTechnicalPlan for same-ID Epic conversion.",
                                );
                            }
                            if (plan.parentId) throw new Error("Detach the child Plan before changing its type.");
                            if (children.length)
                                throw new Error("Remove or move the children before changing the Plan type.");
                            if (type !== "change" && plan.type !== "change")
                                throw new Error(
                                    "Convert the Plan to a change before choosing a different container type.",
                                );
                        }
                        if (plan.type !== "change" && parentId !== plan.parentId)
                            throw new Error("Only a change can move to another parent.");
                        if (parentId === id) throw new Error("A Plan cannot be its own parent.");
                        await checkParent(entries, type, parentId);
                    }
                    if (dependencies) await checkDependencies(id, dependencies);
                    const nextBody = body ?? plan.body;
                    const edited = nextBody !== plan.body;
                    let next: Plan = {
                        ...plan,
                        type,
                        parentId,
                        name:
                            name !== undefined || parentId !== plan.parentId
                                ? availableName(
                                      name ?? plan.name,
                                      entries.filter((e) => e.id !== id && e.parentId === parentId),
                                  )
                                : plan.name,
                        body: nextBody,
                        dependencies: dependencies ?? plan.dependencies,
                        settings: mergeSettings(plan.settings, settings),
                    };
                    if (next.name !== plan.name) {
                        for (const child of children) await assertWriter(child.id);
                    }
                    if (reshape || (edited && approvalHash(nextBody) !== approvalHash(plan.body)))
                        next = transitionPlan(next, { type: "revise_plan" });
                    if (edited) {
                        next = maybeReopenProductOnChange(next, "Product Agreement changed during edit.");
                        next = maybeClearSubmittedOnTechnicalEdit(next, approvalHash(plan.body));
                        if (next.type === "epic" && plan.epicReplacementLocations)
                            next.epicReplacementLocations = epicReplacementLocations(
                                plan,
                                await replacementBase(plan),
                                nextBody,
                                {
                                    reviewedHash: approvalHash(nextBody),
                                },
                            );
                        await storage.setPreviousBody(
                            id,
                            JSON.stringify({ body: plan.body, hash: planBodyHash(nextBody) }),
                        );
                    }
                    await storage.save(next, plan);
                    return next;
                },
                children.map((entry) => entry.id),
            );
        };
        if (
            name !== undefined ||
            input.type !== undefined ||
            input.parentId !== undefined ||
            dependencies !== undefined
        ) {
            return storage.runExclusive("catalog", async () => update(await list("plan")));
        }
        return await update();
    }

    async function checkParent(entries: Entry[], type: PlanType, parentId?: string) {
        if (parentId === undefined) return;
        const parent = await readPlan(resolve(entries, parentId, true));
        if (parent.type === "change" || parent.parentId || type !== "change")
            throw new Error("A child change needs an Epic or Sequence parent.");
        if (parent.type === "sequence" && parent.state.status === PlanStatuses.VERIFIED)
            throw new Error("Cannot add a child to a Verified Sequence.");
    }

    function insert(input: NewPlan, sourceKey?: string, archived = false, planningCwd?: string, productOrigin = false) {
        return storage.runExclusive("catalog", async () => {
            if (sourceKey) {
                for (const entry of await allPlans()) {
                    const saved = await readPlan(entry);
                    if (saved.sourceKey === sourceKey) return saved;
                }
            }
            const checkout =
                planningCwd && !input.parentId ? await projectGit.planningCheckoutAt(project, planningCwd) : undefined;
            const requestedName = input.name?.trim();
            const pending = checkout?.pendingPlanId;
            const retryId = pending ?? (requestedName === checkout?.firstDraftName ? checkout?.planId : undefined);
            if (retryId) {
                if (checkout?.firstDraftName !== undefined && requestedName !== checkout.firstDraftName)
                    throw new Error("Finish saving the first Plan in this checkout before creating another.");
                const saved = (await allPlans()).find(({ id }) => id === retryId);
                if (saved) return await readPlan(saved);
                if (!pending) throw new Error("The first Plan in this checkout could not be found.");
            }
            const entries = await list("plan", archived);
            const type = input.type ?? "change";
            const parentId = input.parentId ?? undefined;
            await checkParent(entries, type, parentId);
            const name = availableName(
                input.name,
                entries.filter((e) => e.parentId === parentId),
            );
            const plan: Plan = {
                id: pending ?? randomUUID(),
                kind: "plan",
                name,
                archived,
                ...(archived && { archivedAt: new Date().toISOString() }),
                ...(sourceKey && { sourceKey }),
                type,
                parentId,
                body: input.body,
                dependencies: input.dependencies ?? [],
                settings: mergeSettings(
                    checkout && type !== "epic" && !parentId ? { targetBranch: checkout.targetBranch } : {},
                    input.settings,
                ),
                state: initialState(),
                ...(productOrigin && {
                    productOrigin: true as const,
                    product: initialProductHistory(),
                }),
            };
            await checkDependencies(plan.id, plan.dependencies);
            if (checkout && !checkout.planId)
                await openRegistry(project).reserveCheckout(checkout.id, plan.id, requestedName ?? name, pending);
            await storage.save(plan);
            return plan;
        });
    }
    async function checkDependencies(id: string, dependencies: string[]) {
        if (!dependencies.length) return;
        const entries = await allPlans();
        const pending = [...dependencies];
        const seen = new Set<string>();
        while (pending.length) {
            const dep = pending.pop()!;
            if (dep === id) throw new Error("A Plan cannot depend on itself, even indirectly.");
            if (seen.has(dep)) continue;
            seen.add(dep);
            const saved = await readPlan(resolve(entries, dep, true));
            pending.push(...saved.dependencies);
        }
    }
    async function dependencyStates(plan: Plan): Promise<PlanDependency[]> {
        if (!plan.dependencies.length) return [];
        const entries = await allPlans();
        return Promise.all(
            plan.dependencies.map(async (id) => {
                const entry = entries.find((e) => e.id === id);
                return { id, name: entry?.name, status: entry ? (await readPlan(entry)).state.status : null };
            }),
        );
    }
    async function readContext(plan: Plan) {
        const type = plan.type === "change" ? "plan" : plan.type;
        const active =
            plan.parentId || plan.dependencies.length || type !== "plan" ? await storage.listPlanSummaries(false) : [];
        const byId = new Map(active.map((entry) => [entry.id, entry]));
        if ((plan.parentId && !byId.has(plan.parentId)) || plan.dependencies.some((id) => !byId.has(id))) {
            for (const entry of await storage.listPlanSummaries(true)) {
                if (!byId.has(entry.id)) byId.set(entry.id, entry);
            }
        }
        let parent = plan.parentId ? byId.get(plan.parentId) : undefined;
        // A valid summary does not guarantee the parent body can be opened.
        if (parent && (parent.status === null || !(await readPlan(parent).catch(() => null)))) parent = undefined;
        const children =
            type === "plan"
                ? []
                : active
                      .filter(({ parentId }) => parentId === plan.id)
                      .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.name.localeCompare(b.name))
                      .map(({ id, name, title, status, order }) => ({ id, name, title, status, order }));
        return {
            id: plan.id,
            name: plan.name,
            hash: planBodyHash(plan.body),
            status: plan.state.status,
            parentId: plan.parentId ?? null,
            type,
            parent: parent ? { id: parent.id, title: parent.title } : null,
            children,
            dependencies: plan.dependencies.map((id) => {
                const entry = byId.get(id);
                return { id, name: entry?.name, status: entry?.status ?? null };
            }),
        };
    }
    function transitionPlan(plan: Plan, event: PlanEvent, previousBody = plan.body) {
        const state = transition(
            plan.state,
            plan.type === "epic" && event.type === "accept_deviation"
                ? { ...event, requiresIntegrationReview: true }
                : event,
        );
        const next = { ...plan, state };
        if (plan.type === "epic" && event.type === "accept_deviation" && state !== plan.state)
            next.epicReplacementLocations = epicReplacementLocations(plan, previousBody, event.body, event);
        if (
            state.status === PlanStatuses.DRAFT ||
            (state.status === PlanStatuses.USER_VERIFIED && !isUserVerifiedWithoutChanges(state)) ||
            state.status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION ||
            event.type === "begin_execution_reset" ||
            event.type === "restart_execution"
        )
            delete next.validationCheckpoint;
        if (event.type === "finish_execution_reset" && state.status === PlanStatuses.DRAFT)
            delete next.validationCounts;
        return next;
    }
    async function readPreviousBody(plan: Plan) {
        const raw = await storage.previousBody(plan.id);
        const previous: PreviousBody | undefined = raw ? JSON.parse(raw) : undefined;
        if (previous?.hash === planBodyHash(plan.body)) return previous.body;
    }
    async function replacementBase(plan: Plan) {
        const locations = plan.epicReplacementLocations;
        if (locations && locations.bodyHash !== planBodyHash(plan.body))
            return (await readPreviousBody(plan)) ?? plan.body;
        return plan.body;
    }
    async function apply(plan: Plan, event: PlanEvent) {
        if (event.type === "decide_findings")
            throw new Error("Use saveFindingDecisions to record Epic finding decisions.");
        const next =
            event.type === "accept_deviation"
                ? transitionPlan(
                      { ...plan, body: event.body },
                      event,
                      event.supersededRequirement ? plan.body : await replacementBase(plan),
                  )
                : transitionPlan(plan, event);
        await storage.save(next, plan);
        if (event.type === "approve" || event.type === "accept_deviation") await storage.setPreviousBody(plan.id);
        return next;
    }
    function approve(ref: string, reviewedHash: string, writer?: PlanWriter) {
        return mutate(ref, writer, async (plan) => {
            await assertProductEligibility(plan, "technical_review");
            return apply(plan, { type: "approve", body: plan.body, reviewedHash });
        });
    }
    function decideDeviation(ref: string, reviewedHash: string, reason: string | null, writer?: PlanWriter) {
        return mutate(ref, writer, async (plan) => {
            if (reason !== null) await assertProductEligibility(plan, "technical_review");
            return apply(
                plan,
                reason === null
                    ? { type: "decline_deviation", body: plan.body, reviewedHash }
                    : { type: "accept_deviation", body: plan.body, reviewedHash, reason },
            );
        });
    }
    function saveConfirmedDeviation(
        writer: PlanWriter,
        expectedRevision: string,
        body: string,
        reason: string,
        replacement?: { supersededRequirement: string; replacementRequirement: string },
    ) {
        return mutate(writer.id, writer, async (plan) => {
            if (planRevision(plan) !== expectedRevision) throw new PlanReviewConflict();
            await assertProductEligibility({ ...plan, body }, "technical_review");
            return apply(plan, {
                type: "accept_deviation",
                body,
                reviewedHash: approvalHash(body),
                reason,
                supersededRequirement: replacement?.supersededRequirement,
                replacementRequirement: replacement?.replacementRequirement,
            });
        });
    }
    function saveFindingDecisions(
        writer: PlanWriter,
        expectedRevision: string,
        decisions: readonly EpicFindingDecision[],
    ) {
        return mutate(writer.id, writer, async (plan) => {
            if (planRevision(plan) !== expectedRevision)
                throw new PlanReviewConflict("Plan changed. Refresh the Plan before continuing.");
            if (plan.type !== "epic") throw new Error("Only an Epic can record finding decisions.");
            const next = { ...plan, state: transition(plan.state, { type: "decide_findings", decisions }) };
            await storage.save(next, plan);
            return next;
        });
    }
    function saveReview({ documents, approved, deviationReason }: PlanReviewDecision) {
        const ids = documents.map(({ writer }) => writer.id);
        const primaryId = ids[0];
        if (!primaryId || new Set(ids).size !== ids.length) throw new Error("A review needs distinct Plan IDs.");
        return storage.runExclusive("catalog", () =>
            withPlanLocks(storage, ids, async () => {
                const entries = await list("plan");
                const current = await Promise.all(
                    documents.map(async ({ writer, expectedRevision }) => {
                        await assertWriter(writer.id, writer);
                        const entry = entries.find(({ id }) => id === writer.id);
                        const plan = entry && (await readPlan(entry));
                        if (!plan || planRevision(plan) !== expectedRevision) throw new PlanReviewConflict();
                        return plan;
                    }),
                );
                const children =
                    current[0].type === "sequence" ? entries.filter(({ parentId }) => parentId === primaryId) : [];
                if (children.length !== ids.length - 1 || children.some(({ id }) => !ids.includes(id)))
                    throw new PlanReviewConflict();

                const previousEpicBody = current[0].type === "epic" ? await replacementBase(current[0]) : undefined;
                const updates = current.map((plan, index) => {
                    const body = documents[index].body ?? plan.body;
                    const edited = body !== plan.body;
                    if (edited) assertPlanningWrite(plan.state);
                    const reviewedHash = approvalHash(body);
                    const changed = plan.state.approvedHash !== null && plan.state.approvedHash !== reviewedHash;
                    let next = edited ? { ...plan, body } : plan;
                    if (edited) {
                        next = maybeReopenProductOnChange(next, "Product Agreement changed during review.");
                        next = maybeClearSubmittedOnTechnicalEdit(next, approvalHash(plan.body));
                        if (previousEpicBody !== undefined && plan.epicReplacementLocations && !(changed && approved))
                            next.epicReplacementLocations = epicReplacementLocations(plan, previousEpicBody, body, {
                                reviewedHash,
                            });
                    }
                    if (changed && approved !== undefined) {
                        next = transitionPlan(
                            next,
                            approved
                                ? {
                                      type: "accept_deviation",
                                      body,
                                      reviewedHash,
                                      reason:
                                          deviationReason?.trim() || "User accepted the changed Plan during review.",
                                  }
                                : { type: "decline_deviation", body, reviewedHash },
                            previousEpicBody,
                        );
                    } else if (approved) {
                        next = transitionPlan(next, { type: "approve", body, reviewedHash });
                    }
                    const delivery = documents[index].delivery;
                    if (approved && delivery) next = { ...next, state: { ...next.state, approvedDelivery: delivery } };
                    if (index === 0 && approved && next.type === "epic" && next.state.status === PlanStatuses.APPROVED)
                        next = transitionPlan(next, {
                            type: "set_status",
                            status: PlanStatuses.READY_FOR_DECOMPOSITION,
                        });
                    return { plan, next, edited };
                });
                // Check product eligibility for EVERY document in the group before writing ANY document.
                if (approved) {
                    const nextById = new Map(updates.map(({ next }) => [next.id, next]));
                    for (const { plan: original, next } of updates) {
                        const parentNext = original.parentId ? nextById.get(original.parentId) : undefined;
                        if (parentNext) {
                            const parentEligibility = evaluateProductEligibility({
                                productOrigin: parentNext.productOrigin,
                                product: parentNext.product,
                                body: parentNext.body,
                                prototypeRefs: activePrototypeRefs(parentNext),
                                action: "technical_review",
                                status: parentNext.state.status,
                                heldFromStatus: parentNext.state.heldFromStatus,
                            });
                            const stillRunning =
                                isRunningPlanStatus(original.state.status) ||
                                (original.state.status === PlanStatuses.ON_HOLD &&
                                    original.state.heldFromStatus === PlanStatuses.IN_PROGRESS);
                            if (!parentEligibility.eligible && !stillRunning) {
                                throw new Error(
                                    parentEligibility.message ??
                                        `Parent Plan "${parentNext.name}" is not eligible for approval.`,
                                );
                            }
                        }
                        await assertProductEligibility(next, "technical_review");
                    }
                }
                for (const { plan, next, edited } of updates) {
                    if (next === plan) continue;
                    if (edited && !approved)
                        await storage.setPreviousBody(
                            plan.id,
                            JSON.stringify({ body: plan.body, hash: planBodyHash(next.body) }),
                        );
                    await storage.save(next, plan);
                    if (approved) await storage.setPreviousBody(plan.id);
                }
                return updates[0].next;
            }),
        );
    }
    async function review(ref: string) {
        const plan = await get(ref);
        const hash = approvalHash(plan.body);
        const approved = plan.state.approvedHash;
        return {
            plan,
            hash,
            changed: approved !== null && approved !== hash,
            previousBody: approved !== hash ? await readPreviousBody(plan) : undefined,
        };
    }
    function checkRevision(plan: Plan, expected?: string) {
        if (expected !== undefined && planRevision(plan) !== expected)
            throw new Error("Plan changed. Refresh the Plan before continuing.");
    }
    async function startEvent(plan: Plan, expected?: string, execution?: PlanExecution): Promise<PlanEvent> {
        checkRevision(plan, expected);
        const runningResume =
            plan.state.status === PlanStatuses.IN_PROGRESS ||
            (plan.state.status === PlanStatuses.ON_HOLD && plan.state.heldFromStatus === PlanStatuses.IN_PROGRESS);
        await assertProductEligibility(plan, runningResume ? "resume" : "start");
        if (plan.parentId && (await readPlan(await find(plan.parentId, true))).state.status === PlanStatuses.ON_HOLD)
            throw new Error("Resume the parent Plan before starting a child.");
        return {
            type: "start",
            executionId: randomUUID(),
            execution,
            body: plan.body,
            dependencies: await dependencyStates(plan),
        };
    }
    function checkStart(writer: PlanWriter, expectedRevision?: string) {
        return mutate(writer.id, writer, async (plan) => {
            transition(plan.state, await startEvent(plan, expectedRevision));
            return plan;
        });
    }
    function start(writer: PlanWriter, expectedRevision?: string, execution?: PlanExecution) {
        return mutate(writer.id, writer, async (plan) =>
            apply(plan, await startEvent(plan, expectedRevision, execution)),
        );
    }
    function restartExecution(writer: PlanWriter, expectedRevision: string, startCommit: string) {
        return mutate(writer.id, writer, (plan) => {
            checkRevision(plan, expectedRevision);
            if (approvalHash(plan.body) !== plan.state.approvedHash)
                throw new Error("Confirm the changed Plan before restarting execution.");
            return apply(plan, { type: "restart_execution", executionId: randomUUID(), startCommit });
        });
    }
    function resetExecution(
        writer: PlanWriter,
        expectedRevision: string,
        prepareReset: (plan: Plan) => Promise<() => Promise<void>>,
    ) {
        return mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            if (!canResetPlanExecution(plan)) throw new Error("This Plan cannot reset its execution worktree.");
            if (approvalHash(plan.body) !== plan.state.approvedHash)
                throw new Error("Confirm the changed Plan before resetting execution.");
            const restoreCheckout = await prepareReset(plan);
            const pending = plan.state.executionResetPending
                ? plan
                : await apply(plan, { type: "begin_execution_reset", executionId: randomUUID() });
            try {
                checkRevision(await readPlan(pending), planRevision(pending));
                await restoreCheckout();
                return await apply(pending, { type: "finish_execution_reset" });
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`The worktree reset is unfinished. Inspect it and confirm the reset again. ${detail}`, {
                    cause: error,
                });
            }
        });
    }
    function saveValidationCheckpoint(
        writer: PlanWriter,
        checkpoint: string | undefined,
        expectedRevision: string,
        measurements: readonly ValidationMeasurement[] = [],
    ) {
        return mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            if (plan.state.approvedHash !== approvalHash(plan.body))
                throw new Error("Confirm the changed Plan before proceeding.");
            const next = { ...plan, validationCheckpoint: checkpoint };
            if (measurements.length)
                next.validationCounts = addValidationMeasurements(plan.validationCounts, measurements);
            await storage.save(next, plan);
            return next;
        });
    }
    async function advance(writer: PlanWriter, event: ProgressEvent, expectedRevision?: string) {
        const next = await mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            const recovery =
                event.type === "reset_to_draft" ||
                event.type === "return_to_planning" ||
                (event.type === "set_status" &&
                    (event.status === PlanStatuses.ON_HOLD ||
                        event.status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION));
            if (
                event.type === "manual_move" ||
                (event.type === "set_status" &&
                    (event.status === PlanStatuses.READY_FOR_WORK ||
                        event.status === PlanStatuses.READY_FOR_DECOMPOSITION))
            ) {
                await assertProductEligibility(plan, "manual_advance");
            }
            if (!recovery && plan.state.approvedHash && approvalHash(plan.body) !== plan.state.approvedHash)
                throw new Error("Confirm the changed Plan before proceeding.");
            return apply(plan, event);
        });
        if (event.type === "verify" && next.parentId) await getById(next.parentId);
        return next;
    }
    function attach(ref: string, bytes: Uint8Array, writer?: PlanWriter) {
        const content = Uint8Array.from(bytes);
        return mutate(ref, writer, async (plan) => {
            const digest = createHash("sha256").update(content).digest("hex");
            await storage.putAttachment(plan, digest, content);
            return digest;
        });
    }
    async function attachment(ref: string, digest: string) {
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid attachment digest");
        return storage.readAttachment(await find(ref), digest);
    }
    async function saveManualQa(writer: PlanWriter, markdown: string): Promise<boolean> {
        if (!markdown.trim()) throw new Error("The checklist is empty.");
        return await mutate(writer.id, writer, async (plan) => {
            if (plan.manualQaAttachment) return false;
            const bytes = new TextEncoder().encode(markdown);
            const digest = createHash("sha256").update(bytes).digest("hex");
            await storage.putAttachment(plan, digest, bytes);
            await storage.save({ ...plan, manualQaAttachment: digest }, plan);
            return true;
        });
    }
    async function manualQa(ref: string): Promise<string | undefined> {
        const plan = await get(ref);
        if (plan.manualQaAttachment)
            return new TextDecoder().decode(await attachment(plan.id, plan.manualQaAttachment));
    }
    function saveDeliveryReport(writer: PlanWriter, json: string, expectedRevision?: string): Promise<Plan> {
        return mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            const bytes = new TextEncoder().encode(json);
            const digest = createHash("sha256").update(bytes).digest("hex");
            await storage.putAttachment(plan, digest, bytes);
            if (plan.deliveryReportAttachment === digest) return plan;
            const next = { ...plan, deliveryReportAttachment: digest };
            await storage.save(next, plan);
            return next;
        });
    }
    async function deliveryReport(ref: string): Promise<string | undefined> {
        const plan = await get(ref);
        if (plan.deliveryReportAttachment)
            return new TextDecoder().decode(await attachment(plan.id, plan.deliveryReportAttachment));
    }
    const MAX_PROTOTYPE_BYTES = 8 * 1024 * 1024;
    function normalizePrototypeItems(items: PrototypeScreen[] | PrototypeState[], label: string): PrototypeScreen[] {
        if (!Array.isArray(items)) throw new Error(`Prototype ${label} must be an array.`);
        const seen = new Set<string>();
        const normalized: PrototypeScreen[] = [];
        for (const item of items) {
            if (!item || typeof item.id !== "string" || !validDocumentId(item.id)) {
                throw new Error(`Invalid prototype ${label} ID: ${String(item?.id)}`);
            }
            const trimmedLabel = typeof item.label === "string" ? item.label.trim() : "";
            if (!trimmedLabel) {
                throw new Error(`Prototype ${label} "${item.id}" requires a non-empty label.`);
            }
            if (seen.has(item.id)) {
                throw new Error(`Duplicate prototype ${label} ID: "${item.id}".`);
            }
            seen.add(item.id);
            normalized.push({ id: item.id, label: trimmedLabel });
        }
        return normalized;
    }
    function prototypeManifestKey(manifest: {
        title: string;
        screens: PrototypeScreen[];
        states: PrototypeState[];
        initHook?: string;
    }): string {
        return JSON.stringify({
            title: manifest.title,
            screens: manifest.screens,
            states: manifest.states,
            initHook: manifest.initHook ?? null,
        });
    }
    function submitPrototype(
        ref: string,
        input: SubmitPrototypeInput,
        writer?: PlanWriter,
        expectedRevision?: string,
    ): Promise<SubmitPrototypeResult> {
        if (!validDocumentId(input.prototypeId)) {
            throw new Error(`Invalid prototype ID: ${input.prototypeId}`);
        }
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) throw new Error("Prototype title must not be empty.");
        if (typeof input.html !== "string" || !input.html.trim()) {
            throw new Error("Prototype HTML must not be empty.");
        }
        if (Buffer.byteLength(input.html, "utf8") > MAX_PROTOTYPE_BYTES) {
            throw new Error(`Prototype HTML exceeds ${MAX_PROTOTYPE_BYTES} bytes.`);
        }
        if (input.scope !== undefined && input.scope !== "product" && input.scope !== "technical") {
            throw new Error(`Invalid prototype scope: "${String(input.scope)}".`);
        }
        const screens = normalizePrototypeItems(input.screens ?? [], "screen");
        const states = normalizePrototypeItems(input.states ?? [], "state");
        const initHook = input.initHook !== undefined ? input.initHook.trim() : undefined;
        if (initHook !== undefined && !/^[a-zA-Z_$][a-zA-Z0-9_$.]{0,63}$/.test(initHook)) {
            throw new Error(`Invalid prototype initHook: "${initHook}".`);
        }
        const digest = createHash("sha256").update(input.html, "utf8").digest("hex");
        const targetManifest = prototypeManifestKey({ title, screens, states, initHook });
        return mutate(ref, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            const existingMeta = validatePrototypesMetadata(plan.prototypes) ?? { version: 1 as const, items: [] };
            const existingEntry = existingMeta.items.find((item) => item.prototypeId === input.prototypeId);
            if (existingEntry && input.scope !== undefined) {
                const existingScope = existingEntry.scope ?? "product";
                if (input.scope !== existingScope) {
                    throw new Error(
                        `Prototype "${input.prototypeId}" already exists with scope "${existingScope}". Retire it or use a new prototypeId instead of changing scope.`,
                    );
                }
            }
            const matchingRevision = existingEntry?.revisions.find(
                (rev) => rev.digest === digest && prototypeManifestKey(rev) === targetManifest,
            );
            if (matchingRevision && existingEntry) {
                if (existingEntry.retiredAt) {
                    const updatedItems = existingMeta.items.map((item) =>
                        item.prototypeId === input.prototypeId
                            ? {
                                  prototypeId: item.prototypeId,
                                  title: item.title,
                                  ...(item.scope ? { scope: item.scope } : {}),
                                  revisions: item.revisions,
                              }
                            : item,
                    );
                    const next = maybeReopenProductOnChange(
                        { ...plan, prototypes: { version: 1, items: updatedItems } },
                        `Prototype "${input.prototypeId}" was restored.`,
                    );
                    await storage.save(next, plan);
                }
                return {
                    ref: { planId: plan.id, prototypeId: input.prototypeId, revisionId: matchingRevision.revisionId },
                    revision: matchingRevision,
                    deduplicated: true,
                };
            }
            const usedRevisionIds = new Set(existingEntry?.revisions.map((rev) => rev.revisionId) ?? []);
            let nextNumber = (existingEntry?.revisions.length ?? 0) + 1;
            let revisionId = `rev-${nextNumber}`;
            while (usedRevisionIds.has(revisionId)) {
                nextNumber += 1;
                revisionId = `rev-${nextNumber}`;
            }
            await storage.putPrototype(plan, input.prototypeId, revisionId, input.html);
            const newRevision: PrototypeRevision = {
                revisionId,
                title,
                screens,
                states,
                ...(initHook ? { initHook } : {}),
                digest,
                submittedAt: new Date().toISOString(),
            };
            const scope = existingEntry ? existingEntry.scope : input.scope === "technical" ? "technical" : undefined;
            const updatedEntry: PrototypeEntry = existingEntry
                ? {
                      prototypeId: existingEntry.prototypeId,
                      title,
                      ...(scope ? { scope } : {}),
                      revisions: [...existingEntry.revisions, newRevision],
                  }
                : {
                      prototypeId: input.prototypeId,
                      title,
                      ...(scope ? { scope } : {}),
                      revisions: [newRevision],
                  };
            const updatedItems = existingEntry
                ? existingMeta.items.map((item) => (item.prototypeId === input.prototypeId ? updatedEntry : item))
                : [...existingMeta.items, updatedEntry];
            const next = maybeReopenProductOnChange(
                {
                    ...plan,
                    prototypes: { version: 1, items: updatedItems },
                },
                `Prototype "${input.prototypeId}" changed to ${revisionId}.`,
            );
            await storage.save(next, plan);
            return {
                ref: { planId: plan.id, prototypeId: input.prototypeId, revisionId },
                revision: newRevision,
                deduplicated: false,
            };
        });
    }
    async function listPrototypes(ref: string, options?: { includeRetired?: boolean }): Promise<PrototypeListItem[]> {
        const plan = await get(ref);
        const meta = validatePrototypesMetadata(plan.prototypes);
        if (!meta) return [];
        return meta.items
            .filter((item) => options?.includeRetired || !item.retiredAt)
            .map((item) => ({
                prototypeId: item.prototypeId,
                title: item.title,
                ...(item.scope ? { scope: item.scope } : {}),
                ...(item.retiredAt ? { retiredAt: item.retiredAt } : {}),
                latestRevision: item.revisions[item.revisions.length - 1],
                revisions: [...item.revisions],
            }));
    }
    async function readPrototype(
        ref: PrototypeRevisionRef,
        options?: { requestingPlanId?: string },
    ): Promise<ReadPrototypeResult> {
        if (!validDocumentId(ref.planId)) throw new Error(`Invalid Plan ID: ${ref.planId}`);
        if (!validDocumentId(ref.prototypeId)) throw new Error(`Invalid prototype ID: ${ref.prototypeId}`);
        if (!validDocumentId(ref.revisionId)) throw new Error(`Invalid revision ID: ${ref.revisionId}`);
        const plan = await getById(ref.planId);
        if (options?.requestingPlanId && options.requestingPlanId !== plan.id) {
            const requester = await getById(options.requestingPlanId);
            if (requester.parentId !== plan.id) {
                throw new Error(
                    `Cross-Plan prototype access denied: ${options.requestingPlanId} cannot read ${plan.id}.`,
                );
            }
        }
        const meta = validatePrototypesMetadata(plan.prototypes);
        const entry = meta?.items.find((item) => item.prototypeId === ref.prototypeId);
        if (!entry) throw new Error(`Prototype "${ref.prototypeId}" not found on Plan "${plan.id}".`);
        const revision = entry.revisions.find((rev) => rev.revisionId === ref.revisionId);
        if (!revision) {
            throw new Error(
                `Prototype "${ref.prototypeId}" revision "${ref.revisionId}" not found on Plan "${plan.id}".`,
            );
        }
        const html = await storage.readPrototype(plan, entry.prototypeId, revision.revisionId);
        const actualDigest = createHash("sha256").update(html, "utf8").digest("hex");
        if (actualDigest !== revision.digest) {
            throw new Error(
                `Prototype "${entry.prototypeId}" revision "${revision.revisionId}" failed integrity check.`,
            );
        }
        return {
            ref: { planId: plan.id, prototypeId: entry.prototypeId, revisionId: revision.revisionId },
            title: entry.title,
            ...(entry.scope ? { scope: entry.scope } : {}),
            revision,
            html,
            ...(entry.retiredAt ? { retiredAt: entry.retiredAt } : {}),
        };
    }
    function retirePrototype(
        ref: string,
        prototypeId: string,
        writer?: PlanWriter,
        expectedRevision?: string,
    ): Promise<Plan> {
        if (!validDocumentId(prototypeId)) throw new Error(`Invalid prototype ID: ${prototypeId}`);
        return mutate(ref, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            const meta = validatePrototypesMetadata(plan.prototypes);
            const entry = meta?.items.find((item) => item.prototypeId === prototypeId);
            if (!meta || !entry) throw new Error(`Prototype "${prototypeId}" not found on Plan "${plan.id}".`);
            if (entry.retiredAt) return plan;
            const retiredAt = new Date().toISOString();
            const updatedItems = meta.items.map((item) =>
                item.prototypeId === prototypeId ? { ...item, retiredAt } : item,
            );
            const next = maybeReopenProductOnChange(
                { ...plan, prototypes: { version: 1, items: updatedItems } },
                `Prototype "${prototypeId}" was retired.`,
            );
            await storage.save(next, plan);
            return next;
        });
    }
    async function summaries(archived = false) {
        const entries = await storage.listPlanSummaries(archived);
        if (archived) return entries;
        for (const entry of entries) {
            if (
                entry.type === "sequence" &&
                (entry.status === PlanStatuses.APPROVED || entry.status === PlanStatuses.READY_FOR_WORK) &&
                allChildrenVerified(entries, entry.id)
            ) {
                const plan = await reconcileSequence(await readPlan(entry), entries);
                entry.status = plan.state.status;
            }
        }
        return entries;
    }
    const plans = {
        list: (archived = false) => list("plan", archived),
        summaries,
        get,
        getById,
        readSavedById,
        async *readSavedPlans() {
            for (const entry of await allPlans()) yield await readPlan(entry);
        },
        readContext,
        write,
        import: (input: ImportPlan) => insert(input, input.sourceKey, input.archived),
        attach,
        attachment,
        saveManualQa,
        manualQa,
        saveDeliveryReport,
        deliveryReport,
        submitPrototype,
        listPrototypes,
        readPrototype,
        retirePrototype,
        beginProductDraft,
        acceptProductRevision,
        readProductAcceptance,
        submitTechnicalPlan,
        reopenProductReview,
        productEligibility: async (
            ref: string,
            action: ProductEligibilityAction,
            options?: { agentName?: string; trustedSubmissionTurn?: boolean },
        ) => checkProductEligibility(await get(ref), action, options),
        lock,
        unlock,
        clearLock,
        approve,
        review,
        saveReview,
        saveConfirmedDeviation,
        saveFindingDecisions,
        decideDeviation,
        /** Protect maintenance of external resources without editing an active or archived Plan. */
        withMaintenanceWriter: <T>(writer: PlanWriter, operation: (plan: Plan) => Promise<T>) =>
            storage.runExclusive(writer.id, async () => {
                await assertWriter(writer.id, writer);
                return await operation(await readSavedById(writer.id));
            }),
        checkWriter: (writer: PlanWriter, expectedHash?: string) =>
            mutate(writer.id, writer, (plan) => {
                if (expectedHash !== undefined) checkBodyHash(plan.body, expectedHash);
                return Promise.resolve(plan);
            }),
        saveValidationCheckpoint,
        dependencyStates,
        checkStart,
        start,
        restartExecution,
        resetExecution,
        advance,
        ...management(project, storage, find, readPlan, assertWriter, availableName),
    };
    const workRecords = records(storage, project.id);
    return { plans, workRecords };
}

interface PreviousBody {
    body: string;
    hash: string;
}
type NewPlan = Omit<WritePlan, "id" | "name" | "body" | "expectedHash"> & { name: string; body: string };
export interface ImportPlan extends NewPlan {
    sourceKey?: string;
    archived?: boolean;
}
export type ProgressEvent = Exclude<
    PlanEvent,
    | { type: "start" | "approve" | "accept_deviation" | "decline_deviation" | "decide_findings" }
    | { type: "restart_execution" | "begin_execution_reset" | "finish_execution_reset" }
>;
export type PlanStore = ReturnType<typeof openPlanStore>;
