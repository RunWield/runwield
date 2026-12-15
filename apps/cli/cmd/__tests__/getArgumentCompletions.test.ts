import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";

import { assertEquals } from "../../../../test-support/assertions.ts";
import { getCwd } from "@runwield/resources/home";
import process from "node:process";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAgentCompletions } from "../agents/getArgumentCompletions.ts";
import { getModelCompletions } from "../models/getArgumentCompletions.ts";
import { getLoadPlanCompletions } from "../load-plan/getArgumentCompletions.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";

test("getAgentCompletions includes router", async () => {
    const items = await getAgentCompletions("ro");
    assertEquals(
        items.some((i) => i.value === "router"),
        true,
    );
    assertEquals(await getAgentCompletions("not-an-agent"), []);
});

test("model completions filter hydrated fixture models by provider or model prefix", async () => {
    await withRuntimeCommandFixture("model-completions-", async () => {
        assertEquals(
            (await getModelCompletions("runtime-command-fixture")).map((item) => item.value),
            ["runtime-command-fixture/fixture-model"],
        );
        assertEquals(
            (await getModelCompletions("FIXTURE-M")).map((item) => item.value),
            ["runtime-command-fixture/fixture-model"],
        );
        assertEquals(await getModelCompletions("not-a-configured-provider"), []);
    });
});

test("getLoadPlanCompletions handles missing plans dir", async () => {
    await withProcessGlobalTestLock(async () => {
        const originalCwd = getCwd();
        const tempDir = await fsMkdtemp(join(tmpdir(), "runwield-missing-plan-completions-"));
        try {
            process.chdir(tempDir);
            const items = await getLoadPlanCompletions("anything");
            assertEquals(items, []);
        } finally {
            process.chdir(originalCwd);
            await fsRm(tempDir, { recursive: true });
        }
    });
});

test("Plan completions sort by name, omit archived Plans and disambiguate child names by ID", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "plan-completions-"));
    try {
        const { plans } = openPlanStore(await projects.open(root));
        const second = await plans.write({ name: "second", body: "second", type: "epic" });
        const first = await plans.write({ name: "first", body: "first", type: "sequence" });
        for (const parent of [first, second])
            await plans.write({ name: "shared", body: parent.name, parentId: parent.id });
        const hidden = await plans.write({ name: "hidden", body: "archive" });
        await plans.archive(hidden.id, "draft");
        const items = await getLoadPlanCompletions("", root);
        assertEquals(
            items.map((item) => item.label),
            ["first", "second", "shared", "shared"],
        );
        const children = await getLoadPlanCompletions("sha", root);
        assertEquals(children.map((item) => item.description).sort(), ["first", "second"]);
        for (const item of children) assertEquals((await plans.get(item.value)).body, item.description);
        assertEquals(await getLoadPlanCompletions("second", root), []);
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});
