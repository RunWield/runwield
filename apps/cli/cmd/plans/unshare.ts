/** CLI presentation and confirmation for the Project owner's unshare operation. */
import { CLI_BIN } from "../../../../src/constants.ts";
import { parseArgs } from "../../../../src/shared/cli-args.ts";
import {
    unsharePlan as unshareOwnedPlan,
    type UnsharePlanOptions,
    type UnsharedPlan,
} from "../../../../src/plan-store/index.ts";

export type { UnsharePlanOptions, UnsharedPlan };

interface PlansUnshareArgs {
    target?: string;
    planServer?: string;
    projectSecrets: boolean;
    force: boolean;
    help: boolean;
}

export function parsePlansUnshareArgs(argv: string[]): PlansUnshareArgs {
    const parsed = parseArgs(argv, {
        boolean: ["help", "project-secrets", "force"],
        string: ["plan-server"],
        alias: { h: "help" },
    });
    if (parsed.help) {
        return { help: true, projectSecrets: Boolean(parsed["project-secrets"]), force: Boolean(parsed.force) };
    }
    const positionals = parsed._.map(String);
    if (positionals.length === 0) throw new Error("Missing Plan name or id for unshare.");
    if (positionals.length > 1) throw new Error(`Unexpected unshare argument: ${positionals[1]}`);
    return {
        target: positionals[0],
        planServer: typeof parsed["plan-server"] === "string" ? parsed["plan-server"] : undefined,
        projectSecrets: Boolean(parsed["project-secrets"]),
        force: Boolean(parsed.force),
        help: false,
    };
}

function confirm(message: string): boolean {
    const answer = globalThis.prompt(`${message}\nType yes to continue: `) || "";
    return /^(?:y|yes)$/i.test(answer.trim());
}

export async function unsharePlan(options: UnsharePlanOptions): Promise<UnsharedPlan> {
    return await unshareOwnedPlan(options, options.force || options.confirmation ? undefined : confirm);
}

export async function runPlansUnshareCommand(argv: string[]): Promise<void> {
    const parsed = parsePlansUnshareArgs(argv);
    if (parsed.help) {
        console.log(`Usage: ${CLI_BIN} plans unshare <plan-name-or-id> [--project-secrets] [--force]

Deletes the remote Shared Space using maintainer secrets, then clears local collaboration secrets and lock metadata. This is destructive for all reviewer and maintainer links.`);
        return;
    }
    const result = await unsharePlan({
        target: parsed.target!,
        planServer: parsed.planServer,
        projectSecrets: parsed.projectSecrets,
        force: parsed.force,
    });
    const remoteState = result.alreadyDeleted ? "was already deleted" : "deleted";
    console.log(`[RunWield] Unshared ${result.planName}: remote Shared Space ${result.spaceId} ${remoteState}.`);
    console.log(`[RunWield] Removed ${result.deletedSecretCount} local collaboration secret record(s).`);
    console.log("[RunWield] Cleared local collaboration lock metadata; the Plan body was preserved.");
}
