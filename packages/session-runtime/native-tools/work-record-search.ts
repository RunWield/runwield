import { workRecordIndex } from "@runwield/plans/work-record-index";
/** Agent Custom Tool for canonical Work Record search. */

import { toolRegistry } from "@runwield/tools";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { formatWorkRecordSearchResults } from "@runwield/plans/work-record-result-format";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";

const definition = toolRegistry.get("work_record_search").definition;

interface WorkRecordSearchToolOptions {
    cwd: string;
    accessMode?: "current" | "all";
    mnemotecaPort: WorkRecordMnemotecaPort;
}

type SearchResult = Awaited<ReturnType<typeof workRecordIndex.search>>;

interface WorkRecordSearchDetails {
    accessMode: "current" | "all";
    records: SearchResult["records"];
    staleRecordIds: string[];
    bootstrapped: boolean;
}

type WorkRecordSearchResult = AgentToolResult<WorkRecordSearchDetails> & { isError?: boolean };

export function createWorkRecordSearchTool(opts: WorkRecordSearchToolOptions) {
    const accessMode = opts.accessMode || "current";
    const mnemotecaPort = opts.mnemotecaPort;
    return defineTool<typeof definition.parameters, WorkRecordSearchDetails>({
        ...definition,

        async execute(_toolCallId, params): Promise<WorkRecordSearchResult> {
            try {
                const result = await workRecordIndex.search(opts.cwd, params.query, { accessMode, mnemotecaPort });
                return {
                    content: [{ type: "text" as const, text: formatWorkRecordSearchResults(result) }],
                    details: {
                        accessMode,
                        records: result.records,
                        staleRecordIds: result.staleRecordIds,
                        bootstrapped: result.bootstrapped,
                    },
                };
            } catch (caught) {
                const message = caught instanceof Error ? caught.message : String(caught);
                return {
                    content: [{ type: "text" as const, text: message }],
                    details: { accessMode, records: [], staleRecordIds: [], bootstrapped: false },
                    isError: true,
                };
            }
        },
    });
}
