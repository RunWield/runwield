import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { openPlanStore } from "@runwield/plan-store";
import { projects, ProjectChoiceRequiredError } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { DirectoryStartupCanceled } from "../../../tui/directory-warning.ts";
import { admitProjectWithIdentityChoice } from "../../../tui/project-identity-entry.ts";
import { parseArgs, type CliArgumentOptions } from "../../args.ts";

export async function openLocalProject(projectId?: string) {
    const project =
        projectId === undefined ? await admitProjectWithIdentityChoice(getCwd()) : await projects.byId(projectId);
    if (project === false) throw new DirectoryStartupCanceled("Project startup canceled.");
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return project;
}

export async function openLocalPlanStore(projectId?: string) {
    return openPlanStore(await openLocalProject(projectId));
}

export async function inspectLocalPlanStore(projectId?: string) {
    if (projectId !== undefined) return openLocalPlanStore(projectId);
    try {
        const project = projects.inspect(getCwd());
        return project && openPlanStore(project);
    } catch (error) {
        if (!(error instanceof ProjectChoiceRequiredError)) throw error;
        return await openLocalPlanStore();
    }
}

export function parseStoreArgs(argv: string[], options: CliArgumentOptions = {}) {
    const boolean = [...(options.boolean ?? []), "help"];
    const parsed = parseArgs(argv, { ...options, boolean, alias: { h: "help" } });
    const allowed = new Set(["_", "h", ...boolean, ...(options.string ?? [])]);
    for (const key of Object.keys(parsed)) {
        if (!allowed.has(key)) throw new Error(`Unsupported flag: --${key}`);
    }
    return parsed;
}

export async function readAnswer(question: string): Promise<string | undefined> {
    const input = createInterface({ input: stdin });
    try {
        stdout.write(`${question} `);
        for await (const answer of input) return answer.trim().toLowerCase();
        return undefined;
    } finally {
        input.close();
    }
}
