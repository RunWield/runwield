import quikdown from "quikdown";
import { stripRuntimeFields } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import { injectFrontMatter, planDocumentMarkdown, resolvePlanExecutionPolicy } from "./format.ts";

export interface ReviewDocumentSource {
    attrs: PlanFrontMatter;
    body: string;
}

/** Project Markdown to the same review meaning used by formatting-equivalence checks. */
export function reviewMarkdownEvidence(source: string): string {
    // Rendering can trim code, omit list ordinals, or discard extra table cells.
    // Preserve those source details, and treat raw HTML as opaque content.
    const protectedSource: string[] =
        source.match(
            /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$|(`+)[^`]*?\2|<!--[\s\S]*?-->|<([a-z][\w:-]*)\b[^>]*>[\s\S]*?<\/\3\s*>|<\/?[a-z][^>]*>|^ {0,3}\[\^[^\]]+\]:[^\n]*(?:\n[ \t]+[^\n]*)*/gim,
        ) || [];
    const ordinals = source.match(/^[ \t]*\d+\.(?=\s)/gm) || [];
    const tables: string[][][] = [];
    let rows: string[][] = [];
    let inListItem = false;
    for (const line of [...source.split(/\r?\n/), ""]) {
        if (/^[ \t]*(?:[-*+]|\d+\.)\s+\S/.test(line)) inListItem = true;
        else if (!/^[ \t]+\S/.test(line)) inListItem = false;
        if (!inListItem && /^(?: {4}|\t)/.test(line)) protectedSource.push(line);
        if (line.includes("|")) {
            rows.push(
                line
                    .trim()
                    .replace(/^\||\|$/g, "")
                    .split("|")
                    .map((cell) => cell.trim().replace(/^(:?)-+(:?)$/, "$1-$2")),
            );
        } else {
            // quikdown also recognizes consecutive pipe rows without a separator.
            if (rows.length > 1) tables.push(rows);
            rows = [];
        }
    }
    // Unsafe destinations must stay distinct. This HTML is comparison evidence only, never display output.
    const body = source.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(\r?\n)(?:[ \t]*\r?\n)+[ \t]*$/, "$1");
    const html = quikdown(body, {
        allow_unsafe_urls: true,
        reference_links: true,
    });
    // quikdown can append an unmatched paragraph closer after a terminal table
    // depending on the final blank line. Table cells are compared separately above.
    const normalized = html
        .replace(/<\/table>\n<\/p>$/, "</table>")
        .replace(/<[^>]*>|[^<]+/g, (part) => (part.startsWith("<") ? part : part.replace(/\r?\n/g, " ")));
    return JSON.stringify({ protectedSource, ordinals, tables, normalized });
}

export function reviewFrontMatterEvidence(attrs: PlanFrontMatter): string {
    // Retained Plans may synthesize createdAt when historical files omit it.
    return planDocumentMarkdown(
        injectFrontMatter("", stripRuntimeFields({ ...attrs, createdAt: "1970-01-01T00:00:00.000Z" })),
    );
}

/** Compare effective policy without changing the existing serialized review fingerprint. */
function reviewDefinitionEvidence(attrs: PlanFrontMatter): string {
    const policy = resolvePlanExecutionPolicy(attrs);
    if (!policy.ok) return reviewFrontMatterEvidence(attrs);
    const { executionAgent, collaborationRecommendation } = policy.policy;
    return reviewFrontMatterEvidence({ ...attrs, executionAgent, collaborationRecommendation });
}

export function sameReviewedMarkdown(left: string, right: string): boolean {
    return left === right || reviewMarkdownEvidence(left) === reviewMarkdownEvidence(right);
}

/**
 * Compare what the user reviewed with the current human-owned Plan document.
 *
 * A revision hashes the exact bytes, so YAML formatting alone makes it stale.
 * Review approval cares about meaning: canonicalize document Front Matter, omit
 * controller-owned projections, and compare Markdown meaning without prose wrapping
 * or table padding. The eventual write still uses the current byte revision as
 * its atomic compare-and-set.
 */
export function reviewSourceStillMatches(
    current: ReviewDocumentSource,
    originalAttrs: PlanFrontMatter,
    originalBody: string,
): boolean {
    return (
        sameReviewedMarkdown(current.body, originalBody) &&
        reviewFrontMatterEvidence(current.attrs) === reviewFrontMatterEvidence(originalAttrs)
    );
}

/** Decide whether reopening a saved approval should return the Plan to draft. */
export function reviewDefinitionStillMatches(
    current: ReviewDocumentSource,
    originalAttrs: PlanFrontMatter,
    originalBody: string,
): boolean {
    return (
        sameReviewedMarkdown(current.body, originalBody) &&
        reviewDefinitionEvidence(current.attrs) ===
            reviewDefinitionEvidence({ ...originalAttrs, status: current.attrs.status })
    );
}

/** Normalize reviewed definition and prose when proving an accepted generation. */
export function reviewedDefinitionEvidence(source: ReviewDocumentSource): string {
    return JSON.stringify([reviewDefinitionEvidence(source.attrs), reviewMarkdownEvidence(source.body)]);
}
