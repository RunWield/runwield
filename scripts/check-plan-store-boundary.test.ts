import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { inspectPlanStoreImports } from "./check-plan-store-boundary.ts";

test("apps and tests use public entry points for storage and identity", () => {
    for (const file of ["apps/cli/use.ts", "apps/cli/use.test.ts"]) {
        const violations = inspectPlanStoreImports(
            file,
            [
                'import { openPlanStore } from "@runwield/plan-store";',
                'import { projects } from "@runwield/projects";',
                'export { read } from "../../packages/plan-store/filesystem.ts";',
                'const repo = require("@runwield/projects/git");',
                'const mod = await import("@runwield/plans/store");',
                'type Locator = import("@runwield/project-runtime").Locator;',
                'const explanation = "use @runwield/plan-store";',
            ].join("\n"),
        );
        deepStrictEqual(
            violations.map((v) => v.line),
            [3, 4, 5, 6],
        );
    }
});
test("browser code can import Plan statuses, but no other lifecycle subpath", () => {
    const violations = inspectPlanStoreImports(
        "apps/workspace/use.tsx",
        [
            'import { PlanStatuses } from "@runwield/plan-lifecycle/status";',
            'import { PlanStatuses } from "../../packages/plan-lifecycle/status.ts";',
            'import { approvalHash } from "@runwield/plan-lifecycle/approval-hash";',
        ].join("\n"),
    );
    deepStrictEqual(
        violations.map((v) => v.line),
        [2, 3],
    );
});
test("lifecycle and identity are independent and Plan Server can only be a caller", () => {
    for (const [owner, dependency] of [
        ["plan-store", "plan-server"],
        ["projects", "plan-store"],
        ["plan-lifecycle", "projects"],
        ["plan-lifecycle", "workflow"],
    ]) {
        const file = "packages/" + owner + "/index.ts";
        const violations = inspectPlanStoreImports(file, `import "./own.ts";\nimport "@runwield/${dependency}";`);
        deepStrictEqual(
            violations.map((v) => v.line),
            [2],
        );
    }
    deepStrictEqual(
        inspectPlanStoreImports(
            "packages/plan-store/index.ts",
            'import "@runwield/plan-lifecycle"; import "@runwield/projects";',
        ),
        [],
    );
    deepStrictEqual(inspectPlanStoreImports("packages/plan-server/sharing.ts", 'import "@runwield/plan-store";'), []);
});
