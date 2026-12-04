/** Let a real first-use writer complete while a separate reader is starting its legacy copy. */
import { mock } from "bun:test";
import fs from "node:fs";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const [operation, projectRoot, settingsPath, legacyPath] = process.argv.slice(2);
if (operation === "write") {
    const { modelPreferences } = await import("@runwield/pi-ai/model-presets");
    await modelPreferences.setDefaultModel(projectRoot, "committed-model", "committed-provider");
} else {
    let competed = false;
    const copy = fs.copyFileSync;
    mock.module("node:fs", () => ({
        ...fs,
        default: fs,
        copyFileSync(...args: Parameters<typeof fs.copyFileSync>) {
            const source = args[0];
            if (typeof source === "string" && resolve(source) === resolve(legacyPath) && !competed) {
                if (fs.existsSync(settingsPath)) throw new Error("Reader had already published a settings file");
                const writer = spawnSync(
                    process.execPath,
                    ["run", process.argv[1], "write", projectRoot, settingsPath, legacyPath],
                    { cwd: projectRoot, encoding: "utf8", timeout: 5_000 },
                );
                if (writer.status !== 0) throw new Error(writer.stderr || writer.error?.message || "Writer failed");
                competed = true;
                if (!fs.existsSync(settingsPath)) throw new Error("Competing writer did not commit");
            }
            copy(...args);
        },
    }));
    const { getCustomSetting } = await import("@runwield/pi-ai/settings");
    const model = getCustomSetting("defaultModel", "global", projectRoot, { strict: true });
    if (!competed) throw new Error("Reader did not start the competing writer");
    process.stdout.write(JSON.stringify(model));
}
