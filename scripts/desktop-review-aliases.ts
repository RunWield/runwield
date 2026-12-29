import { join } from "node:path";
import { desktopRoot } from "./desktop-paths.ts";

// The desktop renderer and its dependency check resolve the same pinned review UI.
export const desktopReviewAliases = Object.fromEntries([
    ...["@plannotator/ui/components/OpenInAppButton", "./OpenInAppButton"].map((entry) => [
        entry, join(desktopRoot, "apps/desktop/renderer/unavailable-review-editor.ts"),
    ]),
    ...["ui", "guide-viewer", "core", "shared", "ai"].map((name) => [
        `@plannotator/${name}`,
        join(desktopRoot, "third_party/plannotator/packages", name),
    ]),
    ["@pierre/diffs/worker/worker.js", join(desktopRoot, "apps/workspace/react/pierre-diffs-worker-shim.ts")],
    ["@pierre/diffs/worker/worker.js?worker&inline", join(desktopRoot, "apps/workspace/react/pierre-diffs-worker-shim.ts")],
    ...["", "/react", "/edit", "/worker"].map((entry) => [`@pierre/diffs${entry}`, `@pierre/diffs-semantic${entry}`]),
]);
