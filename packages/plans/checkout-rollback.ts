import {
    getRecordedPlanWriteFrontMatterRevision,
    getRecordedPlanWriteRevision,
    writeRetainedPlanMarkdown,
} from "./checkout-markdown.ts";
import { readCheckoutPlan } from "./checkout-plan-read.ts";
import { splitPlanMarkdownBody } from "./format.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { planEffectsAreSettled } from "./transition-journal.ts";
import { restoreOwnControllerWrite } from "./workflow-controller.ts";

async function readCurrentPlan(cwd: string, planName: string): Promise<LoadedPlan | null> {
    const document = await readCheckoutPlan(cwd, planName).catch(() => null);
    return document?.kind === "loaded" ? document : null;
}

/**
 * Undo this transaction's own Plan write, but only when it can prove the write
 * was its own.
 *
 * The Plan lock keeps other RunWield writers out, but it cannot stop an editor,
 * a shell command, or a `git checkout` from touching the same file. So a changed
 * revision alone is not evidence of authorship, and blindly restoring would
 * silently destroy an outside edit.
 *
 * `getRecordedPlanWriteRevision` closes that gap: every RunWield Plan write goes
 * through one revision-checked writer that records what it wrote. If the file
 * still holds exactly those bytes, this transaction is the last writer and the
 * restore is safe. If it holds anything else, someone outside the lock wrote
 * last and we fail closed with a journal.
 *
 * The body is handled separately because RunWield does not own it. When the file
 * holds RunWield's Front Matter but a body someone else edited, the safe undo is
 * a Front-Matter-only revert: put back the metadata this transaction changed and
 * leave the user's prose exactly as they wrote it. That case is expected, not
 * exceptional — bodies are edited outside RunWield by design.
 *
 * @returns the restored revision, or null when restoring is not provably safe.
 */
export async function restoreOwnPlanWrite({
    projectRoot,
    planName,
    beforePlan,
    currentRevision,
}: {
    projectRoot: string;
    planName: string;
    beforePlan: LoadedPlan;
    currentRevision?: string;
}): Promise<string | null> {
    if (!currentRevision) return null;
    if (currentPackageProject()) return null;
    if (
        !(await restoreOwnControllerWrite(projectRoot, { planName, planId: beforePlan.attrs.planId }, beforePlan.attrs))
    )
        return null;
    if (currentRevision === beforePlan.revision) return currentRevision;
    const ownsWholeFile = currentRevision === getRecordedPlanWriteRevision(beforePlan.path);
    const current = ownsWholeFile ? null : await readCurrentPlan(projectRoot, planName);
    // A controller-only write leaves no authored document revision. After undoing
    // that write, a user's body-only edit needs no compensating document write.
    if (current && planEffectsAreSettled(beforePlan, current)) return current.revision;
    let restoredMarkdown = beforePlan.markdown;
    if (!ownsWholeFile) {
        // Not our bytes as a whole. The only remaining provably-safe undo is the
        // Front Matter, and only if RunWield is still its author.
        if (
            !current ||
            current.revision !== currentRevision ||
            !current.frontMatterRevision ||
            current.frontMatterRevision !== getRecordedPlanWriteFrontMatterRevision(beforePlan.path)
        )
            return null;
        try {
            restoredMarkdown = `${splitPlanMarkdownBody(beforePlan.markdown).frontMatterBlock}${
                splitPlanMarkdownBody(current.markdown).body
            }`;
        } catch {
            return null;
        }
    }
    try {
        // Compare-and-set against the bytes we just proved carry our metadata, so a
        // writer that slips in between the check and the write loses the race
        // instead of being overwritten.
        await writeRetainedPlanMarkdown(beforePlan.path, restoredMarkdown, currentRevision);
    } catch {
        return null;
    }
    const restored = await readCurrentPlan(projectRoot, planName);
    if (!restored?.revision) return null;
    if (ownsWholeFile) return restored.revision === beforePlan.revision ? restored.revision : null;
    // A Front-Matter-only revert cannot reproduce the original whole-file revision,
    // so the proof is that the metadata matches and the user's body survived.
    return restored.frontMatterRevision &&
        restored.frontMatterRevision === beforePlan.frontMatterRevision &&
        restored.body === current?.body
        ? restored.revision
        : null;
}
