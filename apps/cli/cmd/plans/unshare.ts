import { CLI_BIN } from "@runwield/resources/cli-name";
import { openPlanSharing } from "@runwield/plan-server";
import { parseArgs } from "../../args.ts";
import { openLocalProject } from "./local-store.ts";

type PlansUnshareArgs = { help: true } | ({ help: false } & UnsharePlanOptions);

interface UnsharePlanOptions {
    target: string;
    planServer?: string;
    projectSecrets?: boolean;
    force?: boolean;
    confirm?: (message: string) => boolean | Promise<boolean>;
}

export function parsePlansUnshareArgs(argv: string[]): PlansUnshareArgs {
    const parsed = parseArgs(argv, {
        boolean: ["help", "project-secrets", "force"],
        string: ["plan-server"],
        alias: { h: "help" },
    });
    if (parsed.help) return { help: true };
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

export async function unsharePlan(options: UnsharePlanOptions) {
    const sharing = openPlanSharing(await openLocalProject());
    return sharing.unshare(options.target, {
        serverUrl: options.planServer,
        confirm: options.force
            ? undefined
            : ({ serverUrl, spaceId, revision, status, planName }) => {
                  const space = `Shared Space ${spaceId} on ${serverUrl}`;
                  const message =
                      status === "gone"
                          ? `Clear saved sharing credentials for ${planName}? ${space} is gone. The last saved revision was ${revision}.`
                          : `Delete ${space} for ${planName}? Revision ${revision} is ${status}. Review links will stop working.`;
                  return (options.confirm ?? confirm)(message);
              },
    });
}

export async function runPlansUnshareCommand(argv: string[]): Promise<void> {
    const parsed = parsePlansUnshareArgs(argv);
    if (parsed.help) {
        console.log(`Usage: ${CLI_BIN} plans unshare <plan-name-or-id> [--force]

Deletes the remote Shared Space, invalidates all review links, and clears the local sharing credentials.`);
        return;
    }
    const result = await unsharePlan(parsed);
    const remoteState = result.alreadyDeleted ? "was already deleted" : "deleted";
    console.log(`[RunWield] Unshared ${result.planName}. Shared Space ${result.spaceId} ${remoteState}.`);
}
