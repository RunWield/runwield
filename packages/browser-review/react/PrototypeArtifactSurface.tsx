import { useEffect, useMemo, useState } from "react";
import type { ArtifactAction, ArtifactActionResult } from "@plannotator/core/artifact-action";
import { ThemeProvider } from "@plannotator/ui/components/ThemeProvider.tsx";
import { TooltipProvider } from "@plannotator/ui/components/Tooltip.tsx";
import { HtmlViewer } from "@plannotator/ui/components/html-viewer/HtmlViewer.tsx";
import type { Annotation } from "@plannotator/ui/types.ts";
import {
    formatPrototypeAnnotationsFeedback,
    formatPrototypeDecisionPairs,
    formatPrototypeDecisionsFeedback,
    preparePrototypeHtml,
    resolveCapturedPrototypeContext,
    toPrototypeHandoffAnnotations,
    upsertPrototypeDecision,
    validatePrototypeDecisionAction,
    type PrototypeAnnotationItem,
    type PrototypeDecisionEntry,
    type PrototypeListItem,
    type PrototypeRevisionSummary,
} from "./plan-review-prototypes.ts";
import { RunWieldButton, RunWieldThinkingDots } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { RunWieldSegmentedControl } from "@runwield/design-system/components/react/RunWieldSegmentedControl";
import "./plannotator.css";

export interface PrototypeArtifactPayload {
    surface: "prototype-artifact";
    title: string;
    artifactPath?: string;
    artifactKind: "prototype";
    sessionId: string;
    projectId?: string;
    prototype: PrototypeListItem;
    initialRevisionId: string;
    html: string;
    prototypeReadUrl?: string;
    returnHref?: string;
    returnLabel?: string;
    launch?: "standalone" | "session";
    mode: "workflow" | "dev";
    token: string;
}

interface PrototypeArtifactSurfaceProps {
    payload?: PrototypeArtifactPayload;
    showLogo?: boolean;
}

interface LoadedRevisionResponse {
    html?: string;
    error?: string;
}

interface OwnerMessageError {
    error?: string;
}

function ownerCookie(name: string): string {
    const prefix = `${name}=`;
    return (
        document.cookie
            .split(";")
            .map((part) => part.trim())
            .find((part) => part.startsWith(prefix))
            ?.slice(prefix.length) || ""
    );
}

function workspaceNavigate(href: string) {
    const event = new CustomEvent("runwield:workspace-navigate", {
        cancelable: true,
        detail: { href, history: "push" },
    });
    if (document.dispatchEvent(event)) globalThis.location.assign(href);
}

function defaultRevisionUrl(payload: PrototypeArtifactPayload, revisionId: string): string {
    if (payload.prototypeReadUrl) {
        const sep = payload.prototypeReadUrl.includes("?") ? "&" : "?";
        return `${payload.prototypeReadUrl}${sep}sessionId=${encodeURIComponent(
            payload.sessionId,
        )}&prototypeId=${encodeURIComponent(payload.prototype.prototypeId)}&revisionId=${encodeURIComponent(revisionId)}`;
    }
    if (payload.projectId && payload.sessionId) {
        return `/api/owner/projects/${encodeURIComponent(payload.projectId)}/sessions/${encodeURIComponent(
            payload.sessionId,
        )}/prototypes/${encodeURIComponent(payload.prototype.prototypeId)}/${encodeURIComponent(revisionId)}`;
    }
    return `/api/session-prototype?sessionId=${encodeURIComponent(
        payload.sessionId,
    )}&prototypeId=${encodeURIComponent(payload.prototype.prototypeId)}&revisionId=${encodeURIComponent(revisionId)}`;
}

export function PrototypeArtifactSurface({ payload, showLogo = true }: PrototypeArtifactSurfaceProps) {
    const activePayload = payload;
    const prototype = activePayload?.prototype;
    const [activeRevisionId, setActiveRevisionId] = useState(
        activePayload?.initialRevisionId || prototype?.latestRevision.revisionId || "",
    );
    const activeRevision: PrototypeRevisionSummary | undefined = useMemo(
        () => prototype?.revisions.find((rev) => rev.revisionId === activeRevisionId) ?? prototype?.latestRevision,
        [prototype, activeRevisionId],
    );
    const [activeScreenId, setActiveScreenId] = useState(() => activeRevision?.screens[0]?.id ?? "");
    const [activeStateId, setActiveStateId] = useState(() => activeRevision?.states[0]?.id ?? "");
    const [htmlCache, setHtmlCache] = useState<Record<string, string>>(() =>
        activePayload && activePayload.initialRevisionId
            ? { [activePayload.initialRevisionId]: activePayload.html }
            : {},
    );
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [captureError, setCaptureError] = useState("");
    const [interactionMode, setInteractionMode] = useState<"interact" | "annotate">("interact");
    const [navEpoch, setNavEpoch] = useState(0);
    const [annotations, setAnnotations] = useState<PrototypeAnnotationItem[]>([]);
    const [decisions, setDecisions] = useState<PrototypeDecisionEntry[]>([]);
    const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
    const [generalNote, setGeneralNote] = useState("");
    const [sending, setSending] = useState(false);
    const [sentMessage, setSentMessage] = useState("");
    const [sendError, setSendError] = useState("");
    const [closing, setClosing] = useState(false);
    const [closed, setClosed] = useState(false);

    useEffect(() => {
        if (!activeRevision) return;
        if (!activeRevision.screens.some((s) => s.id === activeScreenId)) {
            setActiveScreenId(activeRevision.screens[0]?.id ?? "");
        }
        if (!activeRevision.states.some((s) => s.id === activeStateId)) {
            setActiveStateId(activeRevision.states[0]?.id ?? "");
        }
    }, [activeRevision, activeScreenId, activeStateId]);

    useEffect(() => {
        if (!activePayload || !activeRevisionId) return;
        if (htmlCache[activeRevisionId] !== undefined) return;
        let canceled = false;
        setLoading(true);
        setLoadError("");
        const headers: Record<string, string> = {};
        if (activePayload.token) headers["x-runwield-review-token"] = activePayload.token;
        fetch(defaultRevisionUrl(activePayload, activeRevisionId), { headers })
            .then(async (response) => {
                const body: LoadedRevisionResponse = await response.json().catch(() => ({}));
                if (!response.ok || typeof body.html !== "string") {
                    throw new Error(body.error || `Failed to load revision ${activeRevisionId}.`);
                }
                if (!canceled) {
                    const html = body.html;
                    setHtmlCache((prev) => ({ ...prev, [activeRevisionId]: html }));
                }
            })
            .catch((error: Error) => {
                if (!canceled) setLoadError(error.message || "Failed to load prototype revision.");
            })
            .finally(() => {
                if (!canceled) setLoading(false);
            });
        return () => {
            canceled = true;
        };
    }, [activePayload, activeRevisionId, htmlCache]);

    if (!activePayload || !prototype || !activeRevision) {
        return (
            <div className="rw-prototype-status" role="alert">
                Prototype unavailable.
            </div>
        );
    }

    const activeHtml = htmlCache[activeRevision.revisionId];
    const revisionAnnotations = annotations.filter(
        (item) =>
            item.prototypeRef.prototypeId === prototype.prototypeId &&
            item.prototypeRef.revisionId === activeRevision.revisionId,
    );
    const hasFeedback = annotations.length > 0 || decisions.length > 0 || generalNote.trim().length > 0;
    const canSendFeedback = Boolean(activePayload.projectId && activePayload.sessionId) || Boolean(activePayload.token);

    async function handleClose() {
        if (closing || closed || !activePayload) return;
        if (activePayload.returnHref) {
            workspaceNavigate(activePayload.returnHref);
            return;
        }
        setClosing(true);
        try {
            if (activePayload.mode !== "dev" && activePayload.token) {
                await fetch(`/api/review/exit?token=${encodeURIComponent(activePayload.token)}`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "x-runwield-review-token": activePayload.token,
                    },
                    body: JSON.stringify({ reviewType: "plan" }),
                });
            }
            setClosed(true);
            globalThis.setTimeout(() => {
                globalThis.close?.();
            }, 0);
        } finally {
            setClosing(false);
        }
    }

    async function handleSendFeedback() {
        if (sending || !hasFeedback || !activePayload || !prototype) return;
        setSending(true);
        setSendError("");
        setSentMessage("");
        const parts = [
            formatPrototypeAnnotationsFeedback(annotations),
            formatPrototypeDecisionsFeedback(decisions),
            generalNote.trim(),
        ].filter(Boolean);
        const feedback = parts.join("\n\n");
        const prototypeAnnotations = toPrototypeHandoffAnnotations(annotations);
        try {
            if (activePayload.projectId && activePayload.sessionId) {
                const response = await fetch(
                    `/api/owner/projects/${encodeURIComponent(activePayload.projectId)}/sessions/${encodeURIComponent(
                        activePayload.sessionId,
                    )}/continue`,
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-runwield-csrf": decodeURIComponent(ownerCookie("rw_owner_csrf")),
                        },
                        body: JSON.stringify({
                            requestId: `proto-feedback-${crypto.randomUUID()}`,
                            text: feedback,
                            images: [],
                        }),
                    },
                );
                const body: OwnerMessageError = await response.json().catch(() => ({}));
                if (!response.ok || body.error) {
                    throw new Error(body.error || `Request failed with ${response.status}`);
                }
                setAnnotations([]);
                setDecisions([]);
                setGeneralNote("");
                setSelectedAnnotationId(null);
                setSentMessage("Feedback sent to the Session.");
                return;
            }
            if (activePayload.token) {
                const response = await fetch(`/api/review/feedback?token=${encodeURIComponent(activePayload.token)}`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "x-runwield-review-token": activePayload.token,
                    },
                    body: JSON.stringify({
                        approved: false,
                        feedback,
                        annotations: [],
                        prototypeAnnotations,
                    }),
                });
                if (!response.ok) {
                    const text = await response.text();
                    throw new Error(text || `Feedback submission failed: ${response.status}`);
                }
                setAnnotations([]);
                setDecisions([]);
                setGeneralNote("");
                setSelectedAnnotationId(null);
                setSentMessage("Feedback sent.");
            }
        } catch (error) {
            setSendError(error instanceof Error ? error.message : String(error));
        } finally {
            setSending(false);
        }
    }

    function handleAddAnnotation(annotation: Annotation) {
        if (!activeRevision || !activePayload || !prototype) return;
        const resolved = resolveCapturedPrototypeContext(annotation, activeRevision);
        if (!resolved.ok) {
            setCaptureError(resolved.error);
            return;
        }
        setCaptureError("");
        setAnnotations((items) => [
            ...items,
            {
                prototypeRef: {
                    sessionId: activePayload.sessionId,
                    prototypeId: prototype.prototypeId,
                    revisionId: activeRevision.revisionId,
                },
                prototypeTitle: prototype.title,
                ...(resolved.screen ? { screen: resolved.screen } : {}),
                ...(resolved.state ? { state: resolved.state } : {}),
                annotation,
            },
        ]);
        setSelectedAnnotationId(annotation.id);
    }

    function handleRemoveAnnotation(id: string) {
        setAnnotations((items) => items.filter((item) => item.annotation.id !== id));
        if (selectedAnnotationId === id) setSelectedAnnotationId(null);
    }

    function handleArtifactAction(action: ArtifactAction): ArtifactActionResult {
        if (!activeRevision || !activePayload || !prototype) {
            return { ok: false, reason: "unavailable" };
        }
        const validation = validatePrototypeDecisionAction(action);
        if (!validation.ok) {
            setCaptureError(`Prototype decision rejected: ${validation.reason}.`);
            return validation;
        }
        setCaptureError("");
        const activeScreen = activeRevision.screens.find((s) => s.id === activeScreenId);
        const activeState = activeRevision.states.find((s) => s.id === activeStateId);
        const entry: PrototypeDecisionEntry = {
            id: action.id,
            prototypeRef: {
                sessionId: activePayload.sessionId,
                prototypeId: prototype.prototypeId,
                revisionId: activeRevision.revisionId,
            },
            prototypeTitle: prototype.title,
            ...(activeScreen ? { screen: activeScreen } : {}),
            ...(activeState ? { state: activeState } : {}),
            action: action.action,
            label: action.label,
            ...(action.value !== undefined ? { value: action.value } : {}),
            capturedAt: new Date().toISOString(),
        };
        setDecisions((items) => upsertPrototypeDecision(items, entry));
        return { ok: true as const };
    }

    function handleRemoveDecision(id: string) {
        setDecisions((items) => items.filter((item) => item.id !== id));
    }

    return (
        <ThemeProvider
            defaultTheme="dark"
            defaultColorTheme="runwield"
            storageKey="runwield-review-theme-mode"
            colorThemeStorageKey="runwield-review-color-theme"
        >
            <TooltipProvider>
                <div className="rw-plannotator-host rw-plan-review rw-artifact-read" data-artifact-kind="prototype">
                    <header className="rw-plannotator-toolbar">
                        <div className="rw-plan-review-heading rw-artifact-read-heading">
                            {showLogo && <img src="/brand/logo.svg" alt="" aria-hidden="true" />}
                            <div className="rw-artifact-read-title-block">
                                <h1>{activePayload.title}</h1>
                                <p className="rw-artifact-path">
                                    Prototype · {prototype.prototypeId}@{activeRevision.revisionId}
                                </p>
                            </div>
                        </div>
                        <div className="rw-plan-review-actions">
                            <button
                                className="rw-artifact-close-button rw-review-action-button"
                                type="button"
                                onClick={handleClose}
                                disabled={closing || closed}
                            >
                                {activePayload.returnHref ? (
                                    activePayload.returnLabel || "Back to Session"
                                ) : closing ? (
                                    <RunWieldThinkingDots label="Closing" />
                                ) : closed ? (
                                    "Closed"
                                ) : (
                                    "Close"
                                )}
                            </button>
                        </div>
                    </header>

                    <div
                        className="rw-prototype-review-layout"
                        style={{ display: "grid", gridTemplateColumns: "1fr 320px", minHeight: "calc(100vh - 56px)" }}
                    >
                        <div className="rw-prototype-review-pane">
                            <div className="rw-prototype-review-toolbar">
                                <div className="rw-prototype-selectors">
                                    {prototype.revisions.length > 1 && (
                                        <label className="rw-prototype-field">
                                            <span>Revision</span>
                                            <select
                                                value={activeRevision.revisionId}
                                                onChange={(event) => {
                                                    setActiveRevisionId(event.target.value);
                                                    setNavEpoch((n) => n + 1);
                                                    setSelectedAnnotationId(null);
                                                }}
                                            >
                                                {prototype.revisions.map((rev) => (
                                                    <option key={rev.revisionId} value={rev.revisionId}>
                                                        {rev.revisionId} — {rev.title}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                    {activeRevision.screens.length > 0 && (
                                        <label className="rw-prototype-field">
                                            <span>Screen</span>
                                            <select
                                                value={activeScreenId}
                                                onChange={(event) => {
                                                    setActiveScreenId(event.target.value);
                                                    setNavEpoch((n) => n + 1);
                                                    setSelectedAnnotationId(null);
                                                }}
                                            >
                                                {activeRevision.screens.map((screen) => (
                                                    <option key={screen.id} value={screen.id}>
                                                        {screen.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                    {activeRevision.states.length > 0 && (
                                        <label className="rw-prototype-field">
                                            <span>State</span>
                                            <select
                                                value={activeStateId}
                                                onChange={(event) => {
                                                    setActiveStateId(event.target.value);
                                                    setNavEpoch((n) => n + 1);
                                                    setSelectedAnnotationId(null);
                                                }}
                                            >
                                                {activeRevision.states.map((state) => (
                                                    <option key={state.id} value={state.id}>
                                                        {state.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                </div>
                                <RunWieldSegmentedControl
                                    className="rw-prototype-mode-group"
                                    role="group"
                                    aria-label="Prototype interaction mode"
                                >
                                    <button
                                        type="button"
                                        className={interactionMode === "interact" ? "active" : undefined}
                                        aria-pressed={interactionMode === "interact"}
                                        onClick={() => setInteractionMode("interact")}
                                    >
                                        <span>Interact</span>
                                    </button>
                                    <button
                                        type="button"
                                        className={interactionMode === "annotate" ? "active" : undefined}
                                        aria-pressed={interactionMode === "annotate"}
                                        onClick={() => setInteractionMode("annotate")}
                                    >
                                        <span>Annotate</span>
                                    </button>
                                </RunWieldSegmentedControl>
                            </div>

                            {captureError && (
                                <div className="rw-prototype-status" role="alert">
                                    {captureError}
                                </div>
                            )}

                            <div className="rw-prototype-viewer-stage">
                                {loadError ? (
                                    <div className="rw-prototype-status" role="alert">
                                        {loadError}
                                    </div>
                                ) : loading || activeHtml === undefined ? (
                                    <div className="rw-prototype-status" role="status">
                                        Loading prototype…
                                    </div>
                                ) : (
                                    <HtmlViewer
                                        key={`${prototype.prototypeId}:${activeRevision.revisionId}:${activeScreenId}:${activeStateId}:${navEpoch}`}
                                        rawHtml={preparePrototypeHtml(activeHtml, {
                                            screen: activeRevision.screens.find((s) => s.id === activeScreenId),
                                            state: activeRevision.states.find((s) => s.id === activeStateId),
                                            initHook: activeRevision.initHook,
                                        })}
                                        sandbox="allow-scripts"
                                        resourcePolicy="self-contained"
                                        displayedContextAttributes={[
                                            { key: "screen", attribute: "data-screen" },
                                            { key: "state", attribute: "data-state" },
                                        ]}
                                        annotations={revisionAnnotations.map((item) => item.annotation)}
                                        onAddAnnotation={handleAddAnnotation}
                                        onSelectAnnotation={setSelectedAnnotationId}
                                        selectedAnnotationId={selectedAnnotationId}
                                        mode="comment"
                                        inputMethod="pinpoint"
                                        annotateModeActive={interactionMode === "annotate"}
                                        onAnnotateModeExit={() => setInteractionMode("interact")}
                                        onAnnotateModeToggle={() =>
                                            setInteractionMode((mode) =>
                                                mode === "interact" ? "annotate" : "interact",
                                            )
                                        }
                                        pageNavigation
                                        onArtifactAction={handleArtifactAction}
                                        onOpenLink={() => {
                                            setNavEpoch((n) => n + 1);
                                            setSelectedAnnotationId(null);
                                        }}
                                    />
                                )}
                            </div>
                        </div>

                        <aside
                            className="rw-prototype-sidebar-notes"
                            aria-label="Prototype feedback"
                            style={{
                                padding: "1rem",
                                borderLeft: "1px solid var(--rw-border, #2a2f3a)",
                                overflowY: "auto",
                            }}
                        >
                            {decisions.length > 0 && (
                                <section className="rw-prototype-staged-decisions" aria-label="Staged Decisions">
                                    <h3>Staged Decisions ({decisions.length})</h3>
                                    <ul>
                                        {decisions.map((decision) => {
                                            const pairs = formatPrototypeDecisionPairs(decision.value);
                                            return (
                                                <li key={decision.id} className="rw-prototype-sidebar-note">
                                                    <div className="rw-prototype-sidebar-note-meta">
                                                        <strong>{decision.label || decision.action}</strong>
                                                        <button
                                                            type="button"
                                                            className="rw-prototype-sidebar-note-remove"
                                                            onClick={() => handleRemoveDecision(decision.id)}
                                                            aria-label="Remove staged decision"
                                                        >
                                                            Remove
                                                        </button>
                                                    </div>
                                                    {(decision.screen || decision.state) && (
                                                        <p className="rw-prototype-decision-context">
                                                            {decision.prototypeRef.revisionId}
                                                            {decision.screen ? ` · ${decision.screen.label}` : ""}
                                                            {decision.state ? ` · ${decision.state.label}` : ""}
                                                        </p>
                                                    )}
                                                    {pairs.length > 0 && (
                                                        <div className="rw-prototype-decision-values">
                                                            {pairs.map((pair) => (
                                                                <span
                                                                    key={pair.key}
                                                                    className="rw-prototype-decision-pill"
                                                                >
                                                                    <code>{pair.key}</code>: {pair.display}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </section>
                            )}
                            <h3>Annotations ({annotations.length})</h3>
                            {annotations.length === 0 ? (
                                <p>Switch to Annotate mode to comment on elements, or add a note below.</p>
                            ) : (
                                <ul>
                                    {annotations.map((item) => (
                                        <li
                                            key={item.annotation.id}
                                            className="rw-prototype-sidebar-note"
                                            data-selected={selectedAnnotationId === item.annotation.id}
                                        >
                                            <div className="rw-prototype-sidebar-note-meta">
                                                <span>
                                                    {item.prototypeRef.revisionId}
                                                    {item.screen ? ` · ${item.screen.label}` : ""}
                                                    {item.state ? ` · ${item.state.label}` : ""}
                                                </span>
                                                <button
                                                    type="button"
                                                    className="rw-prototype-sidebar-note-remove"
                                                    onClick={() => handleRemoveAnnotation(item.annotation.id)}
                                                    aria-label="Remove annotation"
                                                >
                                                    Remove
                                                </button>
                                            </div>
                                            <p>{item.annotation.text || "(no comment)"}</p>
                                        </li>
                                    ))}
                                </ul>
                            )}

                            {canSendFeedback && (
                                <div style={{ marginTop: "1rem", display: "grid", gap: "0.5rem" }}>
                                    <label htmlFor="rw-prototype-general-note">Note for Session</label>
                                    <textarea
                                        id="rw-prototype-general-note"
                                        rows={4}
                                        value={generalNote}
                                        onChange={(event) => setGeneralNote(event.target.value)}
                                        placeholder="Summarize what should change…"
                                    />
                                    <RunWieldButton
                                        type="button"
                                        disabled={!hasFeedback || sending}
                                        onClick={handleSendFeedback}
                                    >
                                        {sending ? <RunWieldThinkingDots label="Sending" /> : "Send feedback"}
                                    </RunWieldButton>
                                    {sentMessage && (
                                        <p role="status">
                                            {sentMessage}{" "}
                                            {activePayload.returnHref && (
                                                <a href={activePayload.returnHref}>
                                                    {activePayload.returnLabel || "Back to Session"}
                                                </a>
                                            )}
                                        </p>
                                    )}
                                    {sendError && <p role="alert">{sendError}</p>}
                                </div>
                            )}
                        </aside>
                    </div>
                </div>
            </TooltipProvider>
        </ThemeProvider>
    );
}
