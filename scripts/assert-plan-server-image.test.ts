import { assertEquals } from "../src/testing/assertions.ts";
import { test } from "node:test";
import {
    assertPlanServerImageFileList,
    REQUIRED_IMAGE_DIRECTORIES,
    REQUIRED_IMAGE_FILES,
} from "./assert-plan-server-image.ts";

test("assertPlanServerImageFileList accepts minimal generated runtime image files and required directories", () => {
    const result = assertPlanServerImageFileList(
        [
            ...REQUIRED_IMAGE_FILES,
            "/app/dist/workspace-runtime/client/styles.css",
            "/app/packages/agents/definitions/engineer.md",
        ],
        [...REQUIRED_IMAGE_DIRECTORIES],
    );

    assertEquals(result, { missingRequired: [], missingRequiredDirectories: [], prohibited: [] });
});

test("assertPlanServerImageFileList rejects repository source state and secret artifacts", () => {
    const result = assertPlanServerImageFileList(
        [
            ...REQUIRED_IMAGE_FILES.filter((file) => file !== "/app/brand/logo.svg"),
            "/app/src/ui/workspace/server.ts",
            "/app/src/ui/workspace/workspace.test.js",
            "/app/docs/plans/example.md",
            "/app/.wld/collaboration-secrets.json",
            "/app/.git/config",
            "/app/sessions/session.jsonl",
            "/app/data/runwield.sqlite",
            "/app/deno.json",
        ],
        [],
    );

    assertEquals(result.missingRequired, ["/app/brand/logo.svg"]);
    assertEquals(result.missingRequiredDirectories, ["/data"]);
    assertEquals(result.prohibited, [
        "/app/.git/config",
        "/app/.wld/collaboration-secrets.json",
        "/app/data/runwield.sqlite",
        "/app/deno.json",
        "/app/docs/plans/example.md",
        "/app/sessions/session.jsonl",
        "/app/src/ui/workspace/server.ts",
        "/app/src/ui/workspace/workspace.test.js",
    ]);
});

test("image admission permits passive assets but rejects executable or unlisted source", () => {
    const result = assertPlanServerImageFileList(
        [
            ...REQUIRED_IMAGE_FILES,
            "/app/apps/plan-server/remote-server.ts",
            "/app/apps/plan-server/pages/shared-space.astro",
            "/app/packages/agents/definitions/router.md",
            "/app/packages/agents/definitions/subagent-definitions/reviewer-prompt.md",
            "/app/src/ui/design-system/tokens.css",
            "/app/src/ui/theme/catppuccin-mocha.json",
            "/app/packages/plans/collaboration/secrets.ts",
            "/app/test-support/integration/plans/testing/review-contention.ts",
            "/app/src/ui/theme/unlisted-theme.json",
        ],
        [...REQUIRED_IMAGE_DIRECTORIES],
    );
    assertEquals(result, {
        missingRequired: [],
        missingRequiredDirectories: [],
        prohibited: [
            "/app/apps/plan-server/pages/shared-space.astro",
            "/app/apps/plan-server/remote-server.ts",
            "/app/packages/agents/definitions/subagent-definitions/reviewer-prompt.md",
            "/app/packages/plans/collaboration/secrets.ts",
            "/app/src/ui/theme/unlisted-theme.json",
            "/app/test-support/integration/plans/testing/review-contention.ts",
        ],
    });
});
