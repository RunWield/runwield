import { RUNWIELD_ROOT } from "@runwield/resources/runtime-root";
import { formatPlannedWorkLabel } from "@runwield/plans/work-record-result-format";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { toolRegistry } from "@runwield/tools";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    copyFile as fsCopyFile,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readdir as fsReaddir,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
} from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { PROMPT_TEMPLATES_DIR, SKILLS_DIR, SNIP_FILTERS_DIR } from "@runwield/bundled-assets/catalog";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";

const THEME_DIR = join(RUNWIELD_ROOT, "packages", "terminal-theme");

test("bundled resource constants point to file-readable assets", async () => {
    assertStringIncludes(await fsReadFile(join(THEME_DIR, "catppuccin-mocha.json"), "utf8"), "catppuccin-mocha");

    for (const dir of [PROMPT_TEMPLATES_DIR, SKILLS_DIR, SNIP_FILTERS_DIR]) {
        const entries = [];
        for await (const entry of await fsReaddir(dir, { withFileTypes: true })) entries.push(entry.name);
        assert(entries.length > 0);
    }
});

test("the installed asset catalog uses its own directory outside the repository", async () => {
    const root = await fsRealpath(await fsMkdtemp(join(tmpdir(), "wld-bundled-catalog-")));
    try {
        const catalog = join(root, "catalog.ts");
        await fsCopyFile(join(RUNWIELD_ROOT, "packages", "bundled-assets", "catalog.ts"), catalog);
        const installed: typeof import("@runwield/bundled-assets/catalog") = await import(pathToFileURL(catalog).href);
        assertEquals(installed.PROMPT_TEMPLATES_DIR, join(root, "prompt-templates"));
        assertEquals(installed.SKILLS_DIR, join(root, "skills"));
        assertEquals(installed.SNIP_FILTERS_DIR, join(root, "snip-filters"));
    } finally {
        await fsRm(root, { recursive: true });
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
