import { importTestBundle } from "../../../test-support/import-test-bundle.ts";
import { fileURLToPath as fromFileUrl } from "node:url";
import { build, stop } from "esbuild";

// Run the real island, including its document viewer, with the same React as the test root.
const bundle = await build({
    tsconfig: fromFileUrl(new URL("../tsconfig.json", import.meta.url)),
    stdin: {
        contents:
            'export { ArtifactReadSurface } from "@runwield/browser-review/react/ArtifactReadSurface"; export { PlanHomeSurface } from "./react/PlanHomeSurface.tsx"; export { WorkflowSidebar } from "./react/WorkflowSidebar.tsx"; export { buildWorkflowPresentation } from "@runwield/workflow-presentation";',
        resolveDir: fromFileUrl(new URL("..", import.meta.url)),
        sourcefile: "reader-test-entry.tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    banner: {
        js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(
            import.meta.url,
        )});`,
    },
    jsx: "automatic",
    loader: { ".css": "empty", ".png": "dataurl" },
    alias: {
        "@plannotator/ui": fromFileUrl(new URL("../../../third_party/plannotator/packages/ui", import.meta.url)),
        "@plannotator/core": fromFileUrl(new URL("../../../third_party/plannotator/packages/core", import.meta.url)),
    },
    plugins: [
        {
            name: "shared-react",
            setup(builder) {
                builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
                    path:
                        args.kind === "require-call"
                            ? fromFileUrl(import.meta.resolve(args.path))
                            : import.meta.resolve(args.path),
                    external: true,
                }));
            },
        },
    ],
});
stop();

export function loadReaderIslands() {
    return importTestBundle(bundle.outputFiles[0].text);
}
