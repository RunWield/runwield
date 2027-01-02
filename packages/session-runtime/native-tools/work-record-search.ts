import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { openPlanStore, workRecordSummary, type WorkRecord } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";

const definition = toolRegistry.get("work_record_search").definition;

interface WorkRecordSearchToolOptions {
    cwd: string;
    accessMode?: "current" | "all";
}

type WorkRecordMatch = Pick<WorkRecord, "id" | "name" | "archived" | "supersededBy" | "planIds" | "completionMode"> & {
    summary: string;
};

interface WorkRecordSearchDetails {
    accessMode: "current" | "all";
    records: WorkRecordMatch[];
}

type WorkRecordSearchResult = AgentToolResult<WorkRecordSearchDetails> & { isError?: boolean };

export function createWorkRecordSearchTool({ cwd, accessMode = "current" }: WorkRecordSearchToolOptions) {
    return defineTool<typeof definition.parameters, WorkRecordSearchDetails>({
        ...definition,
        async execute(_toolCallId, { query }): Promise<WorkRecordSearchResult> {
            try {
                const text = query.trim();
                if (!text) throw new Error("Enter a Work Record search query.");
                const project = projects.inspect(cwd);
                const matches = project
                    ? await openPlanStore(project).workRecords.search(text, accessMode === "all")
                    : [];
                const records = matches.map(({ id, name, archived, supersededBy, planIds, completionMode, body }) => ({
                    id,
                    name,
                    archived,
                    supersededBy,
                    planIds,
                    completionMode,
                    summary: workRecordSummary(body),
                }));
                const lines = records.map(
                    ({ name, id, archived, supersededBy, completionMode, planIds, summary }) =>
                        `- ${name} (${id})${archived ? " [archived]" : ""}${supersededBy ? ` [superseded by ${supersededBy}]` : ""}` +
                        (completionMode ? `\n  completionMode: ${completionMode}` : "") +
                        `\n  sourcePlans: ${planIds.join(", ") || "none"}\n  Summary:\n${summary.replace(/^/gm, "    ")}`,
                );
                return {
                    content: [{ type: "text", text: lines.join("\n") || "No matching Work Records found." }],
                    details: { accessMode, records },
                };
            } catch (error) {
                return {
                    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                    details: { accessMode, records: [] },
                    isError: true,
                };
            }
        },
    });
}
