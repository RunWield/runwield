import { formatPlannedWorkLabel } from "@runwield/plans/work-record-result-format";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { toolRegistry } from "@runwield/tools";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readdir as fsReaddir,
    readFile as fsReadFile,
    rm as fsRm,
} from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "./testing/assertions.ts";
import { CATPPUCCIN_MOCHA_THEME_PATH, PROMPT_TEMPLATES_DIR, SKILLS_DIR, SNIP_FILTERS_DIR } from "./constants.ts";
import { withProcessGlobalTestLock } from "./testing/process-global-lock.ts";

test("bundled resource constants point to file-readable assets", async () => {
    assertStringIncludes(await fsReadFile(CATPPUCCIN_MOCHA_THEME_PATH, "utf8"), "catppuccin-mocha");

    for (const dir of [PROMPT_TEMPLATES_DIR, SKILLS_DIR, SNIP_FILTERS_DIR]) {
        const entries = [];
        for await (const entry of await fsReaddir(dir, { withFileTypes: true })) entries.push(entry.name);
        assert(entries.length > 0);
    }
});

test("documentation Work Kind normalizes and labels planned documentation", () => {
    assertEquals(toolRegistry.get("triage_report").normalizeWorkKind("DOCUMENTATION"), "DOCUMENTATION");
    assertEquals(toolRegistry.get("triage_report").normalizeWorkKind("DOCS"), undefined);
    assertEquals(toolRegistry.get("triage_report").normalizeWorkKind(null), undefined);
    assertEquals(formatPlannedWorkLabel("DOCUMENTATION"), "Planned documentation");
});

test("home-derived paths follow a swapped HOME rather than a stale snapshot", async () => {
    await withProcessGlobalTestLock(async () => {
        const originalHome = process.env["HOME"];
        const fixture = await fsMkdtemp(join(tmpdir(), "runwield-home-derived-"));
        const tempHome = join(fixture, "home");
        const projectRoot = join(fixture, "project");
        try {
            await Promise.all([fsMkdir(tempHome), fsMkdir(projectRoot)]);
            process.env["HOME"] = tempHome;
            // Workflow metrics leaked into the real ~/.wld, so assert it concretely.
            const metricsPath = workflowMetrics.projects.journalPath(projectRoot);
            assertEquals(metricsPath.startsWith(tempHome), true, `Expected ${metricsPath} under ${tempHome}.`);
            if (originalHome) assertEquals(metricsPath.startsWith(join(originalHome, ".wld")), false);
        } finally {
            if (originalHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = originalHome;
            await fsRm(fixture, { recursive: true });
        }
    });
});
