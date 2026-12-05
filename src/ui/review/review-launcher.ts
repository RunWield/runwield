import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";

import { captureForegroundProcess } from "@runwield/resources/process";
import process from "node:process";
/**
 * @module ui/review/review-launcher
 * Hosts human Plan, code, and artifact review surfaces in Workspace.
 */

import type { SequenceReviewPresentation } from "@runwield/plans/lifecycle";
import { startReviewWorkspaceServer } from "../../review-workspace-server.ts";
import { parsePlanFrontMatter, resolvePlanExecutionPolicy, type PlanExecutionPolicy } from "@runwield/plans/format";
import type { PlanFrontMatter } from "@runwield/plans";
import type {
    ReviewConversation,
    ReviewDecisionValue,
    ReviewServerOutput,
} from "@runwield/session-runtime/interactions";
import { attachPlanReviewSurface } from "@runwield/session-runtime/plan-review";
import type { BrowserPort } from "../../shared/browser-port.ts";
import type { GuidedReviewPolicy } from "@runwield/workflow/review";
import type { ReviewDecisionSink } from "../workspace/routes/api/review-handlers.ts";

export interface ReviewSurface<TDecision = ReviewDecisionValue> {
    url: string;
    opened: boolean;
    waitForDecision(): Promise<TDecision>;
    stop(): void | Promise<void>;
}

interface ReviewSurfaceServer<TDecision> {
    url: string;
    waitForDecision(): Promise<TDecision>;
    stop(): void | Promise<void>;
    beginReviewRound?(options: {
        reviewPayload: PlanReviewPayload | CodeReviewPayload;
        reviewConversation?: ReviewConversation;
        readCodeReviewPatch?(): Promise<string>;
        onDecision?: ReviewDecisionSink;
        onReviewOpen?(): Promise<void | Response>;
        refreshPlanReview?: Parameters<typeof startReviewWorkspaceServer>[0]["refreshPlanReview"];
    }): void;
}

interface PlanReviewPayload {
    agentTurnOwner?: "host";
    sequenceDocuments?: Omit<SequenceReviewPresentation, "body">[];
    plan: string;
    planPath?: string;
    previousPlan?: string;
    planVersions?: Array<{ plan: string; timestamp: string }>;
    classification?: PlanFrontMatter["classification"];
    frontmatter: PlanFrontMatter;
    executionPolicy?: PlanExecutionPolicy;
    agentLabel?: string;
    conversationStatusUrl?: string;
    savedConversation?: boolean;
    reviewRevisionUrl?: string;
    reviewRevision?: number;
}

interface ReviewSurfaceReady {
    url: string;
    opened: boolean;
}

interface PlanReviewSurfaceOptions {
    surfaceId?: string;
    onReviewOpen?(): Promise<void | Response>;
    onDecision?: ReviewDecisionSink;
    documentRevision?: string;
    refreshPlanReview?(): Promise<PlanReviewSurfaceContent | Response>;
    sequenceDocuments?: SequenceReviewPresentation[];
    cwd: string;
    plan: string;
    planPath?: string;
    previousPlan?: string;
    planVersions?: Array<{ plan: string; timestamp: string }>;
    reviewConversation?: ReviewConversation;
    agentLabel?: string;
    token?: string;
    browser: BrowserPort;
    onOutput?(output: ReviewServerOutput): void;
    onSurfaceReady?(surface: ReviewSurfaceReady): void;
    signal?: AbortSignal;
}

interface PlanReviewSurfaceContent {
    plan: string;
    planPath: string;
    planRevision: string;
    documentRevision: string;
    frontmatter: PlanFrontMatter;
    sequenceDocuments?: SequenceReviewPresentation[];
    onDecision: ReviewDecisionSink;
}

interface ArtifactReadSurfaceOptions {
    cwd: string;
    markdown: string;
    artifactKind: "plan" | "prd" | "adr" | "work-record" | "epic-artifact" | "report";
    title: string;
    path?: string;
    imageBaseDir?: string;
    notices?: string[];
    token?: string;
    browser: BrowserPort;
    onOutput?(output: ReviewServerOutput): void;
}

export interface StandaloneForgeState {
    platform: "github" | "gitlab";
    label: string;
    available: boolean;
    unavailableReason?: string;
    postEnabled: boolean;
    postDisabledReason?: string;
}
export interface StandaloneCommitState {
    enabled: boolean;
    disabledReason?: string;
}
export interface StandaloneReviewPayload {
    mode: "pr" | "branch" | "uncommitted";
    /** Selected commit before the Engineer worktree exists. */
    headRef?: string;
    baseLabel?: string;
    forge?: StandaloneForgeState;
    commit?: StandaloneCommitState;
    reviewContext?: string;
    resultMessage?: string;
}

interface CodeReviewSurfaceOptions {
    standaloneReview?: StandaloneReviewPayload;
    agentTurnOwner?: "core" | "host";
    surfaceId?: string;
    onDecision?: ReviewDecisionSink;
    onReviewOpen?(): Promise<void | Response>;
    rawPatch: string;
    readCodeReviewPatch?(): Promise<string>;
    gitRef: string;
    agentCwd: string;
    targetBranch?: string;
    targetBaseRef?: string;
    planName?: string;
    planTitle?: string;
    planContent?: string;
    planAttrs?: { [key: string]: ReviewDecisionValue };
    guidedReview?: GuidedReviewPolicy;
    reviewConversation?: ReviewConversation;
    agentLabel?: string;
    token?: string;
    browser: BrowserPort;
    onSurfaceReady?(surface: ReviewSurfaceReady): void;
}

interface CodeReviewPayload extends Record<string, unknown> {
    standaloneReview?: StandaloneReviewPayload;
    agentTurnOwner?: "core" | "host";
    rawPatch: string;
    gitRef: string;
    agentCwd: string;
    targetBranch?: string;
    targetBaseRef?: string;
    planName?: string;
    planTitle?: string;
    reviewStatus: CodeReviewStatus;
    planContent?: string;
    planAttrs?: { [key: string]: ReviewDecisionValue };
    guidedReview?: GuidedReviewPolicy;
    agentLabel?: string;
    conversationStatusUrl?: string;
}

const activeReviewSurfaces = new Set<{ stop(): void | Promise<void> }>();
const activePlanReviewConversations = new Map<
    string,
    { server: ReviewSurfaceServer<ReviewDecisionValue>; pageUrl: string; stop(): Promise<void> }
>();

const activeCodeReviewConversations = new Map<
    string,
    { server: ReviewSurfaceServer<ReviewDecisionValue>; pageUrl: string }
>();
let processExitCleanupInstalled = false;
let processExitCleanupSignalHandlers: Array<{ signal: "SIGINT" | "SIGTERM"; handler: () => void }> = [];
let stoppingActiveReviewSurfaces = false;

export async function stopActiveReviewSurfaces(): Promise<void> {
    if (stoppingActiveReviewSurfaces) return;
    stoppingActiveReviewSurfaces = true;
    const surfaces = Array.from(activeReviewSurfaces);
    activeReviewSurfaces.clear();
    activePlanReviewConversations.clear();
    activeCodeReviewConversations.clear();

    try {
        await Promise.all(
            surfaces.map(async (surface) => {
                try {
                    await surface.stop();
                } catch {
                    // Exit cleanup is best-effort. Normal per-review cleanup reports failures.
                }
            }),
        );
    } finally {
        stoppingActiveReviewSurfaces = false;
        uninstallProcessExitCleanup();
    }
}

function stopActiveReviewSurfacesBestEffort(): void {
    void stopActiveReviewSurfaces();
}

function installProcessExitCleanup(): void {
    if (processExitCleanupInstalled) return;
    processExitCleanupInstalled = true;
    globalThis.addEventListener("unload", stopActiveReviewSurfacesBestEffort);

    const signals: ReadonlyArray<readonly ["SIGINT" | "SIGTERM", number]> = [
        ["SIGINT", 130],
        ["SIGTERM", 143],
    ];
    for (const [signal, exitCode] of signals) {
        try {
            const handler = (): void => {
                void (async () => {
                    await stopActiveReviewSurfaces();
                    process.exit(exitCode);
                })();
            };
            process.on(signal, handler);
            processExitCleanupSignalHandlers.push({ signal, handler });
        } catch {
            // Some platforms and test environments do not support all signals.
        }
    }
}

function uninstallProcessExitCleanup(): void {
    if (!processExitCleanupInstalled) return;
    globalThis.removeEventListener("unload", stopActiveReviewSurfacesBestEffort);
    for (const { signal, handler } of processExitCleanupSignalHandlers) {
        try {
            process.off(signal, handler);
        } catch {
            // Best-effort cleanup for runtimes without signal support.
        }
    }
    processExitCleanupSignalHandlers = [];
    processExitCleanupInstalled = false;
}

function registerReviewSurface<TDecision>(
    server: ReviewSurfaceServer<TDecision>,
    handlesSignals = false,
): ReviewSurfaceServer<TDecision> {
    if (!handlesSignals) installProcessExitCleanup();
    activeReviewSurfaces.add(server);
    const stop = server.stop.bind(server);
    return {
        ...server,
        async stop(): Promise<void> {
            activeReviewSurfaces.delete(server);
            try {
                await stop();
            } finally {
                if (activeReviewSurfaces.size === 0) uninstallProcessExitCleanup();
            }
        },
    };
}

export interface CodeReviewStatus {
    stagedFiles: string[];
    unstagedFiles: string[];
    untrackedFiles: string[];
}

async function loadCodeReviewStatus(cwd: string): Promise<CodeReviewStatus> {
    const empty: CodeReviewStatus = { stagedFiles: [], unstagedFiles: [], untrackedFiles: [] };
    try {
        const output = await captureForegroundProcess("git", { args: ["status", "--porcelain=v1", "-z"], cwd });
        if (!output.success) return empty;
        return parseGitPorcelainStatus(new TextDecoder().decode(output.stdout));
    } catch {
        return empty;
    }
}

function parseGitPorcelainStatus(text: string): CodeReviewStatus {
    const stagedFiles = new Set<string>();
    const unstagedFiles = new Set<string>();
    const untrackedFiles = new Set<string>();
    const parts = text.split("\0").filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
        const entry = parts[index];
        if (entry.length < 4) continue;
        const x = entry[0];
        const y = entry[1];
        const path = entry.slice(3);
        if (x === "?" && y === "?") {
            untrackedFiles.add(path);
            continue;
        }
        if (x === "R" || x === "C") index += 1;
        if (x !== " " && x !== "?") stagedFiles.add(path);
        if (y !== " " && y !== "?") unstagedFiles.add(path);
    }
    return {
        stagedFiles: [...stagedFiles],
        unstagedFiles: [...unstagedFiles],
        untrackedFiles: [...untrackedFiles],
    };
}

function workspaceServer<TDecision>(options: Parameters<typeof startReviewWorkspaceServer>[0]) {
    const server = startReviewWorkspaceServer(options);
    return registerReviewSurface<TDecision>(
        {
            ...server,
            url: server.url,
            waitForDecision: () => server.waitForDecision() as Promise<TDecision>,
            stop: () => server.stop(),
        },
        Boolean(options.reviewPayload.standaloneReview),
    );
}

export async function startPlanReviewSurface<TDecision = ReviewDecisionValue>({
    cwd,
    sequenceDocuments,
    plan,
    planPath,
    previousPlan,
    planVersions,
    reviewConversation,
    agentLabel,
    token = crypto.randomUUID(),
    browser,
    onOutput,
    onSurfaceReady,
    signal,
    onDecision,
    surfaceId,
    onReviewOpen,
    documentRevision,
    refreshPlanReview,
}: PlanReviewSurfaceOptions): Promise<ReviewSurface<TDecision>> {
    if (!cwd) throw new Error("startPlanReviewSurface: cwd is required");
    const presentation = await checkoutPlanDocuments.readReviewPresentation();
    const attrs = presentation?.frontmatter || parsePlanFrontMatter(plan).attrs;
    const policy = resolvePlanExecutionPolicy(attrs);
    const executionPolicy = policy.ok ? policy.policy : undefined;
    const resolvedAgentLabel = agentLabel || reviewConversation?.agentLabel || "Planner";
    const reviewPayload = {
        sequenceDocuments: sequenceDocuments?.map(({ body: _body, ...document }) => document),
        ...(sequenceDocuments && reviewConversation?.turns && { agentTurnOwner: "host" as const }),
        plan,
        planPath,
        ...(previousPlan && { previousPlan }),
        ...(planVersions && { planVersions }),
        classification: attrs.classification,
        frontmatter: attrs,
        ...(presentation
            ? {
                  planId: presentation.planId,
                  documentRevision: presentation.documentRevision,
              }
            : {}),
        ...(documentRevision && { documentRevision }),
        ...(executionPolicy && { executionPolicy }),
        ...((agentLabel || reviewConversation) && { agentLabel: resolvedAgentLabel }),
        ...(reviewConversation && { conversationStatusUrl: "/api/review/conversation" }),
        ...(reviewConversation?.turns && { savedConversation: true }),
        ...(surfaceId && { reviewRevisionUrl: "/api/review/revision", reviewRevision: 0 }),
    };
    const refresh =
        refreshPlanReview &&
        (async () => {
            const source = await refreshPlanReview();
            if (source instanceof Response) return source;
            const currentPresentation =
                presentation && (await checkoutPlanDocuments.readReviewPresentation(presentation.planId));
            const policy = resolvePlanExecutionPolicy(source.frontmatter);
            return {
                onDecision: source.onDecision,
                payload: {
                    plan: source.plan,
                    planPath: source.planPath,
                    documentRevision: source.documentRevision,
                    classification: source.frontmatter.classification,
                    frontmatter: source.frontmatter,
                    executionPolicy: policy.ok ? policy.policy : undefined,
                    sequenceDocuments: source.sequenceDocuments?.map(({ body: _body, ...document }) => document),
                    linkedFiles:
                        currentPresentation?.documentRevision === source.planRevision
                            ? currentPresentation?.linkedFiles
                            : undefined,
                },
            };
        });
    const externalDecision = onDecision;
    if (presentation && !externalDecision)
        onDecision = async (decision) => {
            const current = await checkoutPlanDocuments.readReviewPresentation(presentation.planId);
            if (!decision.exit && !decision.canceled && current?.documentRevision !== reviewPayload.documentRevision)
                throw new Error("Plan documents changed. Refresh the review; your draft was kept.");
        };
    const reuseId = reviewConversation?.id ?? surfaceId;
    const existing = reuseId ? activePlanReviewConversations.get(reuseId) : null;
    if (reuseId && existing?.server.beginReviewRound) {
        existing.server.beginReviewRound({
            reviewPayload,
            reviewConversation,
            onDecision,
            onReviewOpen,
            refreshPlanReview: refresh,
        });
        onSurfaceReady?.({ url: existing.pageUrl, opened: false });
        return {
            url: existing.pageUrl,
            opened: false,
            waitForDecision: () => existing.server.waitForDecision() as Promise<TDecision>,
            stop: existing.stop,
        };
    }

    const server = workspaceServer<TDecision>({
        cwd,
        token,
        reviewPayload,
        reviewType: "plan",
        reviewConversation,
        onDecision,
        onReviewOpen,
        refreshPlanReview: refresh,
        onOutput,
        signal,
    });
    const url = `${server.url}/review/plan?token=${encodeURIComponent(token)}`;
    let stopping: Promise<void> | undefined;
    const stop = () => {
        if (reuseId && activePlanReviewConversations.get(reuseId)?.stop === stop) {
            activePlanReviewConversations.delete(reuseId);
        }
        return (stopping ??= Promise.resolve()
            .then(() => server.stop())
            .finally(() => detach?.()));
    };
    const detach = attachPlanReviewSurface(reviewConversation, stop);
    if (detach === null) {
        await stop().catch(() => {});
        throw new DOMException("Plan review conversation is disposed", "AbortError");
    }
    if (reuseId) {
        activePlanReviewConversations.set(reuseId, {
            server: server as ReviewSurfaceServer<ReviewDecisionValue>,
            pageUrl: url,
            stop,
        });
    }
    try {
        onSurfaceReady?.({ url, opened: false });
        const opened = await browser.open(url);
        if (stopping) throw new DOMException("Plan review surface closed while opening", "AbortError");
        return { ...server, url, opened, stop };
    } catch (error) {
        await stop().catch(() => {});
        throw error;
    }
}

export async function startArtifactReadSurface<TDecision = ReviewDecisionValue>({
    cwd,
    markdown,
    artifactKind,
    title,
    path,
    imageBaseDir,
    notices = [],
    token = crypto.randomUUID(),
    browser,
    onOutput,
}: ArtifactReadSurfaceOptions): Promise<ReviewSurface<TDecision>> {
    if (!cwd) throw new Error("startArtifactReadSurface: cwd is required");
    const server = workspaceServer<TDecision>({
        cwd,
        token,
        reviewPayload: {
            surface: "artifact-read",
            markdown,
            plan: markdown,
            artifactKind,
            title,
            artifactPath: path,
            imageBaseDir,
            notices,
        },
        reviewType: "plan",
        onOutput,
    });
    const url = `${server.url}/review/plan?token=${encodeURIComponent(token)}`;
    const opened = await browser.open(url);
    return { ...server, url, opened };
}

export async function startCodeReviewSurface<TDecision = ReviewDecisionValue>({
    standaloneReview,
    rawPatch,
    readCodeReviewPatch,
    gitRef,
    agentCwd,
    targetBranch,
    targetBaseRef,
    planName,
    planTitle,
    planContent,
    planAttrs,
    guidedReview,
    reviewConversation,
    agentLabel,
    token = crypto.randomUUID(),
    browser,
    onSurfaceReady,
    surfaceId,
    onDecision,
    onReviewOpen,
    agentTurnOwner,
}: CodeReviewSurfaceOptions): Promise<ReviewSurface<TDecision>> {
    if (!agentCwd) throw new Error("startCodeReviewSurface: agentCwd is required");
    const reviewStatus = await loadCodeReviewStatus(agentCwd);
    const resolvedAgentLabel = agentLabel || reviewConversation?.agentLabel || "Reviewer Feedback Engineer";
    const reviewPayload: CodeReviewPayload = {
        standaloneReview,
        agentTurnOwner,
        rawPatch,
        gitRef,
        agentCwd,
        targetBranch,
        targetBaseRef,
        planName,
        planTitle,
        reviewStatus,
        ...(surfaceId && { reviewRevisionUrl: "/api/review/revision", reviewRevision: 0 }),
        planContent,
        planAttrs,
        guidedReview,
        ...(reviewConversation && {
            agentLabel: resolvedAgentLabel,
            conversationStatusUrl: "/api/review/conversation",
            ...(reviewConversation.turns && { savedConversation: true }),
        }),
    };
    const reuseId = reviewConversation?.id ?? surfaceId;
    const existing = reuseId ? activeCodeReviewConversations.get(reuseId) : null;
    if (reuseId && existing?.server.beginReviewRound) {
        const conversationId = reuseId;
        existing.server.beginReviewRound({
            reviewPayload,
            reviewConversation,
            readCodeReviewPatch,
            onDecision,
            onReviewOpen,
        });
        onSurfaceReady?.({ url: existing.pageUrl, opened: false });
        return {
            url: existing.pageUrl,
            opened: false,
            waitForDecision: () => existing.server.waitForDecision() as Promise<TDecision>,
            stop: async () => {
                activeCodeReviewConversations.delete(conversationId);
                await existing.server.stop();
            },
        };
    }
    const server = workspaceServer<TDecision>({
        cwd: agentCwd,
        token,
        reviewPayload,
        reviewType: "code",
        readCodeReviewPatch,
        reviewConversation,
        onDecision,
        onReviewOpen,
    });
    const url = `${server.url}/review/code?token=${encodeURIComponent(token)}`;
    const opened = await browser.open(url);
    onSurfaceReady?.({ url, opened });
    if (reuseId) {
        activeCodeReviewConversations.set(reuseId, {
            server: server as ReviewSurfaceServer<ReviewDecisionValue>,
            pageUrl: url,
        });
    }
    return {
        ...server,
        url,
        opened,
        stop: async () => {
            if (reuseId) activeCodeReviewConversations.delete(reuseId);
            await server.stop();
        },
    };
}
