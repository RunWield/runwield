import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { extractYaml } from "@runwield/parsing/front-matter";
import { isPlanId, type PlanId } from "./index.ts";

interface LegacyPlanDocument {
    body: string;
    planId?: PlanId;
    status?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreePath?: string;
    worktreeBaseBranch?: string;
    worktreeBaseCommit?: string;
    executionBaselineTree?: string;
    worktreeStatus?: LegacyWorktreeStatus;
}

interface LegacyPlanEvidence extends LegacyPlanDocument {
    planId: PlanId;
    worktreeId: string;
}

const worktreeStatuses = [
    "planning",
    "active",
    "completed",
    "execution_failed",
    "validation_failed",
    "validated",
    "abandoned",
] as const;
type LegacyWorktreeStatus = (typeof worktreeStatuses)[number];

/** Read the saved execution identity from a regular Plan document inside its original checkout. */
export async function readRetainedExecutionPlan(root: string, name: string): Promise<LegacyPlanEvidence | null> {
    const document = await readRetainedPlanDocument(root, name);
    if (!document?.planId || !document.worktreeId) return null;
    return { ...document, planId: document.planId, worktreeId: document.worktreeId };
}

export async function readRetainedPlanDocument(root: string, name: string): Promise<LegacyPlanDocument | null> {
    if (name.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\\"))) return null;
    const filename = join(root, "docs", "plans", `${name}.md`);
    const info = await pathInfo(filename);
    if (!info?.isFile() || (await realpath(filename)) !== join(await realpath(root), "docs", "plans", `${name}.md`))
        return null;
    return parseRetainedPlanDocument(await readFile(filename, "utf8"));
}

/** Read identity and lifecycle evidence from a retained Plan document. */
export function parseRetainedPlanDocument(content: string): LegacyPlanDocument | null {
    try {
        const { attrs, body } = extractYaml(content);
        const status = attrs?.worktreeStatus;
        return {
            body,
            status: typeof attrs?.status === "string" ? attrs.status : undefined,
            planId: typeof attrs?.planId === "string" && isPlanId(attrs.planId) ? attrs.planId : undefined,
            worktreeId: typeof attrs?.worktreeId === "string" ? attrs.worktreeId : undefined,
            worktreeBranch: typeof attrs?.worktreeBranch === "string" ? attrs.worktreeBranch : undefined,
            worktreePath: typeof attrs?.worktreePath === "string" ? attrs.worktreePath : undefined,
            worktreeBaseBranch: typeof attrs?.worktreeBaseBranch === "string" ? attrs.worktreeBaseBranch : undefined,
            worktreeBaseCommit: typeof attrs?.worktreeBaseCommit === "string" ? attrs.worktreeBaseCommit : undefined,
            executionBaselineTree:
                typeof attrs?.executionBaselineTree === "string" ? attrs.executionBaselineTree : undefined,
            worktreeStatus: worktreeStatuses.find((candidate) => candidate === status),
        };
    } catch {
        return null;
    }
}

async function pathInfo(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
            return null;
        throw error;
    }
}

async function findPlanNames(root: string, directory = join(root, "docs", "plans"), prefix = ""): Promise<string[]> {
    if (!(await pathInfo(directory))?.isDirectory() || (await realpath(directory)) !== directory) return [];
    const names: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!prefix && entry.name === "archived") continue;
        if (entry.isDirectory())
            names.push(...(await findPlanNames(root, join(directory, entry.name), `${prefix}${entry.name}/`)));
        if (entry.isFile() && entry.name.endsWith(".md")) names.push(`${prefix}${entry.name.slice(0, -3)}`);
    }
    return names;
}

/** Find retained documents in this checkout that identify the requested execution attempt. */
export async function findRetainedExecutionPlans(root: string, attemptId: string) {
    const matches = [];
    for (const name of await findPlanNames(await realpath(root))) {
        const plan = await readRetainedExecutionPlan(root, name);
        if (plan?.worktreeId === attemptId) matches.push({ name, plan });
    }
    return matches;
}

interface RetainedControllerBinding {
    version: 1;
    planId: string;
    planName: string;
    state: {
        documentWorktreeId?: string | null;
        worktreeId?: string;
        worktreeBranch?: string;
        worktreePath?: string;
        worktreeBaseCommit?: string;
    };
}

export async function readRetainedControllerBinding(directory: string, planId: string, planName: string) {
    const filename = join(directory, `${encodeURIComponent(planId)}.json`);
    if (!(await pathInfo(filename))?.isFile()) return null;
    try {
        const record: RetainedControllerBinding = JSON.parse(await readFile(filename, "utf8"));
        return record?.version === 1 && record.planId === planId && record.planName === planName && record.state
            ? record.state
            : null;
    } catch {
        return null;
    }
}
