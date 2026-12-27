// @ts-nocheck: Callback parameters and result shapes are implicit.
import type { OwnerProjects } from "@runwield/owner-coordination";
import { openPlanStore } from "@runwield/plan-store";
import { openRegisteredWorkspaceProject, openWorkspaceProject } from "./plan-adapter.ts";
import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
/** @module ui/workspace/server/project-artifacts */

import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const PROJECT_ARTIFACT_TYPES = new Set(["work-record", "prd", "adr", "design-system", "domain-language"]);

/** @param {string} markdown @param {string} fallback */
function markdownTitle(markdown, fallback) {
    return markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallback;
}

export async function assertContainedProjectPath(root: string, path: string, canonicalRoot?: string) {
    const resolvedRoot = canonicalRoot || (await fsRealpath(root));
    const canonicalPath = await fsRealpath(path);
    const contained = relative(resolvedRoot, canonicalPath).replaceAll("\\", "/");
    if (isAbsolute(contained) || contained === ".." || contained.startsWith("../")) {
        throw new Error("Artifact identity leaves the Project.");
    }
    return canonicalPath;
}

function assertValidProjectMarkdownPath(relativePath: string) {
    if (
        !relativePath ||
        relativePath.startsWith("/") ||
        relativePath.split("/").includes("..") ||
        !relativePath.endsWith(".md")
    ) {
        throw new Error("Artifact identity is invalid.");
    }
}

export async function readSafeProjectMarkdown(root: string, relativePath: string, canonicalRoot?: string) {
    assertValidProjectMarkdownPath(relativePath);
    const canonicalPath = await assertContainedProjectPath(root, join(root, relativePath), canonicalRoot);
    return await fsReadFile(canonicalPath, "utf8");
}

export async function readSafeProjectMarkdownWithStat(root: string, relativePath: string, canonicalRoot?: string) {
    assertValidProjectMarkdownPath(relativePath);
    const canonicalPath = await assertContainedProjectPath(root, join(root, relativePath), canonicalRoot);
    const [markdown, stat] = await Promise.all([fsReadFile(canonicalPath, "utf8"), fsStat(canonicalPath)]);
    return { markdown, stat };
}

/** @param {string} root */
export async function domainLanguagePaths(root) {
    const mapRelativePath = "docs/domain-language-map.md";
    const mapPath = join(root, mapRelativePath);
    try {
        const map = await readSafeProjectMarkdown(root, mapRelativePath);
        const paths = [];
        for (const match of map.matchAll(/\]\(([^)]+domain-language\.md)(?:#[^)]+)?\)/g)) {
            const target = match[1];
            const relativePath = relative(root, resolve(dirname(mapPath), target)).replaceAll("\\", "/");
            if (relativePath === mapRelativePath || relativePath.startsWith("../")) continue;
            paths.push(relativePath);
        }
        return [...new Set(paths)];
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        try {
            await readSafeProjectMarkdown(root, "docs/domain-language.md");
            return ["docs/domain-language.md"];
        } catch (nested) {
            if (nested instanceof Error && "code" in nested && nested.code === "ENOENT") return [];
            throw nested;
        }
    }
}

/** @param {string} type @param {string} sourceId */
function acceptedDocumentationPath(type, sourceId) {
    if (type === "prd" && /^docs\/prd\/(?:[^/]+\/)*[^/]+\.md$/.test(sourceId)) return true;
    if (type === "adr" && /^docs\/adr\/(?:[^/]+\/)*[^/]+\.md$/.test(sourceId)) return true;
    if (type === "design-system" && sourceId === "docs/design-system.md") return true;
    return false;
}

export async function readProjectArtifact(
    root: string,
    type: string,
    sourceId: string,
    registration?: { projectId: string; registry: OwnerProjects },
) {
    if (!PROJECT_ARTIFACT_TYPES.has(type)) throw new Error("Artifact type is not supported.");
    if (type === "work-record") {
        const project = registration
            ? openRegisteredWorkspaceProject(registration.projectId, registration.registry)
            : openWorkspaceProject(root);
        const record = await openPlanStore(project).workRecords.get(sourceId);
        if (record.id !== sourceId || record.archived || record.supersededBy) throw new Error("Work Record not found.");
        return {
            kind: "work-record",
            title: markdownTitle(record.body, record.name),
            markdown: record.body,
            path: record.name,
            sourceLinks: record.planIds,
            notices: record.completionMode
                ? [`Completion confidence: ${record.completionMode.replaceAll("_", " ")}.`]
                : [],
        };
    }
    if (type === "domain-language") {
        if (!(await domainLanguagePaths(root)).includes(sourceId)) {
            throw new Error("Domain Language document is not in the current map.");
        }
    } else if (!acceptedDocumentationPath(type, sourceId)) {
        throw new Error("Artifact identity is not accepted for this type.");
    }
    const markdown = await readSafeProjectMarkdown(root, sourceId);
    const labels = {
        prd: "PRD",
        adr: "ADR",
        "design-system": "Design System",
        "domain-language": "Domain Language",
    };
    return {
        kind: type,
        title: markdownTitle(markdown, labels[type] || "Document"),
        markdown,
        path: sourceId,
        notices: [],
    };
}
