import { CLI_BIN } from "@runwield/resources/cli-name";
import { parseArgs } from "../../args.ts";
import { openPlanSharing } from "@runwield/plan-server";
import { openLocalProject } from "./local-store.ts";

type PlansShareArgs =
    | { help: true; projectSecrets: boolean }
    | { help: false; target: string; planServer?: string; projectSecrets: boolean };

/** @param {string[]} argv */
export function parsePlansShareArgs(argv: string[]): PlansShareArgs {
    const parsed = parseArgs(argv, {
        boolean: ["help", "project-secrets"],
        string: ["plan-server"],
        alias: { h: "help" },
    });
    const positionals = parsed._.map(String);
    if (parsed.help) return { help: true, projectSecrets: Boolean(parsed["project-secrets"]) };
    if (positionals.length === 0) throw new Error("Missing Plan name or id for share.");
    if (positionals.length > 1) throw new Error(`Unexpected share argument: ${positionals[1]}`);
    return {
        planServer: typeof parsed["plan-server"] === "string" ? parsed["plan-server"] : undefined,
        projectSecrets: Boolean(parsed["project-secrets"]),
        help: false,
        target: positionals[0],
    };
}

function printShareHelp() {
    console.log(`Usage: ${CLI_BIN} plans share <plan-name-or-id> [--plan-server <url>] [--project-secrets]

Publishes an active saved Plan to a Plan Server with share retry support and prints secret reviewer/maintainer URLs once.`);
}

/**
 * @param {string[]} argv
 */
export async function runPlansShareCommand(argv: string[]): Promise<void> {
    const args = parsePlansShareArgs(argv);
    if (args.help) {
        printShareHelp();
        return;
    }
    const project = await openLocalProject();
    const shared = await openPlanSharing(project).share(args.target, args.planServer, async () => {
        const { getCustomSetting, PLAN_SERVER_URL_SETTING_KEY } = await import("@runwield/pi-ai/settings");
        const configured =
            getCustomSetting(PLAN_SERVER_URL_SETTING_KEY, "project", project.root) ??
            getCustomSetting(PLAN_SERVER_URL_SETTING_KEY, "global", project.root);
        return typeof configured === "string" && configured.trim() ? configured : undefined;
    });
    if (shared.existing) {
        console.log(`[RunWield] Plan ${shared.planName} is already shared as ${shared.spaceId}.`);
        return;
    }
    console.log(
        `[RunWield] Shared Plan ${shared.planName} as remote Shared Space ${shared.spaceId} (revision ${shared.revision}).`,
    );
    console.log("\nReviewer URL (secret; share only with reviewers):");
    console.log(shared.reviewerUrl);
    console.log("\nMaintainer URL (powerful secret):");
    console.log(shared.maintainerUrl);
    if (shared.expiresAt) {
        console.log(
            `\nInactivity retention: this Shared Space expires at ${shared.expiresAt}. New revisions, comments, resolve/reopen, or close actions refresh the expiry; viewing alone does not.`,
        );
    }
    console.log(
        "\nWarning: anyone with the maintainer URL can pull, push, close, or unshare this Shared Space. Store these URLs securely; RunWield will not print them again.",
    );
}
