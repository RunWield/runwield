import { assertEquals } from "../test-support/assertions.ts";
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
            "/app/apps/workspace/server.ts",
            "/app/apps/workspace/workspace.test.js",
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
        "/app/apps/workspace/server.ts",
        "/app/apps/workspace/workspace.test.js",
        "/app/data/runwield.sqlite",
        "/app/deno.json",
        "/app/docs/plans/example.md",
        "/app/sessions/session.jsonl",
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
            "/app/packages/design-system/tokens.css",
            "/app/packages/terminal-theme/catppuccin-mocha.json",
            "/app/packages/plans/collaboration/secrets.ts",
            "/app/test-support/integration/plans/testing/review-contention.ts",
            "/app/packages/terminal-theme/unlisted-theme.json",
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
            "/app/packages/terminal-theme/unlisted-theme.json",
            "/app/test-support/integration/plans/testing/review-contention.ts",
        ],
    });
});
