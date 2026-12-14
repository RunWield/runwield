import { rejects, strictEqual as assertEquals } from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { test } from "node:test";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import {
    __resetSettingsForTests,
    isMascotEnabled,
    refreshNativeSettings,
    setCustomSetting,
    setExactProjectCustomSetting,
    updateCustomSetting,
} from "@runwield/pi-ai/settings";

async function withSettingsProjects(run: (projectRoot: string, otherProject: string) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const root = await mkdtemp(join(tmpdir(), "native-settings-"));
        const projectRoot = join(root, "project");
        const otherProject = join(root, "other");
        const oldHome = env.HOME;
        try {
            env.HOME = join(root, "home");
            await mkdir(projectRoot);
            await mkdir(otherProject);
            await run(projectRoot, otherProject);
        } finally {
            __resetSettingsForTests();
            if (oldHome === undefined) delete env.HOME;
            else env.HOME = oldHome;
            await rm(root, { recursive: true, force: true });
        }
    });
}

async function editMascotSetting(projectRoot: string, enabled: boolean) {
    const path = join(projectRoot, ".wld", "settings.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
        path,
        `{ // Manual settings accept JSONC.
    "mascot": ${enabled},
}`,
    );
}

test("mascot defaults on and only literal false disables it", async () => {
    await withSettingsProjects(async (projectRoot) => {
        assertEquals(isMascotEnabled(projectRoot), true);
        for (const value of [false, true, "false", 0, null]) {
            await setCustomSetting("mascot", value, "global", projectRoot);
            assertEquals(isMascotEnabled(projectRoot), value !== false);
        }
    });
});

test("project overrides and native writes refresh cached mascot visibility", async () => {
    await withSettingsProjects(async (projectRoot, otherProject) => {
        await setCustomSetting("mascot", true, "global", projectRoot);
        assertEquals(isMascotEnabled(projectRoot), true);
        assertEquals(isMascotEnabled(otherProject), true);
        await setCustomSetting("mascot", false, "project", projectRoot);
        assertEquals(isMascotEnabled(projectRoot), false);
        assertEquals(isMascotEnabled(otherProject), true);
        setExactProjectCustomSetting("mascot", true, projectRoot);
        assertEquals(isMascotEnabled(projectRoot), true);
        await updateCustomSetting({ kind: "set", key: "mascot", value: false }, "global", otherProject);
        assertEquals(isMascotEnabled(projectRoot), true);
        assertEquals(isMascotEnabled(otherProject), false);
    });
});

test("manual edits remain cached in both Projects until refresh or test reset", async () => {
    await withSettingsProjects(async (projectRoot, otherProject) => {
        for (const root of [projectRoot, otherProject]) {
            assertEquals(isMascotEnabled(root), true);
            await editMascotSetting(root, false);
            assertEquals(isMascotEnabled(root), true);
        }
        refreshNativeSettings();
        assertEquals(isMascotEnabled(projectRoot), false);
        assertEquals(isMascotEnabled(otherProject), false);
        await editMascotSetting(otherProject, true);
        assertEquals(isMascotEnabled(otherProject), false);
        __resetSettingsForTests();
        assertEquals(isMascotEnabled(otherProject), true);
    });
});

test("a failed native write still invalidates visibility in every Project", async () => {
    await withSettingsProjects(async (projectRoot, otherProject) => {
        assertEquals(isMascotEnabled(projectRoot), true);
        await editMascotSetting(projectRoot, false);
        assertEquals(isMascotEnabled(projectRoot), true);
        // A plain file at .wld prevents the settings writer from reaching settings.json.
        await writeFile(join(otherProject, ".wld"), "");
        await rejects(() => setCustomSetting("theme", "light", "project", otherProject), Error);
        assertEquals(isMascotEnabled(projectRoot), false);
    });
});
