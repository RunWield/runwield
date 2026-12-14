import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertEquals } from "../../test-support/assertions.ts";
import { getHomeDir } from "@runwield/resources/home";
import { configureRemotePersonalResources } from "@runwield/resources/personal";
import { getSettingsManager } from "@runwield/pi-ai/settings";

// Remote personal roots are process-lifetime state, so this case has its own file.
// Over SSHFS each mounted read costs several blocking round trips. A TUI render
// reads several settings synchronously and must not pay for each one.
test("one synchronous pass sees one mounted settings snapshot and the next pass sees laptop changes", async () => {
    const mounted = join(getHomeDir(), ".wld");
    const projectRoot = join(getHomeDir(), "project");
    mkdirSync(mounted, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    const settingsPath = join(mounted, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ defaultModel: "first-model", defaultProvider: "first" }));
    configureRemotePersonalResources({ globalRoot: mounted });
    const settings = getSettingsManager(projectRoot);
    assertEquals(settings.getDefaultModel(), "first-model");

    await Promise.resolve();
    const before = settings.getDefaultModel();
    writeFileSync(settingsPath, JSON.stringify({ defaultModel: "second-model", defaultProvider: "second" }));
    assertEquals(
        [before, settings.getDefaultModel(), settings.getDefaultProvider()],
        ["first-model", "first-model", "first"],
    );

    await Promise.resolve();
    assertEquals([settings.getDefaultModel(), settings.getDefaultProvider()], ["second-model", "second"]);
});
