import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { test } from "node:test";
import { getHomeDir } from "@runwield/resources/home";
import { getReviewerConfiguration } from "./reviewer-configuration.ts";

test("standalone Reviewer resolves a configured model from a cold native registry", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "headless-reviewer-configuration-"));
    const previousKey = env.OPENAI_API_KEY;
    try {
        env.OPENAI_API_KEY = "headless-reviewer-fixture-key";
        await mkdir(join(projectRoot, ".wld"));
        await writeFile(
            join(projectRoot, ".wld", "settings.json"),
            JSON.stringify({ agents: { reviewer: { model: "openai/gpt-4o", thinkingLevel: "high" } } }),
        );
        const sessionDirectory = join(getHomeDir(), ".wld", "sessions");
        await assert.rejects(stat(sessionDirectory), { code: "ENOENT" });
        const selection = await getReviewerConfiguration({ configurationRoot: projectRoot });
        assert.deepEqual(selection, {
            provider: "openai",
            model: "gpt-4o",
            thinkingLevel: "high",
            temperature: undefined,
        });
        await assert.rejects(stat(sessionDirectory), { code: "ENOENT" });
    } finally {
        if (previousKey === undefined) delete env.OPENAI_API_KEY;
        else env.OPENAI_API_KEY = previousKey;
        await rm(projectRoot, { recursive: true, force: true });
    }
});
