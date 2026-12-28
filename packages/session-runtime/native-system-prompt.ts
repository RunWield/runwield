import {
    createBashToolDefinition,
    createEditToolDefinition,
    createFindToolDefinition,
    createGrepToolDefinition,
    createLsToolDefinition,
    createReadToolDefinition,
    createWriteToolDefinition,
    type SessionManager,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { agentRegistry, type AgentDefinition } from "@runwield/agents";
import { isGitCheckout, executionGit } from "@runwield/workflow/execution-git";
import { projectGit, projects } from "@runwield/projects";
import { isPlanningAgent } from "./planning-checkout.ts";
import { getHomeDir } from "@runwield/resources/home";
import { personalGlobalRoot, remotePersonalResourcesActive } from "@runwield/resources/personal";
import { captureForegroundProcess } from "@runwield/resources/process";
import { toolRegistry } from "@runwield/tools";
import type { HostedSession } from "./hosted-session.ts";
import { readGlobalInstructionFile, readProjectInstructionFile } from "./native-commands/instructions.ts";
import { listVisibleSkillCatalog } from "./native-commands/skill-catalog.ts";
import { requestRemoteMemory } from "./remote/memory.ts";
import {
    createSessionContextProjection,
    estimateContextTextTokens,
    type ContextProjectionItem,
    type SessionContextProjection,
} from "./session-context-report.ts";

const setSessionName = toolRegistry.get("set_session_name");

/** Apply the Agents registry's selection, then normalize and deduplicate names in selection order. */
export function resolveEffectiveSessionToolNames(
    agentTools: readonly string[],
    toolNames: readonly string[] | undefined,
    customToolNames: readonly string[],
): string[] {
    const resolvedTools = agentRegistry.selectTools(agentTools, toolNames, customToolNames);
    const normalizedTools = resolvedTools.map((toolName) =>
        toolName === "multi_replace_file_content" ? "multi_file_edit" : toolName,
    );
    return [...new Set(normalizedTools)];
}

function removePromptPlaceholders(text: string): string {
    return String(text || "").replace(/{{[A-Z0-9_]+}}/g, "");
}

function resolvePromptSessionName(options: NativeSystemPromptOptions): string {
    const names = [
        options.sessionName,
        options.hostedSession?.getRootSessionManager?.()?.getSessionName?.(),
        options.sessionManager?.getSessionName?.(),
    ];
    for (const value of names) {
        const name = setSessionName.sanitize(value || "");
        if (name) return name;
    }
    return "";
}

function buildSessionNameReminder(tools: readonly string[], options: NativeSystemPromptOptions): string {
    if (!tools.includes("set_session_name")) return "";
    if (resolvePromptSessionName(options)) return "";
    return "If this Session is unnamed, call `set_session_name` early with a short descriptive name.";
}

function createContextProjectionItem(
    label: string,
    text: string,
    extra: Partial<ContextProjectionItem> = {},
): ContextProjectionItem | null {
    const tokens = estimateContextTextTokens(text);
    if (tokens <= 0) return null;
    return { label, tokens, ...extra };
}

/** Provider tool metadata used for prompt text and local attribution. */
export type PromptToolDefinition = Pick<
    ToolDefinition,
    "name" | "label" | "description" | "promptSnippet" | "parameters"
> & {
    promptGuidelines?: readonly string[];
};

function mapToolDefinitionsByName(toolDefinitions: PromptToolDefinition[]): Map<string, PromptToolDefinition> {
    const map = new Map<string, PromptToolDefinition>();
    for (const tool of toolDefinitions) {
        if (tool?.name) map.set(tool.name, tool);
    }
    return map;
}

/**
 * Estimate the resident provider tool context for one effective ToolDefinition.
 * Keep this text local to attribution only: reports expose token counts and tool names,
 * not schemas or prompt snippets.
 */
function serializeToolContextForProjection(
    name: string,
    tool: PromptToolDefinition | undefined,
    fallbackDescription: string,
): string {
    const parts = [`Tool: ${name}`];
    const label = typeof tool?.label === "string" && tool.label ? tool.label : "";
    if (label && label !== name) parts.push(`Label: ${label}`);
    const description =
        typeof tool?.description === "string" && tool.description ? tool.description : fallbackDescription;
    if (description) parts.push(`Description: ${description}`);
    if (typeof tool?.promptSnippet === "string" && tool.promptSnippet) {
        parts.push(`Prompt snippet: ${tool.promptSnippet}`);
    }
    if (Array.isArray(tool?.promptGuidelines) && tool.promptGuidelines.length > 0) {
        parts.push(`Prompt guidelines: ${tool.promptGuidelines.join("\n- ")}`);
    }
    const parametersText = stringifyToolParameters(tool?.parameters);
    if (parametersText) parts.push(`Parameters schema: ${parametersText}`);
    return parts.join("\n");
}

function stringifyToolParameters(parameters: ToolDefinition["parameters"] | undefined): string {
    if (!parameters) return "";
    const seen = new WeakSet();
    try {
        return JSON.stringify(parameters, (_key, value) => {
            if (typeof value === "function") return undefined;
            if (typeof value === "object" && value !== null) {
                if (seen.has(value)) return "[Circular]";
                seen.add(value);
            }
            return value;
        });
    } catch {
        return "";
    }
}

/** The effective native Agent, selected tools, and execution checkout for one prompt. */
export interface NativeSystemPromptOptions {
    agent: AgentDefinition;
    /** Effective names in the order they should appear to the model. */
    toolNames: readonly string[];
    /** Authorized names called only inside Codemode scripts. */
    codemodeOnlyToolNames?: readonly string[];
    /** Registered definitions, which take precedence over Pi defaults and extension definitions. */
    customTools: readonly PromptToolDefinition[];
    /** Session execution checkout, including a linked worktree when active. */
    cwd: string;
    projectStateContext?: string;
    /** An explicit local home for instruction lookup. Managed resources use the activated mount. */
    homeDir?: string;
    hostedSession?: Pick<HostedSession, "getRootSessionManager">;
    sessionManager?: Pick<SessionManager, "getSessionName">;
    sessionName?: string;
    /** The bounded bootstrap reads mounted instructions and skips Core Memories. */
    mode?: "bounded-remote";
}

/** The model prompt, display-safe context attribution, and native recorder input. */
export interface NativeSystemPrompt {
    prompt: string;
    projection: SessionContextProjection;
    /** Selected tool metadata in the same order as the effective names, for native recording. */
    effectiveToolDefinitions: PromptToolDefinition[];
}

/** Assemble the final system prompt and resident-context projection by resolving placeholders. */
export async function assembleNativeSystemPrompt(options: NativeSystemPromptOptions): Promise<NativeSystemPrompt> {
    const { agent, toolNames: tools, codemodeOnlyToolNames = [], customTools, cwd, projectStateContext } = options;
    if (!cwd) throw new Error("assembleNativeSystemPrompt: cwd is required");
    // Pi defaults contribute metadata. The host owns executable tool registration and Plan write guards.
    const piTools = [
        createBashToolDefinition(cwd),
        createGrepToolDefinition(cwd),
        createFindToolDefinition(cwd),
        createLsToolDefinition(cwd),
        createReadToolDefinition(cwd),
        createWriteToolDefinition(cwd),
        createEditToolDefinition(cwd),
    ];

    const extensionTools = toolRegistry.list("extension").map((name) => toolRegistry.get(name).definition);

    const bounded = options.mode === "bounded-remote";
    // Bounded bootstrap historically strips the first marker before normal population.
    let finalSystemPrompt = bounded ? agent.systemPrompt.replace("{{MEMORIES}}", "") : agent.systemPrompt;
    const hasGlobalAgentsPlaceholder = finalSystemPrompt.includes("{{GLOBAL_AGENTSMD}}");
    const hasProjectAgentsPlaceholder = finalSystemPrompt.includes("{{PROJECT_AGENTSMD}}");
    const hasProjectStatePlaceholder = finalSystemPrompt.includes("{{PROJECT_STATE_CONTEXT}}");
    const hasMemoriesPlaceholder = !bounded && finalSystemPrompt.includes("{{MEMORIES}}");
    const hasSkillsPlaceholder = finalSystemPrompt.includes("{{SKILLS}}");
    const hasImageAttachmentsPlaceholder = finalSystemPrompt.includes("{{IMAGE_ATTACHMENTS_SECTION}}");
    const hasBundledAgentDefsPlaceholder = finalSystemPrompt.includes("{{BUNDLED_AGENT_DEFS_DIR}}");

    finalSystemPrompt = finalSystemPrompt.replace(
        "{{SESSION_NAME_REMINDER}}",
        buildSessionNameReminder([...tools, ...codemodeOnlyToolNames], options),
    );

    const effectiveToolMap = mapToolDefinitionsByName([...piTools, ...extensionTools, ...customTools]);
    const toolItems = tools.map((name) => {
        const definition = effectiveToolMap.get(name);
        const description =
            definition?.promptSnippet ||
            definition?.description ||
            (name === "codemode"
                ? "Run JavaScript against authorized tools. See <codemode> or use api(...) for declarations. Emit filtered output with text()."
                : "Built-in tool");
        const line = `- ${name} - ${description}`;
        const schemaText = serializeToolContextForProjection(name, definition, description);
        return { line, item: createContextProjectionItem(name, schemaText, { name }) };
    });
    const directToolList = toolItems.map((tool) => tool.line).join("\n");
    const availableToolsStr =
        codemodeOnlyToolNames.length === 0
            ? directToolList
            : `${directToolList}\n\nCodemode-only tools: ${codemodeOnlyToolNames.map((name) => `\`${name}\``).join(", ")}. Call these inside \`codemode\` via \`await tools.<name>(args)\` as declared in \`<codemode>\`.`;
    finalSystemPrompt = finalSystemPrompt?.replace("{{AVAILABLE_TOOLS}}", availableToolsStr);

    const instructionItems: ContextProjectionItem[] = [];
    let globalAgentsMd = "";
    if (hasGlobalAgentsPlaceholder) {
        const homeDir = options.homeDir || (bounded ? personalGlobalRoot() : getHomeDir());
        const globalFile = homeDir ? await readGlobalInstructionFile(homeDir) : null;
        if (globalFile) {
            globalAgentsMd = globalFile.text;
            const item = createContextProjectionItem(globalFile.path, globalFile.text, {
                path: globalFile.path,
                source: globalFile.source,
            });
            if (item) instructionItems.push(item);
        }
    }
    finalSystemPrompt = finalSystemPrompt.replace("{{GLOBAL_AGENTSMD}}", globalAgentsMd);

    let projectAgentsMd = "";
    if (hasProjectAgentsPlaceholder) {
        const projectFile = await readProjectInstructionFile(cwd);
        if (projectFile) {
            projectAgentsMd = projectFile.text;
            const item = createContextProjectionItem(projectFile.path, projectFile.text, {
                path: projectFile.path,
                source: projectFile.source,
            });
            if (item) instructionItems.push(item);
        }
    }
    finalSystemPrompt = finalSystemPrompt.replace("{{PROJECT_AGENTSMD}}", projectAgentsMd);

    const gitPromptState = hasProjectStatePlaceholder
        ? (await isGitCheckout(cwd))
            ? await executionGit(cwd, "status", "--short", "--branch", "--untracked-files=no").then(
                  (status) => status.split("\n", 1)[0],
              )
            : "Git is unavailable for this folder."
        : null;
    const projectStateSections = [];
    if (projectStateContext) projectStateSections.push(["### Project State", "", projectStateContext].join("\n"));
    if (gitPromptState) projectStateSections.push("### Git\n\n" + gitPromptState);
    if (hasProjectStatePlaceholder && isPlanningAgent(agent.name)) {
        const project = projects.inspect(cwd);
        const planning = project && (await projectGit.planningCheckoutAt(project, cwd));
        if (planning)
            projectStateSections.push(
                [
                    "### Planning checkout",
                    `Committed source at first planning: ${planning.sourceBranch ?? planning.targetBranch}.`,
                    `Intended target: ${planning.targetBranch} unless the Plan specifies another branch.`,
                    "Pending application edits in the initiating checkout are not included.",
                ].join("\n\n"),
            );
    }
    const projectStateContextSection =
        hasProjectStatePlaceholder && projectStateSections.length > 0 ? `${projectStateSections.join("\n\n")}\n` : "";
    finalSystemPrompt = finalSystemPrompt.replace("{{PROJECT_STATE_CONTEXT}}", projectStateContextSection);

    let memories = "";
    if (hasMemoriesPlaceholder) {
        try {
            if (remotePersonalResourcesActive()) {
                const result = await requestRemoteMemory({ action: "list-core" });
                memories = result.content
                    .map((item) => item.text)
                    .join("\n")
                    .trim();
            } else {
                const collection = projects.inspect(cwd)?.id;
                if (collection) {
                    const output = await captureForegroundProcess("mnemoteca", {
                        args: ["list", "--name", collection, "-t", "core", "-f", "plain"],
                        cwd,
                    });
                    if (output.code === 0) {
                        memories = new TextDecoder().decode(output.stdout).trim();
                        if (memories.startsWith("No documents") || memories.startsWith("Error:")) memories = "";
                    }
                }
            }
        } catch {
            memories = "";
        }
    }
    finalSystemPrompt = finalSystemPrompt.replace("{{MEMORIES}}", memories);

    let skillsBlock = "";
    const skillItems: ContextProjectionItem[] = [];
    if (hasSkillsPlaceholder) {
        try {
            const visibleSkills = await listVisibleSkillCatalog(cwd);
            skillsBlock = visibleSkills
                .map(({ skill, line }) => {
                    const item = createContextProjectionItem(skill.name, line, {
                        name: skill.name,
                        path: skill.path,
                        source: skill.source,
                    });
                    if (item) skillItems.push(item);
                    return line;
                })
                .join("\n");
        } catch {
            skillsBlock = "";
        }
    }
    finalSystemPrompt = finalSystemPrompt.replace("{{SKILLS}}", skillsBlock);

    // A text-only model can inspect attachments through either tool exposure.
    const scriptOnlySeeImage = codemodeOnlyToolNames.includes("see_image");
    const imageAttachmentsSection =
        hasImageAttachmentsPlaceholder && (tools.includes("see_image") || scriptOnlySeeImage)
            ? [
                  "## Image Attachments",
                  "",
                  "When the user pastes an image and your current model cannot receive images directly, the image is stored as a session",
                  "artifact and a text marker is placed in the conversation instead:",
                  "",
                  "```",
                  "[Image attached: attachment:<uuid> <mimeType>]",
                  "```",
                  "",
                  scriptOnlySeeImage
                      ? "To inspect a marker, use `await tools.see_image(...)` inside `codemode` with"
                      : "To inspect a marker, call `see_image` with",
                  '`imageRef: "attachment:<uuid>"` (the full reference from the marker) to get a textual description of the image from the',
                  "configured vision fallback model. You can also pass an optional `question` parameter to ask about a specific aspect of",
                  "the image.",
              ].join("\n")
            : "";

    finalSystemPrompt = finalSystemPrompt.replace("{{IMAGE_ATTACHMENTS_SECTION}}", imageAttachmentsSection);

    // Resolve the bundled agent definitions path (extracted cache or fallback)
    const bundledAgentDefsPath = hasBundledAgentDefsPlaceholder ? await agentRegistry.getBundledDefinitionsPath() : "";
    finalSystemPrompt = finalSystemPrompt.replace("{{BUNDLED_AGENT_DEFS_DIR}}", bundledAgentDefsPath);

    // Append timezone so LLMs can reconcile the midnight boundary between the
    // local date (pi-coding-agent's "Current date: YYYY-MM-DD") and UTC timestamps
    // in session data and memories. No duplicated date line — pi-coding-agent's
    // buildSystemPrompt already appends that after this function returns.
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timezoneLine = `Timezone: ${tz}`;
    finalSystemPrompt += `\n${timezoneLine}`;

    const agentText = [
        removePromptPlaceholders(agent.systemPrompt),
        imageAttachmentsSection,
        bundledAgentDefsPath,
        timezoneLine,
    ]
        .filter(Boolean)
        .join("\n");
    const agentInstructionsItem = createContextProjectionItem("Agent Definition", agentText, { source: "agent" });
    const memoriesItem = createContextProjectionItem("Core Memories", memories, { source: "mnemoteca" });
    const projectStateItem = createContextProjectionItem("Project State", projectStateContextSection, {
        source: "runtime",
    });

    const projection = createSessionContextProjection([
        {
            id: "agent_instructions",
            label: "Agent instructions",
            tokens: agentInstructionsItem?.tokens || 0,
            items: agentInstructionsItem ? [agentInstructionsItem] : [],
        },
        {
            id: "tools",
            label: "Tools",
            tokens: toolItems.reduce((sum, tool) => sum + (tool.item?.tokens || 0), 0),
            items: toolItems.map((tool) => tool.item).filter((item) => item !== null),
        },
        {
            id: "instruction_files",
            label: "Instruction files",
            tokens: instructionItems.reduce((sum, item) => sum + item.tokens, 0),
            items: instructionItems,
        },
        {
            id: "core_memories",
            label: "Core Memories",
            tokens: memoriesItem?.tokens || 0,
            items: memoriesItem ? [memoriesItem] : [],
        },
        {
            id: "skill_catalog",
            label: "Skill catalog",
            tokens: estimateContextTextTokens(skillsBlock),
            items: skillItems,
        },
        {
            id: "project_state",
            label: "Project State",
            tokens: projectStateItem?.tokens || 0,
            items: projectStateItem ? [projectStateItem] : [],
        },
    ]);

    return {
        prompt: finalSystemPrompt,
        projection,
        effectiveToolDefinitions: tools.flatMap((name) => {
            const definition = effectiveToolMap.get(name);
            if (!definition) return [];
            const { name: toolName, label, description, promptSnippet, promptGuidelines, parameters } = definition;
            return [{ name: toolName, label, description, promptSnippet, promptGuidelines, parameters }];
        }),
    };
}
