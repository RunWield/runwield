import { toolRegistry } from "@runwield/tools";
import { type AgentToolResult, defineTool } from "@earendil-works/pi-coding-agent";
import { saveProjectVerificationCommandIfMissing, setCustomSetting } from "@runwield/pi-ai/settings";

const verificationTool = toolRegistry.get("init_save_verification_command");
const { definition } = verificationTool;

interface InitVerificationCommandDetails {
    outcome: "saved" | "rejected";
    verificationCommand?: string;
    setupCommand?: string;
    affectedTestsCommand?: string;
    reason?: string;
}

type InitVerificationCommandResult = AgentToolResult<InitVerificationCommandDetails>;

interface SaveProjectCommandsOptions {
    planning?: true;
    onSaved?: (details: InitVerificationCommandDetails) => void;
}

function reject(reason: string): InitVerificationCommandResult {
    return {
        content: [{ type: "text", text: `Project commands were not saved: ${reason}` }],
        details: { outcome: "rejected", reason },
    };
}

export function createSaveProjectCommandsTool(projectRoot: string, options: SaveProjectCommandsOptions = {}) {
    return defineTool<typeof definition.parameters, InitVerificationCommandDetails>({
        ...definition,

        async execute(_toolCallId, params): Promise<InitVerificationCommandResult> {
            const prepared = verificationTool.prepare(params);
            if (!prepared.ok) return reject(prepared.reason);

            const { verificationCommand: command, setupCommand, affectedTestsCommand } = prepared;
            if (options.planning) {
                if (setupCommand !== undefined || affectedTestsCommand !== undefined || command === undefined)
                    return reject(
                        "Planning can only save a missing verification command. Use Init to configure worktree setup or affected tests.",
                    );
                if (!(await saveProjectVerificationCommandIfMissing(projectRoot, command)))
                    return reject("The Project already has a verification command. Use Init to change it.");
            } else if (command !== undefined) {
                await setCustomSetting("verification_command", command, "project", projectRoot);
            }
            if (setupCommand !== undefined)
                await setCustomSetting("worktree_setup_command", setupCommand, "project", projectRoot);
            if (affectedTestsCommand !== undefined)
                await setCustomSetting("affected_tests_command", affectedTestsCommand, "project", projectRoot);
            const details: InitVerificationCommandDetails = {
                outcome: "saved",
                ...(command !== undefined && { verificationCommand: command }),
                ...(setupCommand !== undefined && { setupCommand }),
                ...(affectedTestsCommand !== undefined && { affectedTestsCommand }),
            };
            options.onSaved?.(details);
            return {
                content: [
                    {
                        type: "text",
                        text: [
                            ...(command !== undefined ? [`Saved project verification command: ${command}`] : []),
                            ...(affectedTestsCommand !== undefined
                                ? [`Saved Project affected tests command: ${affectedTestsCommand}`]
                                : []),
                            ...(setupCommand !== undefined
                                ? [`Saved project worktree setup command: ${setupCommand || "(no setup required)"}`]
                                : []),
                        ].join("\n"),
                    },
                ],
                details,
            };
        },
    });
}
