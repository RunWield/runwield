import { CLI_BIN } from "@runwield/resources/cli-name";
import { openPlanSharing } from "@runwield/plan-server";
import { formatPullComments } from "./collaboration-pull.ts";
import { openLocalProject, parseStoreArgs } from "./local-store.ts";

type PlansPullArgs = { help: true } | { help: false; target: string; to?: string };

export function parsePlansPullArgs(argv: string[]): PlansPullArgs {
    const parsed = parseStoreArgs(argv, { boolean: ["project-secrets"], string: ["to"] });
    if (parsed.help) return { help: true };
    const [target, extra] = parsed._.map(String);
    if (!target) throw new Error("Missing maintainer URL or Plan name/id for pull.");
    if (extra) throw new Error("Unexpected pull argument. Supply one Plan name, ID, or maintainer URL.");
    return { target, to: typeof parsed.to === "string" ? parsed.to : undefined, help: false };
}

export async function runPlansPullCommand(argv: string[]): Promise<void> {
    const args = parsePlansPullArgs(argv);
    if (args.help) {
        console.log(`Usage: ${CLI_BIN} plans pull <maintainer-url-or-plan-name-or-id> [--to <plan-name>]

Pulls the latest revision into the local Plan Store and displays decrypted review comments.
Use a maintainer URL to open a Shared Space in this Project for the first time.`);
        return;
    }
    const sharing = openPlanSharing(await openLocalProject());
    const pulled = await sharing.pull(args.target, { name: args.to });
    const { planName, revision, spaceId, action, remoteStatus, comments } = pulled;
    console.log(
        `[RunWield] Pulled Shared Space ${spaceId} revision ${revision}. Local Plan ${planName} was ${action}.`,
    );
    if (remoteStatus === "closed") console.log("[RunWield] The Shared Space is closed to new revisions.");
    if (pulled.expiresAt)
        console.log(`[RunWield] Inactivity retention expires this Shared Space at ${pulled.expiresAt}.`);
    console.log(formatPullComments(comments));
    if (action !== "unchanged" || comments.length > 0) {
        console.log(
            `[RunWield] Read the local Plan with ${CLI_BIN} plans read ${pulled.planId} before making further changes.`,
        );
    }
}
