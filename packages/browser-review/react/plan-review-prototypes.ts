import type { ArtifactAction, ArtifactActionResult, ArtifactJson } from "@plannotator/core/artifact-action";
import type { Annotation } from "@plannotator/ui/types.ts";
import type { PlanQuestionAnswer, PlanQuestionBlock } from "./plan-questions.ts";

const MAX_DECISION_VALUE_BYTES = 16384;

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

export interface PrototypeDecisionEntry {
    id: string;
    prototypeRef: PrototypeRef;
    prototypeTitle: string;
    screen?: PrototypeScreen;
    state?: PrototypeState;
    action: string;
    label: string;
    value?: ArtifactJson;
    matchedQuestionIds?: string[];
    capturedAt: string;
}

export interface PrototypeDecisionPair {
    key: string;
    display: string;
}

function isPlainJsonObject(value: ArtifactJson | undefined): value is { [key: string]: ArtifactJson } {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeJsonText(value: ArtifactJson): string {
    return JSON.stringify(value)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

function formatSingleDecisionValue(value: ArtifactJson): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
    return safeJsonText(value);
}

export function validatePrototypeDecisionAction(action: ArtifactAction): ArtifactActionResult {
    const serialized = JSON.stringify(action.value ?? null);
    if (serialized.length > MAX_DECISION_VALUE_BYTES) {
        return { ok: false, reason: "payload-too-large" };
    }
    return { ok: true };
}

function decisionScopeKey(entry: PrototypeDecisionEntry): string {
    return [
        entry.prototypeRef.planId ?? "",
        entry.prototypeRef.sessionId ?? "",
        entry.prototypeRef.prototypeId,
        entry.prototypeRef.revisionId,
        entry.action,
    ].join("\u0000");
}

export function upsertPrototypeDecision(
    items: readonly PrototypeDecisionEntry[],
    entry: PrototypeDecisionEntry,
): PrototypeDecisionEntry[] {
    if (items.some((item) => item.id === entry.id)) return [...items];
    const targetKey = decisionScopeKey(entry);
    const existingIndex = items.findIndex((item) => decisionScopeKey(item) === targetKey);
    if (existingIndex === -1) return [...items, entry];
    return items.map((item, index) => (index === existingIndex ? entry : item));
}

export function formatPrototypeDecisionPairs(value: ArtifactJson | undefined): PrototypeDecisionPair[] {
    if (value === undefined) return [];
    if (!isPlainJsonObject(value)) {
        return [{ key: "value", display: formatSingleDecisionValue(value) }];
    }
    return Object.entries(value).map(([key, item]) => ({
        key,
        display: formatSingleDecisionValue(item),
    }));
}

export function formatPrototypeDecisionsFeedback(items: readonly PrototypeDecisionEntry[] = []): string {
    if (!items.length) return "";
    const lines = ["## Prototype Decisions", ""];
    items.forEach((item, index) => {
        const ref = formatPrototypeRef(item.prototypeRef);
        const title = inlineText(item.prototypeTitle, 120) || item.prototypeRef.prototypeId;
        const actionName = inlineText(item.action, 120) || "decision";
        const actionLabel = inlineText(item.label, 120);
        const screen = item.screen ? `${item.screen.label} (${item.screen.id})` : undefined;
        const state = item.state ? `${item.state.label} (${item.state.id})` : undefined;
        const headerLabel = actionLabel ? ` — ${actionLabel}` : "";

        lines.push(`${index + 1}. **${title}** (\`${ref}\`) — \`${actionName}\`${headerLabel}`);
        if (screen) lines.push(`   - **Screen:** ${screen}`);
        if (state) lines.push(`   - **State:** ${state}`);
        if (item.value !== undefined) {
            if (isPlainJsonObject(item.value)) {
                for (const [key, val] of Object.entries(item.value)) {
                    const safeKey = inlineText(key, 120) || "value";
                    lines.push(`   - \`${safeKey}\`: \`${safeJsonText(val)}\``);
                }
            } else {
                lines.push(`   - **Value:** \`${safeJsonText(item.value)}\``);
            }
        }
        lines.push("");
    });
    return lines.join("\n").trim();
}

function coerceQuestionValue(
    question: NonNullable<PlanQuestionBlock["question"]>,
    raw: ArtifactJson,
): string | boolean | undefined {
    if (question.type === "yes_no") {
        if (typeof raw === "boolean") return raw;
        if (raw === "true") return true;
        if (raw === "false") return false;
        return undefined;
    }
    if (question.type === "text") {
        if (typeof raw === "string") return raw.trim().length > 0 ? raw : undefined;
        if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
        return undefined;
    }
    if (typeof raw === "string" && raw.trim().length > 0) return raw;
    return undefined;
}

export function matchPrototypeDecisionToQuestions(
    action: ArtifactAction,
    questions: readonly PlanQuestionBlock[],
): PlanQuestionAnswer[] {
    const byId = new Map<string, NonNullable<PlanQuestionBlock["question"]>>();
    for (const block of questions) {
        if (!block.error && block.id && block.question) {
            byId.set(block.id, block.question);
        }
    }
    if (byId.size === 0) return [];

    const matched: PlanQuestionAnswer[] = [];
    const seen = new Set<string>();
    const tryMatch = (id: string, raw: ArtifactJson) => {
        if (seen.has(id)) return;
        const question = byId.get(id);
        if (!question) return;
        const value = coerceQuestionValue(question, raw);
        if (value === undefined) return;
        seen.add(id);
        matched.push({ id, value });
    };

    if (isPlainJsonObject(action.value)) {
        for (const [key, raw] of Object.entries(action.value)) {
            tryMatch(key, raw);
        }
    }
    if (action.value !== undefined) {
        tryMatch(action.action, action.value);
    }
    return matched;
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
