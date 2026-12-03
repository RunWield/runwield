import { readFile as fsReadFile } from "node:fs/promises";
import { extractYaml, test as hasFrontMatter } from "../front-matter.ts";
import { basename, join } from "node:path";
import { fileExists } from "../helpers.ts";
import { parseProviderModel } from "@runwield/pi-ai";
import { resolveInstalledPackagePromptResources } from "../package-resources.ts";
import { assertPersonalResourcePath, PersonalResourcePathError } from "../remote/personal-resources.ts";
import { agentRegistry } from "./agent-registry.ts";
import { getPromptTemplatePaths } from "./session.ts";
import { expandSkillRecord, findSkill } from "./skill-catalog.ts";
import {
    createNamedInvocationPayload,
    type NamedInvocationPayload,
    type NamedInvocationSource,
    type ThinkingLevel,
} from "@runwield/session-runtime/host";
import type { RuntimeMessageImage } from "@runwield/session-runtime/events";

export interface OrdinaryInvocation {
    kind: "ordinary";
    text: string;
}

export interface SkillInvocation {
    kind: "skill";
    name: string;
    additionalInstructions: string;
    expandedRequest: string;
    payload: NamedInvocationPayload;
}

export interface PromptTemplateInvocation {
    kind: "prompt_template";
    name: string;
    additionalInstructions: string;
    expandedRequest: string;
    agentName?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
    payload: NamedInvocationPayload;
}

export type ResolvedNamedInvocation = OrdinaryInvocation | SkillInvocation | PromptTemplateInvocation;

type PromptTemplateFrontMatterValue = string | number | boolean | string[] | null;
type PromptTemplateFrontMatter = Partial<Record<string, PromptTemplateFrontMatterValue>>;

type ParsedMarkdown = {
    attrs: PromptTemplateFrontMatter;
    body: string;
};

type PromptTemplateResource = {
    path: string;
    source: NamedInvocationSource;
    packageSource?: string;
};

const ALLOWED_PROMPT_FRONT_MATTER = new Set(["description", "argument-hint", "model", "agent", "thinkingLevel"]);

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function extractInvocationCommand(text: string): { command: string; instructions: string } | null {
    if (!text.startsWith("/")) return null;
    const withoutSlash = text.slice(1);
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(withoutSlash);
    if (!match) return null;
    return {
        command: match[1].trim(),
        instructions: (match[2] || "").trim(),
    };
}

export async function resolveNamedInvocation(options: { cwd: string; text: string; images?: RuntimeMessageImage[] }) {
    const parsedCommand = extractInvocationCommand(options.text);
    if (!parsedCommand) return { kind: "ordinary", text: options.text } satisfies OrdinaryInvocation;

    const { command, instructions } = parsedCommand;
    if (command.startsWith("skill:")) {
        const skillName = command.slice("skill:".length).trim();
        if (!skillName) return { kind: "ordinary", text: options.text } satisfies OrdinaryInvocation;
        const skill = await findSkill(skillName, { cwd: options.cwd });
        if (!skill) return { kind: "ordinary", text: options.text } satisfies OrdinaryInvocation;
        const expandedRequest = await expandSkillRecord(skill, instructions || undefined);
        const payload = await createNamedInvocationPayload({
            kind: "skill",
            compactInvocation: options.text,
            expandedRequest,
            images: options.images || [],
            source: {
                layer: skill.source,
                name: skill.name,
            },
            profile: {},
        });
        return {
            kind: "skill",
            name: skill.name,
            additionalInstructions: instructions,
            expandedRequest,
            payload,
        } satisfies SkillInvocation;
    }

    const template = await findPromptTemplateResource(options.cwd, command);
    if (!template) return { kind: "ordinary", text: options.text } satisfies OrdinaryInvocation;
    const parsedTemplate = await readPromptTemplateForInvocation(template.path, command);
    const agentName = await resolvePromptTemplateAgent(parsedTemplate.agent, command, options.cwd);
    const thinkingLevel = resolveThinkingLevel(parsedTemplate.thinkingLevel, command);
    const model = resolvePromptTemplateModel(parsedTemplate.model, command);
    const expandedRequest = expandPromptTemplateBody(parsedTemplate.body, instructions || undefined);
    const payload = await createNamedInvocationPayload({
        kind: "prompt_template",
        compactInvocation: options.text,
        expandedRequest,
        images: options.images || [],
        source: {
            layer: template.source,
            name: command,
            ...(template.packageSource ? { packageSource: template.packageSource } : {}),
        },
        profile: {
            agentName,
            ...(model ? { model } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
        },
    });
    return {
        kind: "prompt_template",
        name: command,
        additionalInstructions: instructions,
        expandedRequest,
        agentName,
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        payload,
    } satisfies PromptTemplateInvocation;
}

async function findPromptTemplateResource(cwd: string, name: string): Promise<PromptTemplateResource | null> {
    if (!isResourceBaseName(name)) return null;
    const layers = getPromptTemplatePaths(cwd).map((path, index) => ({
        dir: path,
        source: index === 0 ? ("local" as const) : index === 1 ? ("home" as const) : ("bundled" as const),
    }));
    const fileName = `${name}.md`;
    for (const layer of layers) {
        const path = join(layer.dir, fileName);
        await assertPersonalResourcePath(path, `${layer.source} prompt template`);
        if (await fileExists(path)) return { path, source: layer.source };
    }
    const packagePromptResources = await resolveInstalledPackagePromptResources({ cwd }).catch((error) => {
        if (error instanceof PersonalResourcePathError) throw error;
        return [];
    });
    for (const resource of packagePromptResources) {
        if (basename(resource.path) !== fileName) continue;
        return {
            path: resource.path,
            source: "package",
            ...(resource.metadata?.source ? { packageSource: resource.metadata.source } : {}),
        };
    }
    return null;
}

async function readPromptTemplateForInvocation(path: string, templateName: string) {
    let raw = "";
    try {
        await assertPersonalResourcePath(path, `prompt template "${templateName}"`);
        raw = await fsReadFile(path, "utf8");
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to read prompt template "${templateName}": ${message}`);
    }
    const parsed = parseMarkdown(raw);
    for (const key of Object.keys(parsed.attrs)) {
        if (!ALLOWED_PROMPT_FRONT_MATTER.has(key)) {
            throw new Error(`Prompt template "${templateName}" has unsupported Front Matter field "${key}".`);
        }
    }
    return {
        agent: readOptionalStringField(parsed.attrs.agent, "Prompt template", templateName, "agent"),
        model: readOptionalStringField(parsed.attrs.model, "Prompt template", templateName, "model"),
        thinkingLevel: readOptionalStringField(
            parsed.attrs.thinkingLevel,
            "Prompt template",
            templateName,
            "thinkingLevel",
        ),
        body: parsed.body,
    };
}

async function resolvePromptTemplateAgent(agentField: string | undefined, templateName: string, cwd: string) {
    if (!agentField) return undefined;
    const rawAgent = agentField;
    let agentName = "";
    try {
        agentName = agentRegistry.normalizeName(rawAgent);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Prompt template "${templateName}" declares invalid agent "${rawAgent}": ${message}`);
    }
    if (await agentRegistry.isWorkflowOnly(agentName, cwd)) {
        throw new Error(`Prompt template "${templateName}" declares workflow-only agent "${agentName}".`);
    }
    try {
        await agentRegistry.get(agentName, cwd);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Prompt template "${templateName}" declares unknown agent "${agentName}": ${message}`);
    }
    return agentName;
}

function resolvePromptTemplateModel(modelField: string | undefined, templateName: string) {
    if (!modelField) return undefined;
    if (!parseProviderModel(modelField).ok) {
        throw new Error(`Prompt template "${templateName}" declares invalid model "${modelField}". Use provider/id.`);
    }
    return modelField;
}

function resolveThinkingLevel(value: string | undefined, templateName: string): ThinkingLevel | undefined {
    if (!value) return undefined;
    if (!THINKING_LEVELS.has(value as ThinkingLevel)) {
        throw new Error(`Prompt template "${templateName}" declares invalid thinkingLevel "${value}".`);
    }
    return value as ThinkingLevel;
}

function parseMarkdown(raw: string): ParsedMarkdown {
    if (!hasFrontMatter(raw)) return { attrs: {}, body: raw };
    const parsed = extractYaml(raw) as ParsedMarkdown;
    return { attrs: parsed.attrs || {}, body: parsed.body || "" };
}

function isResourceBaseName(name: string): boolean {
    if (!name || name === "." || name === "..") return false;
    if (name.includes("/") || name.includes("\\")) return false;
    return basename(name) === name;
}

function readOptionalStringField(
    value: PromptTemplateFrontMatterValue | undefined,
    resourceKind: string,
    resourceName: string,
    fieldName: string,
) {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new Error(`${resourceKind} "${resourceName}" declares non-string ${fieldName}.`);
    }
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${resourceKind} "${resourceName}" declares blank ${fieldName}.`);
    return trimmed;
}

function expandPromptTemplateBody(body: string, additionalInstructions: string | undefined) {
    const trimmed = body.trim();
    if (additionalInstructions) return `${trimmed}\n\n${additionalInstructions}`;
    return trimmed;
}
