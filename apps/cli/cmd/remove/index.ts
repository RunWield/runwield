import process from "node:process";
/**
 * @module cmd/remove
 * RunWield remove command wrapping Pi's PackageManager.
 */

import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { getCwd } from "../../../../src/constants.ts";
import { removeMetricsExporterApprovals } from "../../../../src/shared/extensions/metrics-exporter.ts";
import { resolveConfiguredUserPackageSource } from "@runwield/pi-ai/package-resources";
import { getSettingsDir, getSettingsManager } from "@runwield/pi-ai/settings";
import { discoverAndRegisterThemes, getAvailableThemes, setTheme } from "../../../../src/ui/theme/theme.ts";

const DEFAULT_THEME = "catppuccin-mocha";

export async function runRemoveCommand(argv: string[]): Promise<void> {
    if (argv.length === 0) {
        console.error("Usage: wld remove <source>");
        process.exitCode = 1;
        return;
    }

    const source = argv[0];
    try {
        const settings = getSettingsManager();
        const packageManager = new DefaultPackageManager({
            cwd: getCwd(),
            agentDir: getSettingsDir("global"),
            settingsManager: settings,
        });

        const configuredSource = resolveConfiguredUserPackageSource(source, { settingsManager: settings });
        const success = await packageManager.removeAndPersist(source);
        if (!success) {
            console.log(`Package "${source}" is not currently installed — nothing to remove.`);
            return;
        }

        await settings.flush();
        const errors = settings.drainErrors();
        if (errors.length) throw new Error(errors.map((entry) => entry.error.message).join("; "));
        await removeMetricsExporterApprovals(configuredSource);
        await discoverAndRegisterThemes();

        const activeTheme = settings.getTheme();
        if (activeTheme && activeTheme !== DEFAULT_THEME && !getAvailableThemes().includes(activeTheme)) {
            settings.setTheme(DEFAULT_THEME);
            setTheme(DEFAULT_THEME);
            console.log(
                `Active theme "${activeTheme}" was provided by the removed package — reset to ${DEFAULT_THEME}.`,
            );
        }

        console.log(`Successfully removed ${source}`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Removal failed: ${message}`);
        process.exitCode = 1;
    }
}
