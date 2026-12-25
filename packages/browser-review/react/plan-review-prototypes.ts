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
    retiredAt?: string;
    latestRevision: PrototypeRevisionSummary;
    revisions: PrototypeRevisionSummary[];
}

export interface PrototypeAnnotationItem {
    prototypeRef: {
        planId: string;
        prototypeId: string;
        revisionId: string;
    };
    prototypeTitle: string;
    screen?: PrototypeScreen;
    state?: PrototypeState;
    annotation: Annotation;
}

export interface PrototypeHandoffAnnotation {
    prototypeRef: {
        planId: string;
        prototypeId: string;
        revisionId: string;
    };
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
    const context = annotation.htmlElementContext;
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

export function formatPrototypeAnnotationScreen(item: PrototypeAnnotationItem): string | undefined {
    const fromDisplayed = item.annotation.displayedContext?.entries.find((entry) => entry.key === "screen")?.value;
    if (item.screen) return `${item.screen.label} (${item.screen.id})`;
    if (fromDisplayed) return inlineText(fromDisplayed, 120);
    return undefined;
}

export function formatPrototypeAnnotationState(item: PrototypeAnnotationItem): string | undefined {
    const fromDisplayed = item.annotation.displayedContext?.entries.find((entry) => entry.key === "state")?.value;
    if (item.state) return `${item.state.label} (${item.state.id})`;
    if (fromDisplayed) return inlineText(fromDisplayed, 120);
    return undefined;
}

export function formatPrototypeAnnotationsFeedback(items: readonly PrototypeAnnotationItem[] = []): string {
    if (!items.length) return "";
    const lines = ["## Prototype Feedback", ""];
    items.forEach((item, index) => {
        const ref = `${item.prototypeRef.planId}/${item.prototypeRef.prototypeId}@${item.prototypeRef.revisionId}`;
        const screen = formatPrototypeAnnotationScreen(item);
        const state = formatPrototypeAnnotationState(item);
        const anchor = describePrototypeAnnotationAnchor(item.annotation);
        const elementName = inlineText(item.annotation.htmlElementContext?.name, 120);
        const originalText = inlineText(item.annotation.originalText || item.annotation.htmlElementContext?.text, 240);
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
            planId: item.prototypeRef.planId,
            prototypeId: item.prototypeRef.prototypeId,
            revisionId: item.prototypeRef.revisionId,
        },
        prototypeTitle: item.prototypeTitle,
        ...(formatPrototypeAnnotationScreen(item) ? { screen: formatPrototypeAnnotationScreen(item) } : {}),
        ...(formatPrototypeAnnotationState(item) ? { state: formatPrototypeAnnotationState(item) } : {}),
        ...(describePrototypeAnnotationAnchor(item.annotation)
            ? { anchor: describePrototypeAnnotationAnchor(item.annotation) }
            : {}),
        ...(inlineText(item.annotation.originalText || item.annotation.htmlElementContext?.text, 240)
            ? {
                  originalText: inlineText(
                      item.annotation.originalText || item.annotation.htmlElementContext?.text,
                      240,
                  ),
              }
            : {}),
        ...(inlineText(item.annotation.text, 1000) ? { comment: inlineText(item.annotation.text, 1000) } : {}),
    }));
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
