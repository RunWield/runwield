/** Publish the current local shared Plan body as a new encrypted revision. */
import { CLI_BIN } from "../../../../src/constants.ts";
import { pushPlanRevision } from "../../../../src/plan-store/index.ts";
import { parseArgs } from "../../../../src/shared/cli-args.ts";

export { pushPlanRevision };

type PlansPushArgs = { help: true } | { help: false; target: string; planServer?: string; projectSecrets: boolean };

export function parsePlansPushArgs(argv: string[]): PlansPushArgs {
    const parsed = parseArgs(argv, {
        boolean: ["help", "project-secrets"],
        string: ["plan-server"],
        alias: { h: "help" },
    });
    const positionals = parsed._.map(String);
    if (parsed.help) return { help: true };
    if (positionals.length === 0) throw new Error("Missing Plan name or id for push.");
    if (positionals.length > 1) throw new Error(`Unexpected push argument: ${positionals[1]}`);
    return {
        target: positionals[0],
        planServer: typeof parsed["plan-server"] === "string" ? parsed["plan-server"] : undefined,
        projectSecrets: Boolean(parsed["project-secrets"]),
        help: false,
    };
}

export async function runPlansPushCommand(argv: string[]): Promise<void> {
    const options = parsePlansPushArgs(argv);
    if (options.help) {
        console.log(`Usage: ${CLI_BIN} plans push <plan-name-or-id> [--plan-server <url>] [--project-secrets]

Publishes the current local shared Plan body as a new encrypted remote Revision using maintainer secrets.`);
        return;
    }
    const { help: _help, ...intent } = options;
    const pushed = await pushPlanRevision(intent);
    console.log(
        `[RunWield] Pushed Shared Space ${pushed.spaceId} revision ${pushed.revision} from local Plan: ${pushed.planName}.`,
    );
    if (pushed.reviewerUrl) {
        console.log(`[RunWield] Reviewer link remains valid: ${pushed.reviewerUrl}`);
    } else {
        console.log(
            "[RunWield] Existing reviewer links remain valid; this checkout does not have reviewer secrets to reconstruct the URL.",
        );
    }
    console.log(
        "[RunWield] Share the reviewer link with reviewers; do not share maintainer URLs unless handing off maintainer access.",
    );
}
