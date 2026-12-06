/** Pull a shared Plan and launch its planning Agent. */
import { CLI_BIN, getCwd } from "../../../../src/constants.ts";
import { parseArgs } from "../../../../src/shared/cli-args.ts";
import { pullPlanForRevision } from "../../../../src/plan-store/index.ts";
import { redactCollaborationUrl } from "@runwield/plans/plan-server";
import type { OwnedPlanPullResult } from "../../../../src/plan-store/index.ts";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import {
    buildPullRevisionRequest,
    selectPullPlanningAgent,
    summarizePullPlanningOutcome,
} from "../../../../src/shared/workflow/collaboration-pull.ts";

export { pullPlanForRevision } from "../../../../src/plan-store/index.ts";
export type { OwnedPlanPullResult as PulledPlanRevision } from "../../../../src/plan-store/index.ts";

interface PlansPullArgs {
    target?: string;
    projectSecrets: boolean;
    to?: string;
    help: boolean;
}

export interface RunPlansPullOptions {
    sessionRuntime?: SessionRuntime;
    sessionId?: string;
}

/** @param {string[]} argv */
export function parsePlansPullArgs(argv: string[]): PlansPullArgs {
    const parsed = parseArgs(argv, {
        boolean: ["help", "project-secrets"],
        string: ["to"],
        alias: { h: "help" },
    });
    if (Object.hasOwn(parsed, "plan-server")) {
        throw new Error(
            "--plan-server is unavailable for `wld plans pull`. Pull uses the saved Plan Server or the server in the maintainer URL.",
        );
    }
    const positionals = parsed._.map(String);
    if (parsed.help) return { help: true, projectSecrets: Boolean(parsed["project-secrets"]) };
    if (positionals.length === 0) throw new Error("Missing maintainer URL or Plan name/id for pull.");
    if (positionals.length > 1) throw new Error(`Unexpected pull argument: ${positionals[1]}`);
    return {
        target: positionals[0],
        projectSecrets: Boolean(parsed["project-secrets"]),
        to: typeof parsed.to === "string" ? parsed.to : undefined,
        help: false,
    };
}

function printPullHelp() {
    console.log(
        `Usage: ${CLI_BIN} plans pull <maintainer-url-or-plan-name-or-id> [--project-secrets] [--to <plan-name>]

Pulls a revision and encrypted review comments from the saved Plan Server or the server in a maintainer URL. Updates or creates a locked local Plan, then launches Planner or Architect with redacted review context.`,
    );
}

async function launchPlanningAgent(pulled: OwnedPlanPullResult, options: RunPlansPullOptions) {
    const agentName = selectPullPlanningAgent(pulled.attrs);
    const initialRequest = buildPullRevisionRequest({
        planName: pulled.planName,
        planPath: pulled.planPath,
        title: pulled.title,
        attrs: pulled.attrs,
        remote: {
            serverUrl: redactCollaborationUrl(pulled.serverUrl),
            spaceId: pulled.spaceId,
            status: pulled.remoteStatus,
            revision: pulled.revision,
        },
        action: pulled.action,
        comments: pulled.comments,
        unreadableCommentCount: pulled.unreadableCommentCount,
    });
    let sessionRuntime = options.sessionRuntime;
    let sessionId = options.sessionId;
    if (!sessionRuntime || !sessionId) {
        const { startInteractiveSession } = await import("../../../tui/chat-session.ts");
        await startInteractiveSession(null, {
            browser: (await import("../../../../src/shared/browser-port.ts")).SYSTEM_BROWSER_PORT,
            onSessionReady: (nextSessionId: string, nextRuntime: SessionRuntime) => {
                sessionId = nextSessionId;
                sessionRuntime = nextRuntime;
            },
        });
    }
    if (!sessionRuntime || !sessionId) {
        throw new Error("plans pull requires an interactive session runtime to launch Planner/Architect.");
    }
    if (typeof sessionRuntime.switchAgent === "function") {
        await sessionRuntime.switchAgent(sessionId, { agentName });
    }
    return await sessionRuntime.runPlanningAgent(sessionId, {
        agentName,
        initialRequest,
        intent: "review",
        triageMeta: pulled.attrs,
        planName: pulled.planName,
    });
}

export async function runPlansPullCommand(argv: string[], options: RunPlansPullOptions = {}): Promise<void> {
    const parsed = parsePlansPullArgs(argv);
    if (parsed.help) {
        printPullHelp();
        return;
    }
    const cwd = getCwd();
    const pulled = await pullPlanForRevision({
        target: parsed.target as string,
        cwd,
        projectSecrets: parsed.projectSecrets,
        to: parsed.to,
    });
    const selectedAgent = selectPullPlanningAgent(pulled.attrs);
    const outcome = await launchPlanningAgent(pulled, options);
    console.log(
        `[RunWield] Pulled Shared Space ${pulled.spaceId} revision ${pulled.revision}; local Plan ${pulled.action}: ${pulled.planName}.`,
    );
    if (pulled.secretImported) {
        console.log("[RunWield] Imported maintainer secrets into the collaboration secret store.");
    }
    if (pulled.remoteStatus === "closed") {
        console.log("[RunWield] Remote Shared Space is closed; pull is readable but future push may be blocked.");
    }
    if (pulled.expiresAt) {
        console.log(
            `[RunWield] Inactivity retention is enabled; this Shared Space currently expires at ${pulled.expiresAt}.`,
        );
    }
    console.log(
        `[RunWield] Decrypted ${
            pulled.comments.length - pulled.unreadableCommentCount
        } comments (${pulled.unreadableCommentCount} unreadable).`,
    );
    console.log(`[RunWield] Selected planning Agent: ${selectedAgent}.`);
    console.log(`[RunWield] ${summarizePullPlanningOutcome(outcome, pulled.planName)}`);
}
