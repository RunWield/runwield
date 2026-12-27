import { PLAN_UI_TOKEN_HEADER, PLAN_UI_TOKEN_QUERY } from "@runwield/browser-review/server/request";
import { RunWieldThinkingDots } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";

import { MarkdownView } from "../components/MarkdownView.tsx";
import type { WorkspacePlanDocument as SavedDocument } from "@runwield/owner-coordination/plan-presentation-contract";
import type {
    MarkdownEditorHandle,
    WorkspacePlanDocumentMode,
    WorkspacePlanDocumentProps,
} from "../react/WorkspacePlanDocument.tsx";

export interface PlanBodyEditorCapabilities {
    bodyEditing?: boolean;
}

export interface PlanBodyEditorPlan
    extends Pick<SavedDocument, "planId">, Partial<Pick<SavedDocument, "body" | "bodyHash" | "revision">> {
    documentUrl?: string;
    saveBody?: (input: PlanBodySaveInput) => Promise<SavePlanBodyResponse>;
    onSaved?: (saved: Pick<SavedDocument, "body" | "revision" | "bodyHash">) => void;
    resolveLocalLink?: WorkspacePlanDocumentProps["resolveLocalLink"];
    resolveImage?: WorkspacePlanDocumentProps["resolveImage"];
    fragment?: string;
    workspaceKey?: string;
    capabilities?: PlanBodyEditorCapabilities;
}

export interface PlanBodyEditorProps {
    plan: PlanBodyEditorPlan;
    initialEdit?: boolean;
}

export interface PlanBodyDraftBase {
    baseRevision?: string;
    baseBodyHash: string;
}

export interface PlanBodyDraft extends PlanBodyDraftBase {
    body: string;
    updatedAt?: string;
}

export interface PlanBodySaveInput {
    body: string;
    expectedBodyHash: string;
    expectedRevision: string;
}

type SavedPlanBody = Partial<Pick<SavedDocument, "body" | "revision" | "bodyHash">>;

interface SavePlanBodyResponse extends SavedPlanBody {
    error?: string;
    plan?: SavedPlanBody;
}

type WorkspacePlanDocumentModule = typeof import("../react/WorkspacePlanDocument.tsx");
type WorkspacePlanDocumentLoader = () => Promise<WorkspacePlanDocumentModule>;
type WorkspacePlanDocumentFallbackProps = Partial<Pick<WorkspacePlanDocumentProps, "markdown">>;

let workspacePlanDocumentModules: Record<string, WorkspacePlanDocumentLoader> = {};
try {
    workspacePlanDocumentModules = import.meta.glob<WorkspacePlanDocumentModule>("../react/WorkspacePlanDocument.tsx");
} catch {
    // Direct Bun test runs do not provide Vite's import.meta.glob transform.
}
const loadWorkspacePlanDocument: WorkspacePlanDocumentLoader =
    workspacePlanDocumentModules["../react/WorkspacePlanDocument.tsx"] ||
    (() => Promise.resolve({ default: WorkspacePlanDocumentFallback }));
const WorkspacePlanDocument = lazy(loadWorkspacePlanDocument);

function WorkspacePlanDocumentFallback({ markdown = "" }: WorkspacePlanDocumentFallbackProps) {
    return <MarkdownView markdown={markdown} />;
}

export function planBodyDraftKey(workspaceKey: string, planId: string) {
    return `runwield:workspace:${workspaceKey}:plan:${planId}:bodyDraft`;
}

export function draftRecoveryState(draft: Partial<PlanBodyDraftBase> | null, currentBodyHash: string) {
    if (!draft) return "none";
    return draft.baseBodyHash === currentBodyHash ? "same-base" : "changed-on-disk";
}

export function restoredDraftExpectedBodyHash(draft: PlanBodyDraftBase) {
    return draft.baseBodyHash;
}

function serializeDraft(draft: PlanBodyDraft) {
    return JSON.stringify({ ...draft, updatedAt: new Date().toISOString() });
}

function readDraft(key: string): PlanBodyDraft | null {
    try {
        const parsed: PlanBodyDraft | null = JSON.parse(localStorage.getItem(key) || "null");
        return parsed && typeof parsed.body === "string" && typeof parsed.baseBodyHash === "string" ? parsed : null;
    } catch {
        return null;
    }
}

async function saveBrowserPlanBody(plan: PlanBodyEditorPlan, input: PlanBodySaveInput) {
    const url = new URL(location.href);
    const token = url.searchParams.get(PLAN_UI_TOKEN_QUERY) || "";
    const response = await fetch(plan.documentUrl || `/api/plans/${encodeURIComponent(plan.planId)}/body`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...(plan.documentUrl
                ? {
                      "x-runwield-csrf": decodeURIComponent(
                          globalThis.document.cookie
                              .split("; ")
                              .find((entry) => entry.startsWith("rw_owner_csrf="))
                              ?.split("=")
                              .slice(1)
                              .join("=") || "",
                      ),
                  }
                : {}),
            ...(token ? { [PLAN_UI_TOKEN_HEADER]: token } : {}),
        },
        body: JSON.stringify({ ...input, revision: input.expectedRevision }),
    });
    const payload: SavePlanBodyResponse = await response.json();
    if (!response.ok) throw new Error(payload.error || "Unable to save Plan body.");
    return payload;
}

export function PlanBodyEditor({ plan, initialEdit = false }: PlanBodyEditorProps) {
    const canEdit = plan.capabilities?.bodyEditing !== false;
    const [clientReady, setClientReady] = useState(false);
    const [mode, setMode] = useState<WorkspacePlanDocumentMode>("read");
    const [body, setBody] = useState(plan.body || "");
    const [savedBody, setSavedBody] = useState(plan.body || "");
    const [bodyHash, setBodyHash] = useState(plan.bodyHash || "");
    const [expectedBodyHash, setExpectedBodyHash] = useState(plan.bodyHash || "");
    const [expectedRevision, setExpectedRevision] = useState(plan.revision || "");
    const [savedRevision, setSavedRevision] = useState(plan.revision || "");
    const [message, setMessage] = useState("");
    const [draft, setDraft] = useState<PlanBodyDraft | null>(null);
    const [saving, setSaving] = useState(false);
    const editorHandleRef = useRef<MarkdownEditorHandle | null>(null);
    const dirty = body !== savedBody;
    const draftKey = planBodyDraftKey(plan.workspaceKey || "unknown", plan.planId);
    const draftRevision = draft?.baseRevision || (plan.documentUrl ? draft?.baseBodyHash : undefined);
    // Older document editors stored the revision in the body hash field.
    const recoverableDraft =
        draft && plan.documentUrl && draftRevision === savedRevision && draft.baseBodyHash === savedRevision
            ? { ...draft, baseBodyHash: bodyHash }
            : draft;

    useEffect(() => setClientReady(true), []);

    useEffect(() => {
        if (!canEdit) return;
        const stored = readDraft(draftKey);
        if (stored) {
            setDraft(stored);
            if (initialEdit) {
                setMessage("A local draft exists. Restore or discard it before editing this Plan body.");
                setMode("read");
            }
            return;
        }
        if (initialEdit) setMode("edit");
    }, [canEdit, draftKey, initialEdit]);

    useEffect(() => {
        if (!canEdit || !dirty) return undefined;
        const handler = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            Reflect.set(event, "returnValue", "");
        };
        addEventListener("beforeunload", handler);
        return () => removeEventListener("beforeunload", handler);
    }, [canEdit, dirty]);

    function updateBody(markdown: string) {
        setBody(markdown);
        if (markdown !== savedBody || saving) {
            localStorage.setItem(draftKey, serializeDraft({ body: markdown, baseBodyHash: expectedBodyHash, baseRevision: expectedRevision }));
        }
    }

    function startEdit() {
        if (!canEdit) return;
        setMessage("");
        setMode("edit");
    }

    function restoreDraft() {
        if (!recoverableDraft) return;
        setBody(recoverableDraft.body);
        setExpectedBodyHash(restoredDraftExpectedBodyHash(recoverableDraft));
        setExpectedRevision(draftRevision || "");
        setMessage(
            recoverableDraft.baseBodyHash === bodyHash
                ? "Draft restored. Review before saving."
                : "Draft restored against its original on-disk version. Saving will require resolving the newer on-disk changes.",
        );
        setMode("edit");
    }

    function discardDraft() {
        localStorage.removeItem(draftKey);
        setDraft(null);
        setMessage("Draft discarded.");
    }

    function cancelEdit() {
        if (dirty && !confirm("Discard unsaved editor changes and local draft?")) return;
        setBody(savedBody);
        setExpectedBodyHash(bodyHash);
        setExpectedRevision(savedRevision);
        setMode("read");
        if (dirty) discardDraft();
    }

    async function saveBody() {
        setSaving(true);
        setMessage("");
        try {
            const input = { body, expectedBodyHash, expectedRevision };
            localStorage.setItem(draftKey, serializeDraft({ body, baseBodyHash: expectedBodyHash, baseRevision: expectedRevision }));
            const payload = await (plan.saveBody ? plan.saveBody(input) : saveBrowserPlanBody(plan, input));
            const nextHash = payload.bodyHash || payload.plan?.bodyHash || payload.revision || "";
            const nextRevision = payload.revision || payload.plan?.revision || expectedRevision;
            const nextBody = payload.body ?? payload.plan?.body ?? body;
            setExpectedRevision(nextRevision);
            setSavedRevision(nextRevision);
            setBodyHash(nextHash);
            setExpectedBodyHash(nextHash);
            setSavedBody(nextBody);
            setBody(nextBody);
            let remaining = readDraft(draftKey);
            if (remaining?.baseBodyHash === input.expectedBodyHash && remaining.baseRevision === input.expectedRevision) {
                if (remaining.body === input.body) {
                    localStorage.removeItem(draftKey);
                    remaining = null;
                } else {
                    remaining = { ...remaining, baseBodyHash: nextHash, baseRevision: nextRevision };
                    localStorage.setItem(draftKey, serializeDraft(remaining));
                }
            }
            setDraft(remaining);
            setMode("read");
            setMessage("Plan body saved.");
            plan.onSaved?.({ body: nextBody, revision: nextRevision, bodyHash: nextHash });
        } catch (error) {
            setMessage(`${error instanceof Error ? error.message : "Unable to save Plan body."} Your local draft was kept.`);
        } finally {
            setSaving(false);
        }
    }

    const recovery = recoverableDraft?.baseRevision && recoverableDraft.baseRevision !== savedRevision
        ? "changed-on-disk" : draftRecoveryState(recoverableDraft, bodyHash);
    const loadingDocument = plan.resolveImage
        ? <RunWieldThinkingDots label="Loading Plan body" />
        : <MarkdownView markdown={mode === "edit" ? body : savedBody} />;
    const document = clientReady ? (
        <Suspense fallback={loadingDocument}>
            <WorkspacePlanDocument
                mode={mode}
                markdown={mode === "edit" ? body : savedBody}
                documentId={`${plan.planId}:${bodyHash || "initial"}`}
                editorHandleRef={editorHandleRef}
                onMarkdownChange={updateBody}
                resolveLocalLink={plan.resolveLocalLink}
                resolveImage={plan.resolveImage}
                fragment={plan.fragment}
            />
        </Suspense>
    ) : loadingDocument;

    return (
        <section className="plan-body-editor" data-editor-mode={mode} data-plannotator-workspace-document>
            <div className="editor-toolbar">
                {mode === "edit" ? (
                    <>
                        <RunWieldButton type="button" variant="primary" disabled={saving || !dirty} onClick={saveBody}>
                            {saving ? <RunWieldThinkingDots label="Saving" /> : "Save"}
                        </RunWieldButton>
                        <RunWieldButton type="button" onClick={cancelEdit}>
                            Cancel
                        </RunWieldButton>
                        <span className={dirty ? "dirty-indicator" : "saved-indicator"}>
                            {dirty ? "Unsaved changes" : "No changes"}
                        </span>
                    </>
                ) : canEdit ? (
                    <RunWieldButton type="button" variant="primary" onClick={startEdit}>
                        Edit
                    </RunWieldButton>
                ) : null}
            </div>
            {message ? <p className="notice editor-notice">{message}</p> : null}
            {canEdit && draft && mode === "read" ? (
                <div className={recovery === "changed-on-disk" ? "notice warning" : "notice"}>
                    {recovery === "changed-on-disk"
                        ? "A local draft exists, but this Plan changed on disk. Restore only if you want to copy or merge it manually."
                        : "A local unsaved draft is available for this Plan body."}
                    <div className="inline-actions">
                        <RunWieldButton type="button" onClick={restoreDraft}>
                            Restore draft
                        </RunWieldButton>
                        <RunWieldButton type="button" onClick={discardDraft}>
                            Discard draft
                        </RunWieldButton>
                    </div>
                </div>
            ) : null}
            <div className={mode === "edit" ? "workspace-plan-document is-editing" : "workspace-plan-document"}>
                {document}
            </div>
        </section>
    );
}

export default PlanBodyEditor;
