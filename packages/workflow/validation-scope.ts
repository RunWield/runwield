/**
 * @module workflow/validation-scope
 * Whether Workflow Validation applies at all, and what counts as implementation work.
 *
 * These are policy decisions, not review mechanics: they run before any reviewer,
 * command, or worktree is involved, and they change when the lifecycle rules change
 * rather than when review behavior does.
 */

import { createHash } from "node:crypto";
import type { TriageMeta } from "./state.ts";

function diffPaths(header: string) {
    const match = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/m.exec(header);
    return match ? [match[1], match[2]] : [];
}
export function extractDiffPaths(diff: string) {
    return diff.split("\n").flatMap(diffPaths);
}
function isPlanDocumentPath(path: string) {
    return /^docs\/plans\/.+\.md$/.test(path) || path.startsWith(".wld/internal/") || path === ".wld/project.json";
}
export function candidateIdentity(diff: string, _planName?: string) {
    const contents = diff
        .split(/(?=^diff --git )/m)
        .filter((section) => {
            const paths = diffPaths(section);
            return !paths.length || !paths.every(isPlanDocumentPath);
        })
        .join("");
    return createHash("sha256").update(contents).digest("hex");
}

/**
 * Whether a diff contains work outside the Plan document itself.
 *
 * An unparseable-but-non-empty diff counts as implementation. Failing open here is
 * deliberate: treating an unreadable diff as "no work" would let a Plan claim
 * completion with changes RunWield could not account for.
 */
export function hasImplementationDiff(diffText: string, _planName: string): boolean {
    if (!diffText.trim()) return false;
    const diffPaths = extractDiffPaths(diffText);
    if (diffPaths.length === 0) return true;
    return diffPaths.some((path) => !isPlanDocumentPath(path));
}

/**
 * Whether a Plan carries implementation work: it enters Workflow Validation, and
 * its completion claim has to be backed by a real diff.
 *
 * Routing and evidence are two questions, but one rule answers both, so there is
 * one body. {@link requiresImplementationDiff} is the same function under the name
 * the evidence check reads by.
 */
export function shouldRunWorkflowValidation(triageMeta: TriageMeta | undefined): boolean {
    return triageMeta?.classification === "PLANNED_CHANGE" || triageMeta?.classification === "PROJECT";
}

/**
 * {@link shouldRunWorkflowValidation}, named for the evidence check that reads
 * `requiresImplementationDiff(meta) && !hasImplementationDiff(diff, plan)`.
 *
 * An alias, not a copy: there is one rule, so the two cannot drift. If a work kind
 * ever needs review without producing code, giving this its own body is the edit
 * that expresses it — and having to make that edit deliberately is the point.
 */
export const requiresImplementationDiff = shouldRunWorkflowValidation;

/** A validated child Plan hands control back to its parent Epic. */
export function shouldContinueParentEpicAfterValidation(triageMeta: TriageMeta | undefined): boolean {
    return (
        triageMeta?.classification === "PLANNED_CHANGE" &&
        typeof triageMeta?.parentPlan === "string" &&
        triageMeta.parentPlan.trim().length > 0
    );
}
