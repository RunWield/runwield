import { readdir as fsReaddir, readFile as fsReadFile, realpath as fsRealpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { extractYaml, test as hasFrontMatter, type FrontMatterRecord } from "@runwield/parsing/front-matter";
import { directoryExists, fileExists } from "@runwield/resources/fs";
import { getCwd } from "@runwield/resources/home";
import {
    assertPersonalResourcePath,
    personalGlobalRoot,
    PersonalResourcePathError,
    remotePersonalResourcesActive,
} from "@runwield/resources/personal";
import { resolveInstalledPackagePromptResources } from "@runwield/pi-ai/package-resources";
import { RUNWIELD_SOURCE_ROOT } from "../../../runtime-root.ts";
import type { PromptTemplateMeta, PromptTemplateSource } from "../events.ts";

const PROMPT_TEMPLATES_DIR = join(RUNWIELD_SOURCE_ROOT, "prompt-templates");

interface ParsePromptTemplateMetaResult {
    description: string;
    argumentHint?: string;
    model?: string;
    agent?: string;
    thinkingLevel?: string;
}

interface PromptTemplateLayer {
    dir: string;
    source: PromptTemplateSource;
}

interface ListPromptTemplatesOptions {
    cwd?: string;
}

type PromptTemplateResource = {
    path: string;
    source: PromptTemplateSource;
    packageSource?: string;
};

function promptTemplateLayers(cwd?: string): PromptTemplateLayer[] {
    const homeRoot = personalGlobalRoot();
    return [
        ...(cwd ? [{ dir: join(cwd, ".wld", "prompts"), source: "local" } satisfies PromptTemplateLayer] : []),
        ...(homeRoot ? [{ dir: join(homeRoot, "prompts"), source: "home" } satisfies PromptTemplateLayer] : []),
        { dir: PROMPT_TEMPLATES_DIR, source: "bundled" },
    ];
}

/** Resolve prompt template search paths by priority: local > home > bundled. */
export function getPromptTemplatePaths(cwd?: string): string[] {
    return promptTemplateLayers(cwd).map(({ dir }) => dir);
}

/** Parse prompt-template markdown metadata. */
async function parsePromptTemplateMeta(filePath: string): Promise<ParsePromptTemplateMetaResult> {
    const raw = await fsReadFile(filePath, "utf8");

    let attrs: FrontMatterRecord = {};
    let body = raw;

    if (hasFrontMatter(raw)) {
        const parsed = extractYaml(raw);
        attrs = parsed.attrs;
        body = parsed.body;
    }

    const frontmatterDescription = typeof attrs.description === "string" ? attrs.description.trim() : "";
    const inferredDescription =
        body
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line.length > 0) || "";

    const argumentHint =
        typeof attrs["argument-hint"] === "string" && attrs["argument-hint"].trim()
            ? attrs["argument-hint"].trim()
            : undefined;

    const model = typeof attrs.model === "string" && attrs.model.trim() ? attrs.model.trim() : undefined;
    const agent = typeof attrs.agent === "string" && attrs.agent.trim() ? attrs.agent.trim() : undefined;
    const thinkingLevel =
        typeof attrs.thinkingLevel === "string" && attrs.thinkingLevel.trim() ? attrs.thinkingLevel.trim() : undefined;

    return {
        description: frontmatterDescription || inferredDescription,
        argumentHint,
        model,
        agent,
        thinkingLevel,
    };
}

/**
 * List all known prompt templates across bundled + home + local layers.
 * First name wins, based on priority local > home > bundled.
 */
export async function listPromptTemplates(options: ListPromptTemplatesOptions = {}): Promise<PromptTemplateMeta[]> {
    const templates: PromptTemplateMeta[] = [];
    const seen = new Set();
    const cwd = options.cwd;

    const layers = promptTemplateLayers(cwd);

    for (const layer of layers) {
        await assertPersonalResourcePath(layer.dir, `${layer.source} prompt directory`);
        if (!(await directoryExists(layer.dir))) continue;

        for await (const entry of await fsReaddir(layer.dir, { withFileTypes: true })) {
            if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".md")) continue;
            const name = entry.name.replace(/\.md$/, "");
            if (seen.has(name)) continue;

            const filePath = join(layer.dir, entry.name);
            try {
                await assertPersonalResourcePath(filePath, `${layer.source} prompt template`);
                const meta = await parsePromptTemplateMeta(filePath);
                templates.push({
                    name,
                    description: meta.description,
                    argumentHint: meta.argumentHint,
                    model: meta.model,
                    agent: meta.agent,
                    thinkingLevel: meta.thinkingLevel,
                    path: filePath,
                    source: layer.source,
                });
                seen.add(name);
            } catch (error) {
                if (error instanceof PersonalResourcePathError) throw error;
                // Ignore unreadable prompt templates.
            }
        }
    }

    const packagePromptResources = await resolveInstalledPackagePromptResources({ cwd }).catch((error) => {
        if (error instanceof PersonalResourcePathError) throw error;
        return [];
    });

    for (const resource of packagePromptResources) {
        const name = resource.path.split(/[\\/]/).pop()?.replace(/\.md$/, "") || "";
        if (!name || seen.has(name)) continue;
        try {
            const project = await fsRealpath(cwd || getCwd());
            const path = await fsRealpath(resource.path);
            const rest = relative(project, path);
            if (rest === ".." || rest.startsWith("../") || isAbsolute(rest)) {
                await assertPersonalResourcePath(resource.path, `package prompt template "${name}"`, {
                    packageResource: remotePersonalResourcesActive(),
                });
            }
            const meta = await parsePromptTemplateMeta(resource.path);
            templates.push({
                name,
                description: meta.description,
                argumentHint: meta.argumentHint,
                model: meta.model,
                agent: meta.agent,
                thinkingLevel: meta.thinkingLevel,
                path: resource.path,
                source: "package",
                packageSource: resource.metadata?.source,
                packageBaseDir: resource.metadata?.baseDir,
            });
            seen.add(name);
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            // Ignore unreadable package prompt templates.
        }
    }

    return templates;
}

export async function findPromptTemplateResource(cwd: string, name: string): Promise<PromptTemplateResource | null> {
    if (!isResourceBaseName(name)) return null;
    const fileName = `${name}.md`;
    for (const layer of promptTemplateLayers(cwd)) {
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

function isResourceBaseName(name: string): boolean {
    if (!name || name === "." || name === "..") return false;
    if (name.includes("/") || name.includes("\\")) return false;
    return basename(name) === name;
}

/**
 * Expand a prompt template file into a final user request string.
 * Formatted prompt template string
 */
export async function expandPromptTemplate(templatePath: string, additionalInstructions?: string): Promise<string> {
    try {
        await assertPersonalResourcePath(templatePath, "prompt template");
        const raw = await fsReadFile(templatePath, "utf8");
        let body = raw;

        // Strip YAML frontmatter if present
        if (hasFrontMatter(raw)) {
            body = extractYaml(raw).body;
        }
        body = body.trim();

        // Append user instructions after the template block
        if (additionalInstructions) {
            return `${body}\n\n${additionalInstructions}`;
        }
        return body;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read prompt template at "${templatePath}": ${message}`);
    }
}
