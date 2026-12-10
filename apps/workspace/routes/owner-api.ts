/** @module ui/workspace/routes/owner-api */

import {
    DirectoryConfirmationRequired,
    ProjectIdentityEntryRequired,
    projects,
    parseProjectId,
    type ProjectCloneChoice,
    type ProjectId,
    type RegisterProjectOptions,
} from "@runwield/projects";
import { Buffer } from "node:buffer";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { openRegisteredPlanDocuments } from "@runwield/plans/registered-documents";
import { loadOwnerUsage } from "../server/owner-usage.ts";
import {
    loadUsageSettings,
    mutateUsageSettings,
    UsageSettingsError,
    type UsageSettingsRequest,
} from "../server/owner-usage-settings.ts";
import type { PlanActionRequest } from "@runwield/workflow/plan-actions";
import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import type { WorkspaceLiveInteraction, WorkspaceSessionContinuationService } from "../server/session-continuation.ts";
import type { createWorkspaceSearchService } from "../server/workspace-search.ts";
import type { OwnerConnectionRegistry } from "../server/owner-connections.ts";

import {
    authenticateOwnerRequest,
    type OwnerCookieOrigin,
    clearBootstrapProofCookieHeader,
    clearDeviceCookieHeaders,
    deviceCookieHeaders,
    getCookie,
} from "../server/owner-auth.ts";
import { loadRegisteredProjectBoard, loadRegisteredWorkspaceDetail } from "../server/plan-adapter.ts";
import { runOwnerPlanAction } from "../server/owner-plan-actions.ts";
import { loadOwnerPlanProgress } from "../server/owner-plan-progress.ts";
import { loadOwnerDashboard, loadOwnerSidebar, subscribeOwnerDashboard } from "../server/owner-dashboard.ts";
import { listOwnerProjects, requireOwnerProjectRoot, serializeOwnerProject } from "../server/owner-projects.ts";
import { ownerSecurityHeaders } from "../server/owner-origin.ts";
import { reviewFileContentApi } from "@runwield/browser-review/routes/api/review-file-handlers";

export interface OwnerStoreState {
    store: OwnerCoordinationStore;
}

interface OwnerDeviceState extends OwnerStoreState {
    ownerDevice?: Pick<NonNullable<ReturnType<typeof authenticateOwnerRequest>>, "deviceId"> | null;
}

interface PairingRateLimit {
    check(request: Request): void;
}

interface OwnerPairingState extends OwnerStoreState {
    pairingRateLimit?: PairingRateLimit;
    bootstrapProofCookieHeader(proof: string): string;
}

export interface OwnerSessionState extends OwnerDeviceState {
    sessionContinuation: WorkspaceSessionContinuationService;
}

interface OwnerSearchState {
    workspaceSearch: ReturnType<typeof createWorkspaceSearchService>;
}

interface OwnerDeviceRevocationState extends OwnerDeviceState, OwnerCookieOrigin {
    ownerConnections?: Partial<Pick<OwnerConnectionRegistry, "closeDevice">>;
}

export interface OwnerStateContext<State> {
    state: State;
}

interface OwnerRequestContext<State> extends OwnerStateContext<State> {
    req: Request;
}

export interface OwnerUrlContext<State> extends OwnerStateContext<State> {
    url: URL;
}

export interface OwnerParamsContext<State, Params> extends OwnerStateContext<State> {
    params: Params;
}

export interface OwnerRouteContext<State, Params>
    extends OwnerRequestContext<State>, OwnerParamsContext<State, Params> {}

export interface ProjectParams {
    projectId: string;
}

interface ProjectBoardParams extends ProjectParams {
    view?: string;
}

export interface ProjectPlanParams extends ProjectParams {
    planId: string;
}

interface DeviceParams {
    deviceId: string;
}

interface UsageSettingsParams {
    action?: string;
}

interface PairingBody {
    deviceLabel?: string;
}

export interface CloneChoiceRequest {
    kind: "link" | "new";
    token: string;
    projectId?: ProjectId;
}

interface RegisterProjectBody extends Partial<
    Pick<RegisterProjectOptions, "root" | "displayName" | "directoryConfirmation">
> {
    cloneChoice?: CloneChoiceRequest;
}

interface ProjectActionBody {
    action?: string;
    status?: string;
    newRoot?: string;
    directoryConfirmation?: string;
}

interface PlanActionBody {
    requestId?: string;
    runwieldSessionId?: string;
    expectedGeneration?: number;
    action?: Omit<PlanActionRequest, "planId">;
}

type RevokeDeviceBody = NonNullable<Parameters<OwnerCoordinationStore["revokeDevice"]>[1]>;

interface LivePlanInteraction extends WorkspaceLiveInteraction {
    operationId: string;
}

type OwnerUsageState = { store: Parameters<typeof loadOwnerUsage>[0] };
type OwnerUsageSettingsState = { store: Parameters<typeof loadUsageSettings>[0] };
type OwnerUsageSettingsContext = OwnerRouteContext<OwnerUsageSettingsState, UsageSettingsParams> &
    OwnerUrlContext<OwnerUsageSettingsState>;

const MAX_JSON_BYTES = 64 * 1024;

export function ownerJson<Body>(body: Body, status = 200, headers = new Headers()) {
    ownerSecurityHeaders(headers);
    headers.set("content-type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(body), { status, headers });
}

// Keep the wire body intact for the existing route and service validation.
async function readJson<Body>(request: Request): Promise<Body> {
    const text = await request.text();
    if (text.length > MAX_JSON_BYTES) throw new Error("Request body is too large.");
    return (text ? JSON.parse(text) : {}) as Body;
}

async function requestHash<Value>(value: Value) {
    const text = JSON.stringify(value);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function sanitizeOwnerError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // The removal error includes a model reference, which can contain slashes.
    // Return fixed guidance without echoing the reference or relaxing path redaction.
    if (message.startsWith("Antigravity (agy-cli) was removed. ")) {
        return "Antigravity (agy-cli) was removed. Choose a supported model.";
    }
    if (/[/\\]|[A-Za-z]:/.test(message)) return "Owner Workspace operation failed.";
    return message;
}

function sanitizeOwnerPlanValue(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(sanitizeOwnerPlanValue);
    const safe: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        if (/(path|root|cwd|file)$/i.test(key)) continue;
        safe[key] = sanitizeOwnerPlanValue(child);
    }
    return safe;
}

function scrubLocalPaths(value: string) {
    return value
        .replace(/\b[A-Za-z]:[\\/][^\s"'`<>),;]*/g, "[local path]")
        .replace(/(^|[\s("'`=:])\/[A-Za-z0-9._~+\-/]+/g, "$1[local path]");
}

function sanitizeOwnerDiagnosticValue(value: unknown): unknown {
    if (typeof value === "string") return scrubLocalPaths(value);
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(sanitizeOwnerDiagnosticValue);
    const safe: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        if (/(path|root|cwd|file)$/i.test(key)) continue;
        safe[key] = sanitizeOwnerDiagnosticValue(child);
    }
    return safe;
}

/**
 * Dashboard links are generated from encoded IDs. Preserve these relative links while
 * scrubbing all free-text fields, including diagnostics and Session prompts.
 */
function sanitizeOwnerDashboardFrame(value: unknown): unknown {
    if (typeof value === "string") return scrubLocalPaths(value);
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(sanitizeOwnerDashboardFrame);
    const safe: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        if (/(path|root|cwd|file)$/i.test(key)) continue;
        safe[key] =
            (key === "href" || key === "repairHref") &&
            typeof child === "string" &&
            (child.startsWith("/projects/") || child === "/")
                ? child
                : sanitizeOwnerDashboardFrame(child);
    }
    return safe;
}

export function ownerErrorJson(error: unknown, status = 400) {
    if (error instanceof DirectoryConfirmationRequired) {
        return ownerJson(
            {
                code: error.code,
                error: error.message,
                confirmation: error.confirmation,
            },
            409,
        );
    }
    return ownerJson({ error: sanitizeOwnerError(error) }, status);
}

function ownerReadOnlyPlanValue(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(ownerReadOnlyPlanValue);
    const readOnly: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        if (key === "actions") readOnly[key] = {};
        else if (key === "capabilities" && child && typeof child === "object" && !Array.isArray(child)) {
            readOnly[key] = { ...child, bodyEditing: false };
        } else readOnly[key] = ownerReadOnlyPlanValue(child);
    }
    return readOnly;
}

export async function pairingRequestApi(ctx: OwnerRequestContext<OwnerPairingState>) {
    try {
        ctx.state.pairingRateLimit?.check(ctx.req);
        const body = await readJson<PairingBody>(ctx.req);
        const request = ctx.state.store.createPairingRequest({ deviceLabel: body.deviceLabel || "Browser device" });
        const headers = new Headers();
        headers.append("set-cookie", ctx.state.bootstrapProofCookieHeader(request.proof));
        return ownerJson({ code: request.code, expiresAt: request.expiresAt, state: request.state }, 201, headers);
    } catch (error) {
        return ownerErrorJson(
            error,
            String(error instanceof Error ? error.message : error).startsWith("Too many pairing") ? 429 : 400,
        );
    }
}

export function pairingStatusApi(ctx: OwnerRequestContext<OwnerStoreState & OwnerCookieOrigin>) {
    const device = authenticateOwnerRequest(ctx.req, ctx.state);
    if (device) return ownerJson({ state: "paired" });
    const proof = getCookie(ctx.req, "rw_pairing_proof");
    if (!proof) return ownerJson({ state: "missing" }, 404);
    const request = ctx.state.store.getPairingRequestByProof(proof);
    if (!request) return ownerJson({ state: "expired" }, 404);
    return ownerJson({ state: request.state, expiresAt: request.expiresAt, deviceLabel: request.deviceLabel });
}

export function pairingClaimApi(ctx: OwnerRequestContext<OwnerStoreState & OwnerCookieOrigin>) {
    try {
        const proof = getCookie(ctx.req, "rw_pairing_proof");
        if (!proof) throw new Error("Pairing browser proof is missing.");
        const claimed = ctx.state.store.claimPairingRequest(proof);
        const headers = new Headers();
        for (const header of deviceCookieHeaders({
            credential: claimed.credential,
            csrf: claimed.csrf,
            publicOrigin: ctx.state.publicOrigin,
        }))
            headers.append("set-cookie", header);
        headers.append("set-cookie", clearBootstrapProofCookieHeader({ publicOrigin: ctx.state.publicOrigin }));
        return ownerJson({ paired: true, device: claimed.device }, 201, headers);
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export function projectsApi(ctx: OwnerStateContext<OwnerStoreState>) {
    return ownerJson({ projects: listOwnerProjects(ctx.state.store) });
}

export async function ownerSidebarApi(ctx: OwnerStateContext<OwnerSessionState>) {
    try {
        const projects = await loadOwnerSidebar(ctx.state.store, ctx.state.sessionContinuation);
        return ownerJson({ projects });
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export async function ownerUsageApi(ctx: OwnerUrlContext<OwnerUsageState>) {
    try {
        return ownerJson(await loadOwnerUsage(ctx.state.store, ctx.url.searchParams));
    } catch (error) {
        return ownerErrorJson(error, 400);
    }
}

export async function ownerUsageSettingsApi(ctx: OwnerStateContext<OwnerUsageSettingsState>) {
    try {
        return ownerJson(await loadUsageSettings(ctx.state.store));
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export async function ownerUsageSettingsMutationApi(ctx: OwnerUsageSettingsContext) {
    let body: UsageSettingsRequest;
    try {
        body = await readJson<UsageSettingsRequest>(ctx.req);
    } catch {
        return ownerJson({ error: "Invalid request body." }, 400);
    }
    try {
        const action = ctx.url.pathname === "/api/owner/usage/clear" ? "clear" : ctx.params.action || "";
        return ownerJson(await mutateUsageSettings(ctx.state.store, action, body));
    } catch (error) {
        return ownerErrorJson(error, error instanceof UsageSettingsError ? error.status : 400);
    }
}

export async function ownerDashboardApi(ctx: OwnerStateContext<OwnerSessionState>) {
    try {
        return ownerJson(await loadOwnerDashboard(ctx.state.store, ctx.state.sessionContinuation));
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export function ownerDashboardStreamApi(ctx: OwnerRequestContext<OwnerSessionState>) {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    const cleanup = () => {
        closed = true;
        unsubscribe?.();
        ctx.req.signal.removeEventListener("abort", cleanup);
    };
    const stream = new ReadableStream({
        start(target) {
            ctx.req.signal.addEventListener("abort", cleanup, { once: true });
            try {
                unsubscribe = subscribeOwnerDashboard(ctx.state.store, ctx.state.sessionContinuation, (frame) => {
                    if (closed) return;
                    // Strip internal fields and redact local paths in every frame, including row text.
                    target.enqueue(encoder.encode(JSON.stringify(sanitizeOwnerDashboardFrame(frame)) + "\n"));
                    if (frame.type === "complete" || frame.type === "error") {
                        cleanup();
                        target.close();
                    }
                });
                if (closed) unsubscribe();
            } catch (error) {
                target.enqueue(
                    encoder.encode(JSON.stringify({ type: "error", error: sanitizeOwnerError(error) }) + "\n"),
                );
                cleanup();
                target.close();
            }
        },
        cancel() {
            cleanup();
        },
    });
    const headers = ownerSecurityHeaders(new Headers());
    headers.set("content-type", "application/x-ndjson; charset=utf-8");
    headers.set("x-accel-buffering", "no");
    return new Response(stream, { headers });
}

export async function ownerWorkspaceSearchApi(ctx: OwnerUrlContext<OwnerSearchState>) {
    try {
        const input = {
            query: ctx.url.searchParams.get("q") || "",
            projectId: ctx.url.searchParams.get("project") || "",
            contentType: ctx.url.searchParams.get("type") || "",
            page: ctx.url.searchParams.get("page") || "1",
            pageSize: ctx.url.searchParams.get("pageSize") || "20",
        };
        return ownerJson(await ctx.state.workspaceSearch.search(input));
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export async function ownerWorkspaceSearchRefreshApi(ctx: OwnerStateContext<OwnerSearchState>) {
    try {
        await ctx.state.workspaceSearch.refresh();
        return ownerJson({ refreshed: true });
    } catch (error) {
        return ownerErrorJson(error);
    }
}

const cloneChoiceKey = randomBytes(32);
const cloneChoiceIvSize = 12;
const cloneChoiceTagSize = 16;

// Include the original candidate evidence so a repeated choice can be checked after admission.
function cloneChoiceToken(root: string, candidates: ProjectCloneChoice["candidates"]) {
    const iv = randomBytes(cloneChoiceIvSize);
    const cipher = createCipheriv("aes-256-gcm", cloneChoiceKey, iv);
    cipher.setAAD(Buffer.from(root));
    return Buffer.concat([iv, cipher.update(JSON.stringify(candidates)), cipher.final(), cipher.getAuthTag()]).toString(
        "base64url",
    );
}

function readCloneChoiceToken(root: string, token: string): ProjectCloneChoice["candidates"] | undefined {
    const bytes = Buffer.from(token, "base64url");
    if (bytes.length <= cloneChoiceIvSize + cloneChoiceTagSize || bytes.toString("base64url") !== token) return;
    const decipher = createDecipheriv("aes-256-gcm", cloneChoiceKey, bytes.subarray(0, cloneChoiceIvSize));
    decipher.setAAD(Buffer.from(root));
    decipher.setAuthTag(bytes.subarray(-cloneChoiceTagSize));
    try {
        return JSON.parse(
            Buffer.concat([
                decipher.update(bytes.subarray(cloneChoiceIvSize, -cloneChoiceTagSize)),
                decipher.final(),
            ]).toString("utf8"),
        );
    } catch {
        return undefined;
    }
}

function resolveCloneChoice(root: string, choice: CloneChoiceRequest): ProjectCloneChoice {
    if (!choice || (choice.kind !== "link" && choice.kind !== "new") || typeof choice.token !== "string") {
        throw new Error("Choose whether to link an existing Project or create a new one.");
    }
    const candidates = readCloneChoiceToken(root, choice.token);
    if (!candidates) {
        const inspection = projects.checkout.inspect(root);
        if (inspection.kind === "pending") throw new ProjectIdentityEntryRequired(inspection);
        throw new Error("Project choice expired. Link the Project again.");
    }
    if (choice.kind === "new") return { kind: "new", candidates };
    const selected = candidates.find((candidate) => candidate.projectId === choice.projectId);
    if (!selected) throw new Error("Choose an existing Project from the list.");
    return { kind: "link", projectId: selected.projectId, candidates };
}

export async function registerProjectApi(ctx: OwnerRequestContext<OwnerStoreState>) {
    let root = "";
    try {
        const body = await readJson<RegisterProjectBody>(ctx.req);
        if (typeof body.root !== "string" || !body.root.trim()) throw new Error("Project root is required.");
        root = body.root.trim();
        if (!isAbsolute(root)) throw new Error("Project root must be an absolute path.");
        const project = ctx.state.store.projects.register({
            root,
            displayName: body.displayName,
            directoryConfirmation: body.directoryConfirmation,
            choice: body.cloneChoice === undefined ? undefined : resolveCloneChoice(root, body.cloneChoice),
        });
        return ownerJson(
            {
                project: serializeOwnerProject(project, ctx.state.store.projects.getHealth(project.projectId)),
            },
            201,
        );
    } catch (error) {
        if (error instanceof ProjectIdentityEntryRequired && error.result.kind === "pending") {
            const { candidates } = error.result;
            if (!candidates.length)
                return ownerErrorJson(new Error("Project identity changed. Link the Project again."), 409);
            return ownerJson(
                {
                    code: "project_clone_choice_required",
                    token: cloneChoiceToken(root, candidates),
                    candidates: candidates.map((candidate) => {
                        const { projectId } = candidate;
                        const displayName =
                            ctx.state.store.projects.get(projectId)?.displayName ?? candidate.displayName;
                        return {
                            projectId,
                            displayName: /[/\\]|[A-Za-z]:/.test(displayName) ? "Existing Project" : displayName,
                        };
                    }),
                },
                409,
            );
        }
        return ownerErrorJson(error);
    }
}

export async function projectActionApi(ctx: OwnerRouteContext<OwnerStoreState, ProjectParams>) {
    try {
        const body = await readJson<ProjectActionBody>(ctx.req);
        const projectId = parseProjectId(ctx.params.projectId);
        if (!projectId) return ownerJson({ error: "Project not found." }, 404);
        if (body.action === "set-status") {
            if (body.status !== "active" && body.status !== "inactive") {
                throw new Error("Choose an active or inactive Project status.");
            }
            ctx.state.store.projects.setStatus(projectId, body.status);
        } else if (body.status !== undefined) {
            throw new Error("Project status requires the set-status action.");
        } else if (body.action === "remove") ctx.state.store.projects.remove(projectId);
        else if (body.action === "relink") {
            ctx.state.store.projects.relink({
                projectId,
                newRoot: String(body.newRoot || ""),
                directoryConfirmation: body.directoryConfirmation,
            });
        } else if (body.action === "rescan") {
            requireOwnerProjectRoot(ctx.state.store, projectId);
            const result = await ctx.state.store.catalogProjectSessions(projectId, { fullRescan: true });
            return ownerJson({
                projects: listOwnerProjects(ctx.state.store),
                diagnostics: sanitizeOwnerDiagnosticValue(result.diagnostics || []),
            });
        } else throw new Error("Unknown Project action.");
        return ownerJson({ projects: listOwnerProjects(ctx.state.store) });
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export async function ownerProjectBoardApi(ctx: OwnerRouteContext<OwnerStoreState, ProjectBoardParams>) {
    try {
        const board = await loadRegisteredProjectBoard(ctx.params.projectId, ctx.state.store.projects);
        const requestedView = ctx.params.view || "active";
        const view =
            requestedView === "closed"
                ? "closed"
                : requestedView === "onHold" || requestedView === "on-hold"
                  ? "onHold"
                  : "active";
        const screen = board.screens?.[view] || { columns: [] };
        return ownerJson({
            projectId: ctx.params.projectId,
            view,
            board: sanitizeOwnerPlanValue(ownerReadOnlyPlanValue(screen)),
            diagnostics: board.diagnostics,
            readOnly: true,
        });
    } catch (error) {
        return ownerErrorJson(error, 404);
    }
}

export async function ownerProjectPlanDetailApi(ctx: OwnerRouteContext<OwnerStoreState, ProjectPlanParams>) {
    try {
        const plan = ownerReadOnlyPlanValue(
            await loadRegisteredWorkspaceDetail(ctx.params.projectId, ctx.state.store.projects, ctx.params.planId),
        );
        return ownerJson({ projectId: ctx.params.projectId, plan: sanitizeOwnerPlanValue(plan), readOnly: true });
    } catch (error) {
        return ownerErrorJson(error, 404);
    }
}

export async function ownerProjectFileContentApi(ctx: OwnerRouteContext<OwnerStoreState, ProjectParams>) {
    try {
        const url = new URL(ctx.req.url);
        const planId = url.searchParams.get("planId");
        if (planId) {
            const document = await openRegisteredPlanDocuments(
                ctx.params.projectId,
                ctx.state.store.projects,
            ).documentLink(
                planId,
                url.searchParams.get("path") || "",
                url.searchParams.get("planRevision") || undefined,
            );
            if (document)
                return ownerJson({
                    codeFile: true,
                    contents: document.body,
                    filepath: document.resource,
                    planDocument: document,
                });
        }
        const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
        return await reviewFileContentApi(ctx.req, { cwd: root });
    } catch (error) {
        return ownerErrorJson(error, error instanceof ProjectStorePreconditionError ? 409 : 404);
    }
}

/**
 * Resolve a saved association even when navigation supplied only a Plan ID.
 */
export async function associatedPlanSession(store: OwnerCoordinationStore, projectId: string, planId: string) {
    let selected = "";
    let selectedAt = "";
    let selectedCurrent = false;
    for (let page = 0; ; page++) {
        const batch = await store.listProjectSessions(projectId, {
            catalog: false,
            archiveState: "all",
            page,
            pageSize: 100,
        });
        for (const session of batch.sessions) {
            const associations = store
                .listSessionPlanAssociations(session.runwieldSessionId, projectId)
                .filter((entry) => entry.committedGeneration !== null);
            const association = associations.findLast((entry) => entry.planId === planId);
            if (!association) continue;
            const current = associations.at(-1)?.planId === planId;
            if (
                !selected ||
                (current && !selectedCurrent) ||
                (current === selectedCurrent && association.recordedAt > selectedAt)
            ) {
                selected = session.runwieldSessionId;
                selectedAt = association.recordedAt;
                selectedCurrent = current;
            }
        }
        if (!batch.hasNext) return selected;
    }
}

export async function ownerProjectPlanProgressApi(ctx: OwnerRouteContext<OwnerSessionState, ProjectPlanParams>) {
    try {
        const url = new URL(ctx.req.url);
        const runwieldSessionId =
            url.searchParams.get("session") ||
            (await associatedPlanSession(ctx.state.store, ctx.params.projectId, ctx.params.planId));
        const progress = await loadOwnerPlanProgress(ctx.state.store, {
            projectId: ctx.params.projectId,
            planId: ctx.params.planId,
            runwieldSessionId: runwieldSessionId || null,
        });
        if (runwieldSessionId) await ctx.state.sessionContinuation.liveSession(ctx.params.projectId, runwieldSessionId);
        let live: LivePlanInteraction | null = null;
        let effectiveSessionId = runwieldSessionId;
        for (const [operationId, operation] of ctx.state.sessionContinuation.operations?.entries?.() || []) {
            if (operation.projectId !== ctx.params.projectId) continue;
            if (runwieldSessionId && operation.runwieldSessionId !== runwieldSessionId) continue;
            if (operation.status !== "running" || !operation.liveInteraction?.interactionId) continue;
            const request = operation.liveInteraction.request || {};
            const planReview = request.planReview && typeof request.planReview === "object" ? request.planReview : null;
            const codeReview = request.codeReview && typeof request.codeReview === "object" ? request.codeReview : null;
            // Preserve the legacy lookup and error handling for operations without a stable Session ID.
            const associations =
                ctx.state.store.listSessionPlanAssociations?.(operation.runwieldSessionId!, ctx.params.projectId) || [];
            const info = operation.runtimeSessionId
                ? ctx.state.sessionContinuation.runtime.getSessionSnapshot(operation.runtimeSessionId)
                : operation.sessionInfo;
            // A Session may have worked on several Plans. Only the current operation
            // or live workflow can own its prompt; historical associations are not ownership.
            const currentPlanId =
                planReview?.planId ||
                codeReview?.planId ||
                operation.planId ||
                info?.activeExecutionWorkflow?.triageMeta?.planId ||
                info?.workflowContext?.planId ||
                info?.planAssociations?.at(-1)?.planId ||
                associations.at(-1)?.planId;
            if (currentPlanId !== ctx.params.planId) continue;
            effectiveSessionId = operation.runwieldSessionId || effectiveSessionId;
            live = { operationId, interactionId: operation.liveInteraction.interactionId, request };
            break;
        }
        const sessionHref = effectiveSessionId
            ? `/projects/${encodeURIComponent(ctx.params.projectId)}/sessions/${encodeURIComponent(effectiveSessionId)}`
            : "";
        const inspected = effectiveSessionId ? ctx.state.store.inspectSessionActivation?.(effectiveSessionId) : null;
        const continuable = Boolean(
            (effectiveSessionId
                ? inspected?.activation?.state === "idle"
                : ["approved", "ready_for_work", "on_hold"].includes(progress.plan.status)) &&
            progress.overall?.state !== "completed" &&
            !progress.degraded &&
            [
                "approved",
                "ready_for_work",
                "on_hold",
                "in_progress",
                "failed",
                "ready_for_decomposition",
                "implemented",
                "validated_ci",
                "reviewed",
                "validated",
            ].includes(progress.plan.status),
        );
        const canRecover = continuable && progress.overall?.state === "needs_attention";
        const evidence =
            progress.plan.status === "on_hold"
                ? await openRegisteredPlanDocuments(ctx.params.projectId, ctx.state.store.projects).actionEvidence(
                      ctx.params.planId,
                  )
                : null;
        return ownerJson({
            ...progress,
            sessionHref,
            interactionHref:
                live && sessionHref && live.request?.type !== "plan_review" && live.request?.type !== "code_review"
                    ? `${sessionHref}#interaction-${encodeURIComponent(live.interactionId)}`
                    : "",
            reviewHref: live?.request?.reviewUrl || "",
            reviewKind:
                live?.request?.type === "plan_review" ? "plan" : live?.request?.type === "code_review" ? "code" : "",
            continueUrl: "",
            planWorkflowUrl: effectiveSessionId
                ? `/api/owner/projects/${encodeURIComponent(ctx.params.projectId)}/sessions/${encodeURIComponent(
                      effectiveSessionId,
                  )}/plan-workflow`
                : `/api/owner/projects/${encodeURIComponent(ctx.params.projectId)}/plans/${encodeURIComponent(
                      ctx.params.planId,
                  )}/workflow`,
            expectedRevision: evidence?.kind === "success" ? evidence.evidence.revision : null,
            recoveryUrl: "",
            canRecover,
            canResume: continuable,
            canRun: false,
            expectedGeneration: inspected?.generation?.generation ?? null,
            expectedCurrentSegmentId: inspected?.generation?.currentSegmentId ?? null,
        });
    } catch (error) {
        return ownerErrorJson(error, 404);
    }
}

export async function ownerProjectPlanActionApi(ctx: OwnerRouteContext<OwnerDeviceState, ProjectPlanParams>) {
    try {
        const body = await readJson<PlanActionBody>(ctx.req);
        if (typeof body.requestId !== "string" || !body.requestId) {
            throw new Error("Plan action requestId is required.");
        }
        if (typeof body.runwieldSessionId !== "string" || !body.runwieldSessionId) {
            throw new Error("Plan action stable Session ID is required.");
        }
        const action = { ...(body.action || {}), planId: ctx.params.planId };
        const hash = await requestHash({
            projectId: ctx.params.projectId,
            runwieldSessionId: body.runwieldSessionId,
            expectedGeneration: body.expectedGeneration,
            action,
        });
        const result = await runOwnerPlanAction(ctx.state.store, {
            projectId: ctx.params.projectId,
            runwieldSessionId: body.runwieldSessionId,
            deviceId: ctx.state.ownerDevice?.deviceId || null,
            requestId: body.requestId,
            requestHash: hash,
            expectedGeneration: Number(body.expectedGeneration),
            // Pass the empty fallback through the existing action service.
            action: action as PlanActionRequest,
        });
        return ownerJson(sanitizeOwnerPlanValue(result.body), result.status);
    } catch (error) {
        return ownerErrorJson(error);
    }
}

export function devicesApi(ctx: OwnerStateContext<OwnerDeviceState>) {
    return ownerJson({
        devices: ctx.state.store.listDevices(),
        currentDeviceId: ctx.state.ownerDevice?.deviceId || null,
    });
}

export async function revokeDeviceApi(ctx: OwnerRouteContext<OwnerDeviceRevocationState, DeviceParams>) {
    try {
        const body = await readJson<RevokeDeviceBody>(ctx.req);
        const device = ctx.state.store.revokeDevice(ctx.params.deviceId, { reason: body.reason || "revoked" });
        ctx.state.ownerConnections?.closeDevice?.(ctx.params.deviceId);
        const headers = new Headers();
        if (ctx.state.ownerDevice?.deviceId === ctx.params.deviceId) {
            for (const header of clearDeviceCookieHeaders({ publicOrigin: ctx.state.publicOrigin })) {
                headers.append("set-cookie", header);
            }
        }
        return ownerJson({ device }, 200, headers);
    } catch (error) {
        return ownerErrorJson(error);
    }
}

interface ProjectDocumentParams extends ProjectPlanParams {
    document: string;
}
interface PlanDocumentBody {
    body?: string;
    revision?: string;
    expectedBodyHash?: string;
}
export async function ownerProjectPlanDocumentApi(ctx: OwnerRouteContext<OwnerStoreState, ProjectDocumentParams>) {
    try {
        const { projectId, planId, document } = ctx.params;
        const documents = openRegisteredPlanDocuments(projectId, ctx.state.store.projects);
        if (ctx.req.method === "GET") return ownerJson(await documents.document(planId, document));
        const body = await readJson<PlanDocumentBody>(ctx.req);
        if (typeof body.body !== "string" || typeof body.revision !== "string")
            return ownerJson({ error: "Document body and revision are required." }, 400);
        if (body.expectedBodyHash !== undefined && typeof body.expectedBodyHash !== "string")
            return ownerJson({ error: "Document body hash must be a string." }, 400);
        return ownerJson(
            await documents.saveDocument(planId, document, {
                expectedRevision: body.revision,
                expectedBodyHash: body.expectedBodyHash,
                body: body.body,
            }),
        );
    } catch (error) {
        const stale = error instanceof Error && ["StalePlanWriteError", "StalePlanBodyError"].includes(error.name);
        return ownerErrorJson(error, stale ? 409 : 403);
    }
}
