import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { applyPatch, parsePatch } from "diff";

const patches = new Map(
    parsePatch(readFileSync(new URL("../patches/plannotator/review-editor-pierre.patch", import.meta.url), "utf8"))
        .map((patch) => [patch.oldFileName?.replace(/^a\//, ""), patch]),
);

/** Apply the checked-in port without modifying the pinned submodule checkout. */
export function reviewEditorSource(plannotator: string, path: string, source: string): string | undefined {
    const patch = patches.get(relative(plannotator, path).replaceAll("\\", "/"));
    if (!patch) return;
    const result = applyPatch(source.replaceAll("\r\n", "\n"), patch);
    if (result === false) throw new Error(`The pinned Plannotator source changed: ${path}`);
    return result;
}
