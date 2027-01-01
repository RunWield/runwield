import type { Annotation } from "@plannotator/ui/types.ts";

export interface PrototypeScreen {
    id: string;
    label: string;
}

export interface PrototypeState {
    id: string;
    label: string;
}

export interface PrototypeRevisionSummary {
    revisionId: string;
    title: string;
    screens: PrototypeScreen[];
    states: PrototypeState[];
    initHook?: string;
    digest: string;
    submittedAt: string;
}

export interface PrototypeListItem {
    prototypeId: string;
    title: string;
    scope?: "product" | "technical";
    retiredAt?: string;
    latestRevision: PrototypeRevisionSummary;
    revisions: PrototypeRevisionSummary[];
}

export interface PrototypeRef {
    planId?: string;
    sessionId?: string;
    prototypeId: string;
    revisionId: string;
}

export interface PrototypeAnnotationItem {
    prototypeRef: PrototypeRef;
    prototypeTitle: string;
    screen?: PrototypeScreen;
    state?: PrototypeState;
    annotation: Annotation;
}

export interface PrototypeHandoffAnnotation {
    prototypeRef: PrototypeRef;
    prototypeTitle?: string;
    screen?: string;
    state?: string;
    anchor?: string;
    originalText?: string;
    comment?: string;
}

function inlineText(value: unknown, maxLength = 240): string {
    if (typeof value !== "string") return "";
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
}

export function describePrototypeAnnotationAnchor(annotation: Annotation): string | undefined {
    const context = annotation.elementContext;
    if (context?.path) return inlineText(context.path, 200);
    if (annotation.htmlAnchor && typeof annotation.htmlAnchor === "object") {
        const anchor = annotation.htmlAnchor as { selector?: unknown; path?: unknown; kind?: unknown };
        if (typeof anchor.selector === "string" && anchor.selector.trim()) return inlineText(anchor.selector, 200);
        if (typeof anchor.path === "string" && anchor.path.trim()) return inlineText(anchor.path, 200);
    }
    if (context?.tag) {
        const id = context.id ? `#${context.id}` : "";
        return `${context.tag}${id}`;
    }
    return undefined;
}

export type CapturedPrototypeContextResult =
    { ok: true; screen?: PrototypeScreen; state?: PrototypeState } | { ok: false; error: string };

export function resolveCapturedPrototypeContext(
    annotation: Annotation,
    revision: PrototypeRevisionSummary,
): CapturedPrototypeContextResult {
    const entries = annotation.displayedContext?.entries ?? [];
    const screenId = entries.find((entry) => entry.key === "screen")?.value?.trim();
    const stateId = entries.find((entry) => entry.key === "state")?.value?.trim();

    let screen: PrototypeScreen | undefined;
    if (revision.screens.length > 0) {
        if (!screenId) {
            return {
                ok: false,
                error: "The prototype frame did not report an active screen. Reload or reselect the screen and retry.",
            };
        }
        screen = revision.screens.find((item) => item.id === screenId);
        if (!screen) {
            return {
                ok: false,
                error: `The prototype frame reported unknown screen "${screenId}". Reload or reselect the screen and retry.`,
            };
        }
    } else if (screenId) {
        return {
            ok: false,
            error: `The prototype frame reported undeclared screen "${screenId}". Reload the prototype and retry.`,
        };
    }

    let state: PrototypeState | undefined;
    if (revision.states.length > 0) {
        if (!stateId) {
            return {
                ok: false,
                error: "The prototype frame did not report an active state. Reload or reselect the state and retry.",
            };
        }
        state = revision.states.find((item) => item.id === stateId);
        if (!state) {
            return {
                ok: false,
                error: `The prototype frame reported unknown state "${stateId}". Reload or reselect the state and retry.`,
            };
        }
    } else if (stateId) {
        return {
            ok: false,
            error: `The prototype frame reported undeclared state "${stateId}". Reload the prototype and retry.`,
        };
    }

    return { ok: true, ...(screen ? { screen } : {}), ...(state ? { state } : {}) };
}

export function formatPrototypeAnnotationScreen(item: PrototypeAnnotationItem): string | undefined {
    if (item.screen) return `${item.screen.label} (${item.screen.id})`;
    return undefined;
}

export function formatPrototypeAnnotationState(item: PrototypeAnnotationItem): string | undefined {
    if (item.state) return `${item.state.label} (${item.state.id})`;
    return undefined;
}

function formatPrototypeRef(ref: PrototypeRef): string {
    if (ref.planId) return `${ref.planId}/${ref.prototypeId}@${ref.revisionId}`;
    if (ref.sessionId) return `session:${ref.sessionId}/${ref.prototypeId}@${ref.revisionId}`;
    return `${ref.prototypeId}@${ref.revisionId}`;
}

export function formatPrototypeAnnotationsFeedback(items: readonly PrototypeAnnotationItem[] = []): string {
    if (!items.length) return "";
    const lines = ["## Prototype Feedback", ""];
    items.forEach((item, index) => {
        const ref = formatPrototypeRef(item.prototypeRef);
        const screen = formatPrototypeAnnotationScreen(item);
        const state = formatPrototypeAnnotationState(item);
        const anchor = describePrototypeAnnotationAnchor(item.annotation);
        const elementName = inlineText(item.annotation.elementContext?.name, 120);
        const originalText = inlineText(item.annotation.originalText || item.annotation.elementContext?.text, 240);
        const comment = inlineText(item.annotation.text, 1000) || "(no comment)";

        lines.push(`${index + 1}. **${item.prototypeTitle}** (\`${ref}\`)`);
        if (screen) lines.push(`   - **Screen:** ${screen}`);
        if (state) lines.push(`   - **State:** ${state}`);
        if (anchor || elementName) {
            const target = [anchor ? `\`${anchor}\`` : "", elementName ? `(${elementName})` : ""]
                .filter(Boolean)
                .join(" ");
            lines.push(`   - **Anchor:** ${target}`);
        }
        if (originalText) lines.push(`   - **Original element/text:** "${originalText}"`);
        lines.push(`   - **Feedback:** ${comment}`);
        lines.push("");
    });
    return lines.join("\n").trim();
}

export function toPrototypeHandoffAnnotations(
    items: readonly PrototypeAnnotationItem[] = [],
): PrototypeHandoffAnnotation[] {
    return items.map((item) => ({
        prototypeRef: {
            ...(item.prototypeRef.planId ? { planId: item.prototypeRef.planId } : {}),
            ...(item.prototypeRef.sessionId ? { sessionId: item.prototypeRef.sessionId } : {}),
            prototypeId: item.prototypeRef.prototypeId,
            revisionId: item.prototypeRef.revisionId,
        },
        prototypeTitle: item.prototypeTitle,
        ...(formatPrototypeAnnotationScreen(item) ? { screen: formatPrototypeAnnotationScreen(item) } : {}),
        ...(formatPrototypeAnnotationState(item) ? { state: formatPrototypeAnnotationState(item) } : {}),
        ...(describePrototypeAnnotationAnchor(item.annotation)
            ? { anchor: describePrototypeAnnotationAnchor(item.annotation) }
            : {}),
        ...(inlineText(item.annotation.originalText || item.annotation.elementContext?.text, 240)
            ? {
                  originalText: inlineText(item.annotation.originalText || item.annotation.elementContext?.text, 240),
              }
            : {}),
        ...(inlineText(item.annotation.text, 1000) ? { comment: inlineText(item.annotation.text, 1000) } : {}),
    }));
}

export function matchesPrototypeHandoffAnnotation(
    item: PrototypeAnnotationItem,
    note: PrototypeHandoffAnnotation,
): boolean {
    const [handoff] = toPrototypeHandoffAnnotations([item]);
    return (
        (note.prototypeRef.planId || "") === (handoff.prototypeRef.planId || "") &&
        (note.prototypeRef.sessionId || "") === (handoff.prototypeRef.sessionId || "") &&
        note.prototypeRef.prototypeId === handoff.prototypeRef.prototypeId &&
        note.prototypeRef.revisionId === handoff.prototypeRef.revisionId &&
        (note.screen || "") === (handoff.screen || "") &&
        (note.state || "") === (handoff.state || "") &&
        (note.anchor || "") === (handoff.anchor || "") &&
        (note.originalText || "") === (handoff.originalText || "") &&
        (note.comment || "") === (handoff.comment || "")
    );
}

export function preparePrototypeHtml(
    html: string,
    context: { screen?: PrototypeScreen; state?: PrototypeState; initHook?: string },
): string {
    const payload = JSON.stringify({
        screen: context.screen?.id ?? "",
        state: context.state?.id ?? "",
        initHook: context.initHook ?? "",
    });
    const bootstrap = `<script>(function(){var c=${payload};var r=document.documentElement;if(c.screen)r.dataset.screen=c.screen;if(c.state)r.dataset.state=c.state;function run(){if(c.initHook&&typeof window[c.initHook]==="function"){try{window[c.initHook]({screen:c.screen,state:c.state});}catch(_){}}try{window.dispatchEvent(new CustomEvent("runwield:prototype-context",{detail:{screen:c.screen,state:c.state}}));}catch(_){}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",run,{once:true});}else{run();}})();</script>`;
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, (match) => `${match}${bootstrap}`);
    }
    if (/<html[^>]*>/i.test(html)) {
        return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${bootstrap}</head>`);
    }
    return `${bootstrap}${html}`;
}
