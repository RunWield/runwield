import { join } from "node:path";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { parseProjectId, type ProjectId } from "@runwield/projects";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import type { TriageOutcome } from "@runwield/tools";
import type { FactoryGitHubPublication, FactoryGitHubCommentReceipt } from "./factory-github-publication.ts";

export type { FactoryGitHubPublication, FactoryGitHubCommentReceipt } from "./factory-github-publication.ts";

/** A Factory request the worker cannot accept. */
export class FactoryRouterRequestError extends Error {}

/** Run one v1 Factory Router request on the bound worker. */
export type FactoryRouterExecutor = (request: JsonValue) => Promise<FactoryRouterResponse>;

/** Bind Factory execution to the worker's configured Project ID and working directory. */
export function bindFactoryRouter(): FactoryRouterExecutor | undefined {
    const projectId = parseProjectId(process.env.WLD_FACTORY_PROJECT_ID);
    if (!projectId) return undefined;
    const cwd = getCwd();
    const directory = join(getHomeDir(), ".wld", "factory");
    return async (input) => {
        const { executeFactoryRouter } = await import("./factory-router.ts");
        return await executeFactoryRouter(input, { projectId, cwd, directory });
    };
}

/** The v1 inputs retained for Factory Router receipt replay. */
export type FactoryRouterRequest = {
    version: 1;
    operationId: string;
    projectId: ProjectId;
    loop: "router";
    cwd: string;
    input: { prompt: string };
    model?: string;
    publication?: FactoryGitHubPublication;
};

/** The typed result and optional publication receipt sent to the Factory worker client. */
export interface FactoryRouterResponse {
    version: 1;
    operationId: string;
    projectId: ProjectId;
    loop: "router";
    phase: "Completed";
    result: TriageOutcome;
    publication?: FactoryGitHubCommentReceipt;
}
