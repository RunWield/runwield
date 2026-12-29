import { reviewEditorSource } from "../../../scripts/plannotator-review-source.ts";
import { resolve } from "node:path";
import type { Plugin } from "vite";

/** Keep the reviewed Pierre fork in Code Review. Plan readers still use stock Pierre. */
export function reviewSemanticRendererPlugin(plannotatorDir: string): Plugin {
    const reviewEditor = `${resolve(plannotatorDir, "packages/review-editor")}/`;
    return {
        name: "runwield-review-semantic-renderer",
        enforce: "pre",
        resolveId(source, importer, options) {
            if (!importer?.startsWith(reviewEditor)) return null;
            if (source === "@pierre/diffs" || source === "@pierre/diffs/react" || source === "@pierre/diffs/edit") {
                return this.resolve(source.replace("@pierre/diffs", "@pierre/diffs-semantic"), importer, options);
            }
        },
        transform(code, id) {
            const adapted = reviewEditorSource(plannotatorDir, id, code);
            if (id !== `${reviewEditor}semDiff/createSemDiffWorker.ts`) return adapted;
            code = adapted ?? code;
            // The upstream binary inlines this worker. Workspace serves it as a separate asset with its own CSP.
            const inlineImport = "./semDiffWorker.ts?worker&inline";
            if (!code.includes(inlineImport)) {
                throw new Error("Plannotator's semantic worker import changed. Review the Workspace worker build.");
            }
            return code.replace(inlineImport, "./semDiffWorker.ts?worker");
        },
    };
}
