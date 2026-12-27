/**
 * @module cmd/init
 * Init command handler — bootstraps RunWield into a project.
 *
 * Implements both CLI (`wld init`) and TUI slash (`/init`) dispatch.
 * Uses init-state guard to warn on re-runs. Loads the hidden init subagent
 * definition, so it stays invisible to /agent listings and uses its own
 * model/tools.
 */

import { admitProjectWithIdentityChoice } from "../../../tui/project-identity-entry.ts";
import { parseArgs } from "../../args.ts";
import { dirname } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";
import { agentRegistry } from "@runwield/agents";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { COMMAND_NAMES } from "../registry.ts";
import { EMPTY_PROJECT_DIRECTORY_INIT_NOOP_BODY, isEmptyProjectDirectory } from "../../../tui/empty-project.ts";
import { bundledSkills } from "@runwield/session-runtime/native-commands";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { getModelRegistry } from "@runwield/pi-ai";
import { printCommandHelp } from "../help/index.ts";
import { recordInitDone, recordInitOffered } from "./init-state.ts";
import { isProjectInitComplete, requireProjectInitArtifact } from "./init-completion.ts";
import { createInitVerificationCommandOperation } from "./verification-command.ts";
import type { InteractiveSessionPort } from "../../../tui/interactive-session-port.ts";
import { confirmInitFiles, INIT_DECLINED_MESSAGE } from "./init-consent.ts";

interface InitCommandBaseOptions {
    uiAPI?: Pick<import("../../../tui/api.ts").UiAPI, "appendSystemMessage"> &
        Partial<Pick<import("../../../tui/api.ts").UiAPI, "promptSelect">>;
    sessionPort: InteractiveSessionPort;
    projectRoot?: string;
}

interface AttachedInitCommandOptions extends InitCommandBaseOptions {
    sessionRuntime: SessionRuntime;
    sessionId: string;
}

interface StandaloneInitCommandOptions extends InitCommandBaseOptions {
    sessionRuntime?: never;
    sessionId?: never;
}

type InitCommandOptions = AttachedInitCommandOptions | StandaloneInitCommandOptions;

export const __dirname = dirname(fromFileUrl(import.meta.url));

function shouldLaunchTuiForModelSetup(registry: ReturnType<typeof getModelRegistry>, projectRoot: string): boolean {
    const configuredProviderIds = registry.getRegisteredProviderIds();
    if (configuredProviderIds.length === 0) return true;

    const defaults = modelPreferences.defaults(projectRoot);
    const defaultModel = defaults.model?.trim();
    if (!defaultModel) return true;

    const defaultProvider = defaults.provider?.trim() || "";
    return !registry.find(defaultProvider, defaultModel);
}

/**
 * Run the init command.
 */
export async function runInitCommand(argv: string[], options: InitCommandOptions): Promise<void> {
    const parsed = parseArgs(argv, {
        boolean: ["help"],
        alias: { h: "help" },
        stopEarly: true,
    });

    if (parsed.help) {
        printCommandHelp(COMMAND_NAMES.INIT);
        return;
    }

    const session = options.sessionRuntime ? options.sessionRuntime.getSessionSnapshot(options.sessionId) : undefined;
    const target = options.projectRoot ?? session?.cwd ?? getCwd();
    const projectRoot = projects.primaryRoot(target);

    if (await isEmptyProjectDirectory(projectRoot)) {
        if (options.uiAPI) {
            options.uiAPI.appendSystemMessage(EMPTY_PROJECT_DIRECTORY_INIT_NOOP_BODY);
        } else {
            console.warn(EMPTY_PROJECT_DIRECTORY_INIT_NOOP_BODY);
        }
        return;
    }

    const warnInitComplete = () => {
        const msg =
            `[RunWield] Init has already been run for this project (${projectRoot}).\n` +
            `[RunWield] To re-run, delete or edit the entry in ~/.wld/init-state.json manually.`;
        if (options.uiAPI) {
            options.uiAPI.appendSystemMessage(msg);
        } else {
            console.warn(msg);
        }
    };
    const projectId =
        (options.projectRoot === undefined ? session?.managed?.projectId : undefined) ?? projects.identify(target).id;
    if (await isProjectInitComplete(projectId, projectRoot)) return warnInitComplete();

    // ── Extract bundled prompt assets before model resolution ──────
    // Fresh binary installs need real on-disk copies so external read tools can
    // access bundled skills and document-format references, even if init later
    // stops because no model is configured.
    await agentRegistry.getBundledDefinitionsPath();
    await bundledSkills.getPath();
    modelPreferences.initialize();

    if (!options.uiAPI && shouldLaunchTuiForModelSetup(getModelRegistry(), projectRoot)) {
        await options.sessionPort.startInteractiveSession(`/${COMMAND_NAMES.INIT}`, {
            initialAgentName: agentRegistry.ids.primary.ROUTER,
            startupIntent: "init",
        });
        return;
    }

    if (!(await confirmInitFiles(options))) {
        if (options.uiAPI) options.uiAPI.appendSystemMessage(INIT_DECLINED_MESSAGE);
        else console.warn(INIT_DECLINED_MESSAGE);
        return;
    }
    const project = await admitProjectWithIdentityChoice(projectRoot);
    if (!project) return;
    if (project.id !== projectId && (await isProjectInitComplete(project.id, projectRoot))) return warnInitComplete();

    // ── Load init subagent definition ──────
    // The registry maps this prompt to the canonical "init" runtime identifier
    // rather than the file's basename ("init-agent-prompt").
    const attached = options.sessionRuntime !== undefined;
    const sessionRuntime = attached ? options.sessionRuntime : createSessionRuntime();
    const createdSessionId = attached
        ? options.sessionId
        : (await sessionRuntime.createSession({ cwd: projectRoot })).sessionId;

    // Run the canonical hidden init agent, distinct from user-selectable Agents.
    try {
        await recordInitOffered(project.id);
        const verificationCommandOperation = createInitVerificationCommandOperation({ projectRoot });
        const result = await sessionRuntime.runIsolatedAgent(createdSessionId, {
            agentName: agentRegistry.ids.primary.INIT,
            cwd: projectRoot,
            userRequest: "Initialize this project for RunWield. Follow the instructions in your system prompt.",
            subAgentDefinition: { id: agentRegistry.ids.isolated.INIT },
            customTools: [verificationCommandOperation.tool],
        });
        if (!Array.isArray(result) && result?.ok === false) {
            throw new Error(`Init agent did not start: ${result.error || "Runtime refused the operation"}`);
        }
        const confirmedCommand = verificationCommandOperation.getConfirmedCommand();
        if (!confirmedCommand) {
            throw new Error(
                "Init agent finished without saving a confirmed verification command. " +
                    "Initialization was not marked complete; run /init to retry.",
            );
        }
        if (verificationCommandOperation.getConfirmedSetupCommand() === undefined) {
            throw new Error(
                "Init agent finished without saving a confirmed worktree setup command. " +
                    "Initialization was not marked complete; run /init to retry.",
            );
        }
        await requireProjectInitArtifact(projectRoot);

        await recordInitDone(project.id);

        if (options.uiAPI) {
            options.uiAPI.appendSystemMessage("✅ Init complete. docs/domain-language.md has been written.");
        } else {
            console.log(`\n[RunWield] ✅ Init complete for ${projectRoot}.`);
        }
    } catch (err) {
        // Don't record success if the agent failed or was aborted
        const msg = `[RunWield] Init failed: ${err instanceof Error ? err.message : String(err)}`;
        if (options.uiAPI) {
            options.uiAPI.appendSystemMessage(msg, true);
            return;
        }
        console.error(msg);
        throw err;
    } finally {
        if (!attached) sessionRuntime.closeSession(createdSessionId);
    }
}
