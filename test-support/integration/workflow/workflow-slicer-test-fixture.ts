import { makeValidationProjectRoot } from "./validation-test-helpers.ts";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolParameters } from "@runwield/tools";
import { defineCommittedGitFixture } from "../../git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import type { PlanStatus } from "@runwield/plan-lifecycle";

interface SlicerSessionFixture {
    hostedSession: HostedSession;
    sessionManager: SessionManager;
}

export type SlicerFinalizeParams = ToolParameters<"slicer_finalize_decomposition">;

type ToolExecute = NonNullable<ToolDefinition["execute"]>;
type ToolExecutionContext = Parameters<ToolExecute>[4];
interface SlicerFinalizeDetails {
    status: string;
    children: string[];
    writeResults: Array<{ name: string }>;
    error: string;
}

interface SlicerFinalizeResult {
    content: Array<{ type: "text"; text: string }>;
    details: SlicerFinalizeDetails;
}

export function createSessionFixture(projectRoot: string, rootAgent = "architect"): SlicerSessionFixture {
    const sessionManager = SessionManager.inMemory(projectRoot);
    const hostedSession = new HostedSession({
        id: `workflow-slicer-${crypto.randomUUID()}`,
        cwd: projectRoot,
    });
    // Pi's concrete manager implements the HostedSession runtime contract.
    hostedSession.setRootSessionManager(sessionManager);
    hostedSession.setRootAgentName(rootAgent);
    return { hostedSession, sessionManager };
}

export async function saveEpic(projectRoot: string, status: PlanStatus = "approved"): Promise<string> {
    return await makeValidationProjectRoot(
        "epic-a",
        {
            classification: "PROJECT",
            complexity: "HIGH",
            summary: "Epic A",
            affectedPaths: ["src/epic.ts"],
            status,
            targetBranch: "feature-base",
        },
        "# Epic A",
        projectRoot,
    );
}

export async function executeFinalizeTool(
    tool: ToolDefinition,
    params: SlicerFinalizeParams,
): Promise<SlicerFinalizeResult> {
    return (await tool.execute(
        `slicer-finalize-${crypto.randomUUID()}`,
        params,
        new AbortController().signal,
        () => {},
        {} as ToolExecutionContext,
    )) as SlicerFinalizeResult;
}

export const checkoutFixture = defineCommittedGitFixture({ "README.md": "# Fixture\n" });

export function childDescriptor(title: string): NonNullable<SlicerFinalizeParams["children"]>[number] {
    return {
        title,
        order: 1,
        summary: title,
        affectedPaths: [],
        dependencies: [],
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
        content: `# ${title}`,
    };
}
