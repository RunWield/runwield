import process from "node:process";
import { parseArgs } from "../../shared/cli-args.ts";
import { COMMAND_NAMES } from "../registry.ts";
import { printCommandHelp } from "../help/index.ts";
import type { UiAPI } from "../../../apps/tui/api.ts";
import type { InteractiveSessionPort } from "../../../apps/tui/interactive-session-port.ts";

interface OnboardCommandOptions {
    uiAPI?: UiAPI;
    beginOnboarding?: () => Promise<void>;
    sessionPort: InteractiveSessionPort;
}

export async function runOnboardCommand(argv: string[], options: OnboardCommandOptions): Promise<void> {
    const parsed = parseArgs(argv, {
        boolean: ["help"],
        alias: { h: "help" },
        stopEarly: true,
    });
    if (parsed.help) {
        printCommandHelp(COMMAND_NAMES.ONBOARD);
        return;
    }

    if (options.uiAPI) {
        if (!options.beginOnboarding) throw new Error("/onboard requires the interactive onboarding surface.");
        await options.beginOnboarding();
        return;
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error("[RunWield] wld onboard requires an interactive terminal.");
        return;
    }

    await options.sessionPort.startInteractiveSession(null, { startupIntent: "onboard" });
}
