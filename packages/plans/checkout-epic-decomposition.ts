import { createHash } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { removeContainedCopy } from "@runwield/resources/fs";
import { projects, type ProjectId } from "@runwield/projects";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { checkoutPlanning } from "./checkout-planning.ts";
import { checkoutPlanUpdates } from "./checkout-plan-updates.ts";
import { checkoutWorkflowPreparation } from "./checkout-workflow-preparation.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import { listControllerDocumentWorktrees } from "./workflow-controller.ts";
import { getTransitionJournalDir } from "./transition-journal.ts";
import { listRetainedEpicDecompositionFamily } from "./active-plan-catalog.ts";
import { currentRetainedCheckoutSource } from "./retained-checkout.ts";
import type { ChildFeaturePlanDescriptor, ChildPlanWriteOptions } from "./authoring.ts";
import {
    checkoutEpicBranches,
    type CheckoutEpicBranchReady,
    type RetainedEpicBranchAuthority,
} from "./checkout-epic-branches.ts";
import { recordPlanEvent, recordProjectPlanEvent } from "./checkout-lifecycle-events.ts";
import { withOrderedTransitionResources, withPlanCatalogLock } from "./checkout-locks.ts";
import { readExactRetainedPlanMarkdown, writeExactRetainedPlanMarkdown } from "./checkout-markdown.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { prepareWorktreeRegistry } from "./checkout-worktree-registry.ts";
import { runEpicDecompositionFinalizeTransition } from "./checkout-transitions.ts";
import { decompositionChildren, type RetainedChildWrite } from "./decomposition-children.ts";
import {
    getPlanRevisionForText,
    isEpicPlan,
    isPlannedChangeClassification,
    normalizePlanId,
    parsePlanFrontMatter,
    PLANS_DIR_NAME,
} from "./format.ts";
import { inspectLocalHomeStore, withLocalProjectAction } from "./local-plan-owner.ts";
import type { SavedChildFeaturePlan } from "./operation-receipts.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { StalePlanWriteError, targetEpicChildIdentityMismatchMessage } from "./store-errors.ts";

type DraftRevisions = Pick<ChildPlanWriteOptions, "expectedRevision" | "expectedRevisions">;

interface FinalizedDecomposition {
    status: "ready_for_work";
    childNames: string[];
    writeResults: SavedChildFeaturePlan[];
    alreadyReady: boolean;
    branch?: CheckoutEpicBranchReady | { kind: "failed"; message: string };
}

/** Durable authority for a live or resumed Slicer tool. */
export interface EpicDecompositionIdentity {
    projectId: ProjectId;
    planId: string;
    planName: string;
}

const changedEpicIdentity = "The Epic identity changed. Reopen the original Epic before finalizing.";

function projectIdForDecomposition(cwd: string): ProjectId | undefined {
    const owner = currentPackageProject() ?? currentRetainedCheckoutSource();
    if (owner) return owner.projectId;
    const local = inspectLocalHomeStore(cwd);
    return local.kind === "local" ? local.identity.projectId : undefined;
}

/** Return branch-aware family facts and the very Epic document used to bind Slicer. */
async function observe(cwd: string, planName: string) {
    let location = await checkoutPlanLocations.inspect(cwd, planName);
    let plan = location.plan;
    if (!plan) throw new Error(`Epic plan not found: ${planName}`);
    if (!isEpicPlan(plan.attrs)) throw new Error(`Plan is not a PROJECT Epic: ${planName}`);
    const projectId = projectIdForDecomposition(cwd);
    if (!projectId) throw new Error("Cannot bind the Epic without a saved Project identity.");
    const planId =
        plan.attrs.planId ??
        (await ensurePlanIdentity(location.documentRoot, planName, { expectedRevision: plan.revision })).planId;
    if (!plan.attrs.planId) {
        location = await checkoutPlanLocations.inspect(cwd, planName);
        plan = location.plan;
        if (!plan || plan.attrs.planId !== planId) throw new Error(changedEpicIdentity);
    }
    const family =
        inspectLocalHomeStore(cwd).kind === "retained-checkout"
            ? (await listRetainedEpicDecompositionFamily(location.documentRoot, planName, plan)).children
            : await checkoutPlanDocuments.open(cwd).children(planName);
    return {
        identity: { projectId, planId, planName },
        epic: { attrs: plan.attrs, body: plan.body, markdown: plan.markdown, revision: plan.revision },
        children: family
            .filter(({ attrs }) => isPlannedChangeClassification(attrs.classification))
            .map(({ name, attrs }) => ({ name, attrs })),
    };
}

async function identify(cwd: string, planName: string): Promise<EpicDecompositionIdentity> {
    return (await observe(cwd, planName)).identity;
}

type RetainedDecompositionFamily = Awaited<ReturnType<typeof listRetainedEpicDecompositionFamily>>;

async function retainedNames(cwd: string, family: RetainedDecompositionFamily): Promise<string[]> {
    const attempts = await listControllerDocumentWorktrees(projects.checkout.primaryRoot(cwd));
    return [
        ...family.children.map(({ name }) => name),
        ...family.unverifiedCheckoutNames,
        ...attempts.map(({ planName }) => planName),
    ];
}

/** A proposed member may not claim a different child already committed at that path. */
function assertTargetChildOwnership(
    name: string,
    parentName: string,
    family: RetainedDecompositionFamily,
    selected?: Pick<RetainedDecompositionFamily["children"][number], "attrs" | "path"> & { markdown?: string },
) {
    const targetMarkdown = family.occupiedTargetPlans.get(name);
    if (targetMarkdown === undefined) return;
    const target = parsePlanFrontMatter(targetMarkdown).attrs;
    const sameDocument = target.planId
        ? target.planId === selected?.attrs.planId
        : selected?.markdown === targetMarkdown || selected?.path.endsWith(`:${PLANS_DIR_NAME}/${name}.md`);
    if (target.parentPlan !== parentName || !isPlannedChangeClassification(target.classification) || !sameDocument) {
        throw new Error(targetEpicChildIdentityMismatchMessage(name));
    }
}

/** Validate the current authoritative members before recording a ready Epic. */
async function retainedFinalizedChildNames(cwd: string, parentName: string, family: RetainedDecompositionFamily) {
    const documents = checkoutPlanDocuments.open(cwd);
    const members = family.children.filter((child) => isPlannedChangeClassification(child.attrs.classification));
    for (const child of members) {
        if (!family.occupiedTargetPlans.has(child.name)) continue;
        const selected =
            child.path === storedCheckoutPlanPath(cwd, child.name) ? await documents.load(child.name) : child;
        assertTargetChildOwnership(child.name, parentName, family, selected ?? undefined);
    }
    return members.map(({ name }) => name);
}

/** Check current retained authority before preflighting any primary child writes. */
async function assertRetainedChildrenWritable(
    cwd: string,
    parentName: string,
    names: readonly string[],
    family: RetainedDecompositionFamily,
): Promise<void> {
    const attempts = await listControllerDocumentWorktrees(projects.checkout.primaryRoot(cwd));
    const documents = checkoutPlanDocuments.open(cwd);
    for (const name of names) {
        const authoritative = family.children.find((child) => child.name === name);
        if (family.unverifiedCheckoutNames.has(name)) {
            throw new Error(`Cannot regenerate child Plan ${name} with unverified Epic membership.`);
        }
        const local = await documents.load(name);
        const localId = local?.attrs.planId;
        assertTargetChildOwnership(name, parentName, family, local || authoritative);
        const renamed =
            localId && family.children.find((child) => child.name !== name && child.attrs.planId === localId);
        if (renamed) {
            throw new Error(`Child Plan ${name} is now named ${renamed.name}. Reopen the Epic before continuing.`);
        }
        const localPath = storedCheckoutPlanPath(cwd, name);
        if (authoritative && authoritative.attrs.status !== "draft") {
            throw new Error(`Cannot regenerate non-draft child plan: ${name}`);
        }
        if (
            (authoritative && authoritative.path !== localPath) ||
            attempts.some(
                (attempt) =>
                    attempt.planName === name ||
                    (authoritative?.attrs.planId && attempt.planId === authoritative.attrs.planId),
            )
        ) {
            throw new Error(`Cannot regenerate child Plan ${name} from another checkout or branch snapshot.`);
        }
    }
}

async function materializeDrafts(
    cwd: string,
    parentName: string,
    children: ChildFeaturePlanDescriptor[],
    options: DraftRevisions = {},
): Promise<SavedChildFeaturePlan[]> {
    if (currentPackageProject()) {
        return (await decompositionChildren.authorPackageChildren(cwd, parentName, children, options)).writeResults;
    }
    if (inspectLocalHomeStore(cwd).kind !== "retained-checkout") {
        return await withLocalProjectAction(cwd, () => materializeDrafts(cwd, parentName, children, options));
    }
    await prepareWorktreeRegistry(cwd);
    const owner = await checkoutPlanLocations.inspect(cwd, parentName);
    const documentRoot = owner.plan ? owner.documentRoot : cwd;
    return await withPlanCatalogLock(documentRoot, async () => {
        const parent = (await checkoutPlanLocations.inspect(documentRoot, parentName)).plan;
        const family = await listRetainedEpicDecompositionFamily(documentRoot, parentName, parent);
        const names = await decompositionChildren.resolveChildPlanNames(
            documentRoot,
            parentName,
            children,
            await retainedNames(documentRoot, family),
        );
        return await withOrderedTransitionResources(
            documentRoot,
            names.map((id) => ({ kind: "plan", id })),
            async () => {
                const writes: RetainedChildWrite[] = [];
                try {
                    await assertRetainedChildrenWritable(
                        documentRoot,
                        parentName,
                        names,
                        await listRetainedEpicDecompositionFamily(documentRoot, parentName, parent),
                    );
                    await decompositionChildren.saveRetainedChildren(
                        documentRoot,
                        parentName,
                        children,
                        names,
                        options,
                        writes,
                        undefined,
                        parent?.attrs,
                    );
                    return writes.map((write) => write.result);
                } catch (error) {
                    return await rollbackAndThrow(
                        documentRoot,
                        writes,
                        error instanceof Error ? error : new Error(String(error)),
                    );
                }
            },
        );
    });
}

/** Restore only the known generation and surface a failed compensation with its original error. */
async function rollbackAndThrow(cwd: string, writes: RetainedChildWrite[], failure: Error): Promise<never> {
    const errors: Error[] = [];
    const cleanupDir = join(getTransitionJournalDir(cwd), "epic-child-cleanup");
    for (const { result, beforeMarkdown, revision } of writes.toReversed()) {
        try {
            if (beforeMarkdown === undefined) {
                await mkdir(cleanupDir, { recursive: true });
                const journal = join(
                    cleanupDir,
                    createHash("sha256").update(result.path).update(revision).digest("hex") + ".json",
                );
                const root = await realpath(cwd);
                const path = join(await realpath(dirname(result.path)), basename(result.path));
                const preserved = await removeContainedCopy(root, path, revision, journal);
                await rm(journal, { force: true });
                if (preserved) throw new Error(`Preserved the editor's child draft at ${preserved.path}.`);
                continue;
            }
            const current = await readExactRetainedPlanMarkdown(result.path);
            if (current.kind === "not_found") continue;
            if (current.kind === "unreadable") throw current.error;
            if (current.kind !== "read" || (await getPlanRevisionForText(current.markdown)) !== revision) continue;
            await writeExactRetainedPlanMarkdown(result.path, beforeMarkdown, revision);
        } catch (error) {
            if (!(error instanceof StalePlanWriteError)) {
                errors.push(error instanceof Error ? error : new Error(String(error)));
            }
        }
    }
    if (errors.length) {
        const details = errors.map((error) => error.message).join(" ");
        throw new AggregateError([failure, ...errors], `${String(failure)} Child draft cleanup failed. ${details}`);
    }
    throw failure;
}

async function finalizeRetained(
    cwd: string,
    planName: string,
    descriptors: ChildFeaturePlanDescriptor[],
    expectedPlanId?: string,
) {
    return await withPlanCatalogLock(cwd, async () => {
        const documents = checkoutPlanDocuments.open(cwd);
        const parentLocation = await checkoutPlanLocations.inspect(cwd, planName);
        const epic = parentLocation.plan;
        if (parentLocation.documentRoot !== cwd)
            throw new Error("Open the Epic in its saved checkout before finalizing.");
        if (!epic) throw new Error(`Epic plan not found: ${planName}`);
        const planId = normalizePlanId(epic.attrs.planId);
        if (!planId || planId !== expectedPlanId) throw new Error(changedEpicIdentity);
        if (!isEpicPlan(epic.attrs)) throw new Error(`Plan is not a PROJECT Epic: ${planName}`);
        const status = epic.attrs.status;
        if (status === "draft") throw new Error("Draft Epics cannot be finalized.");
        if (status !== "approved" && status !== "ready_for_decomposition" && status !== "ready_for_work") {
            throw new Error(
                `Cannot finalize Epic from status "${status}". Expected approved or ready_for_decomposition.`,
            );
        }

        const observed = await listRetainedEpicDecompositionFamily(cwd, planName, epic);
        const names = await decompositionChildren.resolveChildPlanNames(
            cwd,
            planName,
            descriptors,
            await retainedNames(cwd, observed),
        );
        const revisions = new Map<string, string>();
        for (const name of names) {
            const loaded = await documents.load(name);
            if (loaded) revisions.set(name, loaded.revision);
        }

        const transition = await runEpicDecompositionFinalizeTransition({
            projectRoot: cwd,
            planName,
            childPlanNames: [...observed.children.map((child) => child.name), ...names],
            expectedRevision: epic.revision,
            finalize: async () => {
                if ((await documents.load(planName))?.revision !== epic.revision) {
                    throw new Error(`Epic plan changed while finalizing decomposition: ${planName}`);
                }
                for (const [name, revision] of revisions) {
                    if ((await documents.load(name))?.revision !== revision) {
                        throw new Error(`Child plan changed while finalizing decomposition: ${name}`);
                    }
                }
                const expectMissing = new Set(names.filter((name) => !revisions.has(name)));
                const family = await listRetainedEpicDecompositionFamily(cwd, planName, epic);
                let childNames = await retainedFinalizedChildNames(cwd, planName, family);
                const writes: RetainedChildWrite[] = [];
                try {
                    if (descriptors.length) {
                        await prepareWorktreeRegistry(cwd);
                        await assertRetainedChildrenWritable(cwd, planName, names, family);
                        await decompositionChildren.saveRetainedChildren(
                            cwd,
                            planName,
                            descriptors,
                            names,
                            { expectedRevisions: Object.fromEntries(revisions) },
                            writes,
                            expectMissing,
                            epic.attrs,
                        );
                        childNames = await retainedFinalizedChildNames(
                            cwd,
                            planName,
                            await listRetainedEpicDecompositionFamily(cwd, planName, epic),
                        );
                    }
                    if (!childNames.length) {
                        throw new Error(
                            "At least one child planned change plan is required to finalize decomposition.",
                        );
                    }
                    const alreadyReady = status === "ready_for_work";
                    const revision = alreadyReady
                        ? epic.revision
                        : (
                              await recordProjectPlanEvent({
                                  cwd,
                                  planName,
                                  event: "decomposition_finalized",
                                  currentStatus: status,
                                  expectedRevision: epic.revision,
                                  expectedPlanId: planId,
                                  details: { triageMeta: epic.attrs },
                              })
                          ).revision;
                    return { childNames, writeResults: writes.map((write) => write.result), alreadyReady, revision };
                } catch (error) {
                    return await rollbackAndThrow(
                        cwd,
                        writes,
                        error instanceof Error ? error : new Error(String(error)),
                    );
                }
            },
        });
        if (transition.status !== "committed") {
            throw new Error(transition.message || `Epic decomposition transaction failed for ${planName}.`);
        }
        const projectId = projectIdForDecomposition(cwd);
        const { revision, ...family } = transition.value;
        const expectedEpic = projectId ? { projectId, planId, revision } : undefined;
        return { ...family, expectedEpic };
    });
}

async function prepareRetainedBranch(
    cwd: string,
    planName: string,
    expectedEpic: RetainedEpicBranchAuthority | undefined,
): Promise<FinalizedDecomposition["branch"]> {
    try {
        if (!expectedEpic) throw new Error("The Epic needs a saved identity before its branch can be prepared.");
        const branch = await checkoutEpicBranches.prepare(cwd, planName, { expectedEpic });
        if (branch.kind === "ready") return branch;
        if (branch.reason === "branch_unavailable") {
            return { kind: "failed", message: branch.error || "The Epic branch could not be prepared." };
        }
    } catch (error) {
        return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
}

async function finalize(
    cwd: string,
    planName: string,
    descriptors: ChildFeaturePlanDescriptor[] = [],
    identity?: EpicDecompositionIdentity,
): Promise<FinalizedDecomposition> {
    if (identity && (identity.planName !== planName || identity.projectId !== projectIdForDecomposition(cwd))) {
        throw new Error(changedEpicIdentity);
    }
    if (currentPackageProject()) {
        const authored = await decompositionChildren.authorPackageChildren(
            cwd,
            planName,
            descriptors,
            {},
            true,
            identity?.planId,
        );
        return { status: "ready_for_work", ...authored };
    }
    if (inspectLocalHomeStore(cwd).kind !== "retained-checkout") {
        return await withLocalProjectAction(cwd, () => finalize(cwd, planName, descriptors, identity));
    }
    const bound = identity ?? (await identify(cwd, planName));
    const { documentRoot } = await checkoutPlanLocations.inspect(cwd, planName);
    const result = await finalizeRetained(documentRoot, planName, descriptors, bound.planId);
    const { expectedEpic, ...family } = result;
    const branch = await prepareRetainedBranch(documentRoot, planName, expectedEpic);
    return { status: "ready_for_work", ...family, branch };
}

export interface EpicRepairDraftRequest {
    branch: string;
    commit: string;
    reportPath: string;
    findingsMarkdown: string;
    findingCount: number;
    existing?: ObservedRepairDraft;
    observedChildren: readonly ObservedRepairChild[];
}

interface ObservedRepairDraft {
    name: string;
    planId: string;
    revision: string;
    order?: number;
}

interface ObservedRepairChild {
    name: string;
    order?: number;
}

/** Open the owner-selected checkout and preserve a branch-backed repair draft. */
async function prepareRepairDraft(cwd: string, name: string, expected?: ObservedRepairDraft) {
    const draft = await checkoutWorkflowPreparation.observeRepairDraft(cwd, name);
    const observed = draft.location.plan;
    if (
        expected &&
        (!observed ||
            !expected.planId ||
            observed.attrs.planId !== expected.planId ||
            observed.revision !== expected.revision)
    )
        throw new Error(`Repair child ${name} changed. Reopen the Epic before continuing.`);
    if (!draft.location.planningNotStarted) return draft.location;
    const prepared = await checkoutPlanning.prepareSession({
        projectRoot: cwd,
        planName: name,
        expectedRevision: draft.location.publishedSnapshot ? expected?.revision : undefined,
    });
    if (expected && prepared.plan?.attrs.planId !== expected.planId) {
        throw new Error(`Repair child ${name} changed. Reopen the Epic before continuing.`);
    }
    const writable = await draft.preserve(prepared);
    if (expected && writable.plan?.revision !== expected.revision) {
        throw new Error(`Repair child ${name} changed. Reopen the Epic before continuing.`);
    }
    return writable;
}

/** Bind an older anonymous retained draft before the gate asks for a decision. */
async function observeRepairDraft(
    cwd: string,
    epicName: string,
    name: string,
): Promise<ObservedRepairDraft | undefined> {
    let location = await checkoutPlanLocations.inspect(cwd, name);
    let plan = location.plan;
    if (!plan || plan.attrs.status !== "draft" || plan.attrs.parentPlan !== epicName) return;
    if (!plan.attrs.planId) {
        if (location.planningNotStarted) {
            location = await prepareRepairDraft(cwd, name);
        } else {
            await ensurePlanIdentity(location.documentRoot, name, { expectedRevision: plan.revision });
            location = await checkoutPlanLocations.inspect(cwd, name);
        }
        plan = location.plan;
    }
    if (!plan?.attrs.planId || plan.attrs.status !== "draft" || plan.attrs.parentPlan !== epicName) return;
    return { name, planId: plan.attrs.planId, revision: plan.revision, order: plan.attrs.order };
}

function matchesObservedRepairDraft(
    plan: Awaited<ReturnType<typeof checkoutPlanLocations.inspect>>["plan"],
    epicName: string,
    observed: ObservedRepairDraft,
): boolean {
    return Boolean(
        plan?.attrs.status === "draft" &&
        plan.attrs.parentPlan === epicName &&
        plan.attrs.planId === observed.planId &&
        plan.revision === observed.revision,
    );
}

/** Settle the observed drafts before the host marks the gate reviewed. */
async function closeRepairDrafts(
    cwd: string,
    epicName: string,
    drafts: readonly ObservedRepairDraft[],
    reason: string,
): Promise<string | undefined> {
    for (const observed of drafts) {
        const { plan } = await checkoutPlanLocations.inspect(cwd, observed.name);
        if (!matchesObservedRepairDraft(plan, epicName, observed)) return observed.name;
    }
    for (const observed of drafts) {
        try {
            const { plan, documentRoot } = await prepareRepairDraft(cwd, observed.name, observed);
            if (!plan || !matchesObservedRepairDraft(plan, epicName, observed)) return observed.name;
            const close = () =>
                recordPlanEvent({
                    cwd: documentRoot,
                    planName: observed.name,
                    event: "manual_closed_without_verification",
                    currentStatus: "draft",
                    expectedPlanId: observed.planId,
                    expectedRevision: observed.revision,
                    requireExactRevision: true,
                    details: { closedWithoutVerificationReason: reason },
                });
            if (inspectLocalHomeStore(documentRoot).kind === "retained-checkout") await close();
            else await checkoutPlanAccess.withWorkflow(documentRoot, observed.name, close, observed.planId);
        } catch (error) {
            const { plan } = await checkoutPlanLocations.inspect(cwd, observed.name);
            if (!matchesObservedRepairDraft(plan, epicName, observed)) return observed.name;
            throw error;
        }
    }
}

function repairCheckLead(request: Pick<EpicRepairDraftRequest, "branch" | "commit">): string {
    return `The integration gate checked the Epic branch \`${request.branch}\` at \`${request.commit}\``;
}

const repairFindingsEnd = "<!-- End integration gate findings -->";

/** Refresh the gate's evidence, adding it to amended drafts that lack the generated layout. */
export function updateRepairFindings(
    markdown: string,
    request: Pick<EpicRepairDraftRequest, "branch" | "commit" | "findingsMarkdown">,
): string {
    const blocks = fromMarkdown(markdown).children;
    const findings = blocks.findIndex(
        (block) =>
            block.type === "heading" &&
            block.depth === 2 &&
            block.children.length === 1 &&
            block.children[0].type === "text" &&
            block.children[0].value === "Findings",
    );
    const nextSection = blocks.findIndex(
        (block, index) =>
            index > findings &&
            ((block.type === "heading" && block.depth <= 2) ||
                (block.type === "html" && block.value.trim() === repairFindingsEnd)),
    );
    let context: { start: number; end: number } | undefined;
    for (const [index, block] of blocks.entries()) {
        if (
            block.type !== "paragraph" ||
            (findings >= 0 && index > findings && (nextSection < 0 || index < nextSection))
        )
            continue;
        const offset = block.position?.start.offset;
        if (offset === undefined) continue;
        const check = /^The integration gate checked the Epic branch `[^`\r\n]+` at `[^`\r\n]+`/m.exec(
            markdown.slice(offset, block.position?.end.offset),
        );
        if (check) {
            context = { start: offset + check.index, end: offset + check.index + check[0].length };
            break;
        }
    }
    const lead = repairCheckLead(request);
    const evidence = context
        ? request.findingsMarkdown
        : `${lead} and found the problems below.\n\n${request.findingsMarkdown}`;
    // Source positions exclude heading indentation. Keep the original bytes of adjacent sections.
    const lineStart = (offset: number | undefined) =>
        offset === undefined || offset === 0
            ? (offset ?? markdown.length)
            : Math.max(markdown.lastIndexOf("\n", offset - 1), markdown.lastIndexOf("\r", offset - 1)) + 1;
    const lastBlock = blocks.at(-1);
    const start =
        findings >= 0
            ? lineStart(blocks[findings].position?.start.offset)
            : lastBlock?.type === "code" || lastBlock?.type === "html"
              ? lineStart(lastBlock.position?.start.offset)
              : markdown.length;
    const end = findings < 0 ? start : lineStart(blocks[nextSection]?.position?.start.offset);
    const keep = (from: number, to: number) =>
        context && from <= context.start && context.end <= to
            ? markdown.slice(from, context.start) + lead + markdown.slice(context.end, to)
            : markdown.slice(from, to);
    const before = keep(0, start);
    const separator = findings >= 0 || !before ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    // Keep later author edits outside evidence added to an amended draft.
    const boundary = findings < 0 ? `${repairFindingsEnd}\n\n` : "";
    return before + separator + `## Findings\n\n${evidence}\n\n` + boundary + keep(end, markdown.length);
}

async function writeRepairDraft(cwd: string, epicName: string, request: EpicRepairDraftRequest) {
    const location = await checkoutPlanLocations.inspect(cwd, epicName);
    let name: string;
    if (request.existing) {
        name = request.existing.name;
        const writable = await prepareRepairDraft(cwd, name, request.existing);
        const draft = writable.plan;
        if (!draft || draft.attrs.status !== "draft" || draft.attrs.parentPlan !== epicName) {
            throw new Error(`Repair child ${name} changed. Reopen the Epic before continuing.`);
        }
        await checkoutPlanUpdates.saveProse(
            writable.documentRoot,
            name,
            updateRepairFindings(draft.body, request),
            draft.revision,
            request.existing.planId,
        );
    } else {
        const saved = await checkoutPlanDocuments.open(location.documentRoot).children(epicName);
        const siblings = [
            ...saved.map(({ name, attrs }) => ({ name, order: attrs.order })),
            ...request.observedChildren,
        ];
        const order = Math.max(0, ...siblings.map(({ order }) => order ?? 0)) + 1;
        const repairNumber =
            Math.max(
                0,
                ...siblings.map(({ name }) => {
                    const match = name.match(/\/(?:\d{2,}-)?repair-integration-findings(?:-(\d+))?$/);
                    return match ? Number(match[1] || 1) : 0;
                }),
            ) + 1;
        const title =
            repairNumber === 1 ? "Repair integration findings" : `Repair integration findings ${repairNumber}`;
        const content = [
            `# ${title}`,
            "",
            "## Context",
            "",
            `${repairCheckLead(request)} and found the problems below.`,
            `The full report is \`${request.reportPath}\`. This draft was created by RunWield; plan the repair from these`,
            "findings and the Epic. After this child is delivered, the integration gate verifies these findings and checks the repair for regressions.",
            "",
            "## Objective",
            "",
            "Resolve every finding below on the Epic branch.",
            "",
            "## Findings",
            "",
            request.findingsMarkdown,
            "",
        ].join("\n");
        const [written] = await materializeDrafts(location.documentRoot, epicName, [
            {
                title,
                summary: `Repair ${request.findingCount} integration finding(s) on ${request.branch}.`,
                affectedPaths: [],
                dependencies: [],
                content,
                order,
                targetBranch: request.branch,
                workKind: "BUG_FIX",
            },
        ]);
        name = written.name;
    }
    const child = (await checkoutPlanLocations.inspect(location.documentRoot, name)).plan;
    if (!child) throw new Error(`Repair child was not saved: ${name}`);
    const branch =
        currentPackageProject() || inspectLocalHomeStore(cwd).kind !== "retained-checkout"
            ? undefined
            : await prepareRetainedBranch(
                  location.documentRoot,
                  epicName,
                  location.plan?.attrs.planId && projectIdForDecomposition(cwd)
                      ? {
                            projectId: projectIdForDecomposition(cwd)!,
                            planId: location.plan.attrs.planId,
                            revision: location.plan.revision,
                        }
                      : undefined,
              );
    return { name, attrs: child.attrs, branch };
}

/** Author the child drafts or finalize the full decomposition in the owning Plan Store. */
export const checkoutEpicDecomposition = {
    identify,
    observe,
    materializeDrafts,
    finalize,
    observeRepairDraft,
    closeRepairDrafts,
    writeRepairDraft,
} as const;
