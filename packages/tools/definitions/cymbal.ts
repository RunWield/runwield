import { Type, type Static, type TSchema } from "typebox";

export const MAX_CODE_BATCH_OPERATIONS = 5;

const codeBatchShowOperationSchema = Type.Object(
    {
        op: Type.Literal("show"),
        target: Type.String({ description: "Symbol name or file path (e.g. file.js:10-20) to show." }),
    },
    { additionalProperties: false },
);
const codeBatchOutlineOperationSchema = Type.Object(
    {
        op: Type.Literal("outline"),
        file: Type.String({ description: "File path to outline." }),
    },
    { additionalProperties: false },
);
const codeBatchOperationSchema = Type.Union([codeBatchShowOperationSchema, codeBatchOutlineOperationSchema]);
const codeBatchParametersSchema = Type.Object(
    {
        operations: Type.Array(codeBatchOperationSchema, {
            minItems: 1,
            maxItems: MAX_CODE_BATCH_OPERATIONS,
            description:
                "One to five known code show/outline reads. Results follow request order. Search is not supported.",
        }),
    },
    { additionalProperties: false },
);

export const CODE_TOOL_NAMESPACE = { name: "code", description: "Inspect indexed source with Cymbal." };
const codeTool = { codemodeExposure: "conditional", namespace: CODE_TOOL_NAMESPACE } as const;

const symbolFields = {
    name: Type.String(),
    kind: Type.String(),
    file: Type.String(),
    rel_path: Type.Optional(Type.String()),
    start_line: Type.Number(),
    end_line: Type.Number(),
    depth: Type.Optional(Type.Number()),
};
const symbol = Type.Object(symbolFields, { title: "CodeSymbol" });
const location = { file: Type.String(), rel_path: Type.Optional(Type.String()), line: Type.Number() };
const reference = Type.Object(
    { ...location, name: Type.String(), context: Type.Optional(Type.Array(Type.String())) },
    { title: "CodeReference" },
);
const implementation = Type.Object(
    {
        ...location,
        implementer: Type.String(),
        target: Type.String(),
        language: Type.String(),
        resolved: Type.Boolean(),
    },
    { title: "CodeImplementation" },
);
const source = Type.Object(
    {
        file: Type.String(),
        lines: Type.Array(Type.Object({ line: Type.Number(), content: Type.String() }, { title: "SourceLine" })),
        symbol: Type.Optional(symbol),
        also: Type.Optional(Type.Array(symbol)),
        match_count: Type.Optional(Type.Number()),
    },
    { title: "CodeSource" },
);
const arrayResult = <Item extends TSchema>(item: Item) => Type.Object({ results: Type.Array(item) });
const graphFields = { symbols: Type.Array(Type.String()), resolve_scope: Type.String() };
const graphEdge = { ...location, caller: Type.String(), depth: Type.Number() };
const nullable = <Schema extends TSchema>(schema: Schema) => Type.Union([schema, Type.Null()]);

export const codeSearchDefinition = {
    ...codeTool,
    outputSchema: arrayResult(
        Type.Union([symbol, Type.Object({ ...location, snippet: Type.String() }, { title: "CodeTextMatch" })]),
    ),
    name: "code_search",
    label: "Code Search",
    description:
        "Search for symbols in indexed code using Cymbal. Bare hyphenated names such as load-plan search file text. Use grep for general text, regex, path/glob filtering, context lines, configs, docs, and comments.",
    promptSnippet: "Search indexed code symbols with Cymbal (use grep for general text, configs, docs, and comments)",
    parameters: Type.Object({
        query: Type.String({ description: "Symbol name or bare hyphenated name (such as load-plan) to find." }),
    }),
} as const;
export const codeStructureDefinition = {
    ...codeTool,
    outputSchema: Type.Object({
        repo_root: Type.String(),
        files: Type.Number(),
        symbols: Type.Number(),
        languages: nullable(Type.Record(Type.String(), Type.Number())),
        entry_points: nullable(Type.Array(symbol)),
        top_by_refs: nullable(Type.Array(Type.Object({ ...symbolFields, count: Type.Number() }))),
        top_by_import_fan: nullable(
            Type.Array(Type.Object({ rel_path: Type.String(), language: Type.String(), count: Type.Number() })),
        ),
        top_packages: nullable(
            Type.Array(Type.Object({ path: Type.String(), symbols: Type.Number(), files: Type.Number() })),
        ),
    }),
    name: "code_structure",
    label: "Code Structure",
    description:
        "Show the structural shape of the indexed codebase (entry points, most referenced symbols, largest packages).",
    promptSnippet: "Show the structural shape of the codebase",
    parameters: Type.Object({}),
} as const;
export const codeImplsDefinition = {
    ...codeTool,
    outputSchema: arrayResult(implementation),
    name: "code_impls",
    label: "Code Impls",
    description:
        "Find local types that declare themselves as implementing, conforming to, or extending the given symbol name.",
    promptSnippet: "Find implementations or subclasses of a type",
    parameters: Type.Object({ symbol: Type.String({ description: "Symbol name" }) }),
} as const;
export const codeImportersDefinition = {
    ...codeTool,
    outputSchema: arrayResult(
        Type.Object(
            {
                file: Type.String(),
                rel_path: Type.Optional(Type.String()),
                import: Type.String(),
                depth: Type.Number(),
                parent: Type.Optional(Type.String()),
            },
            { title: "CodeImporter" },
        ),
    ),
    name: "code_importers",
    label: "Code Importers",
    description: "Find files that import a given file or package.",
    promptSnippet: "Find files that import a file or package",
    parameters: Type.Object({ target: Type.String({ description: "File path or package name" }) }),
} as const;
export const codeShowDefinition = {
    ...codeTool,
    outputSchema: source,
    name: "code_show",
    label: "Code Show",
    description: "Read source code of a specific symbol or file.",
    promptSnippet: "Read source code of a specific symbol or file",
    parameters: Type.Object({ target: Type.String({ description: "Symbol name or file path (e.g. file.js:10-20)" }) }),
} as const;
export const codeOutlineDefinition = {
    ...codeTool,
    outputSchema: arrayResult(symbol),
    name: "code_outline",
    label: "Code Outline",
    description: "Show symbols defined in a file.",
    promptSnippet: "Show symbols defined in a file",
    parameters: Type.Object({ file: Type.String({ description: "File path" }) }),
} as const;
export const codeBatchDefinition = {
    ...codeTool,
    outputSchema: Type.Object({
        operationCount: Type.Number(),
        truncated: Type.Boolean(),
        results: Type.Array(
            Type.Object(
                {
                    operation: codeBatchOperationSchema,
                    status: Type.Enum(["success", "error"]),
                    truncated: Type.Boolean(),
                    text: Type.String(),
                },
                { title: "CodeBatchItem" },
            ),
        ),
    }),
    name: "code_batch",
    label: "Code Batch",
    description:
        "Batch multiple known Cymbal show and outline reads in one call. Supports only show and outline; use code_search separately for discovery.",
    promptSnippet: "Batch multiple known code_show/code_outline reads; search is not supported",
    parameters: codeBatchParametersSchema,
} as const;
export const codeRefsDefinition = {
    ...codeTool,
    outputSchema: arrayResult(reference),
    name: "code_refs",
    label: "Code Refs",
    description: "Find references to a symbol.",
    promptSnippet: "Find references to a symbol across indexed files",
    parameters: Type.Object({ symbol: Type.String({ description: "Symbol name" }) }),
} as const;
export const codeImpactDefinition = {
    ...codeTool,
    outputSchema: Type.Object({
        ...graphFields,
        total_callers: Type.Number(),
        metrics: Type.Record(Type.String(), Type.Number()),
        truncated: Type.Boolean(),
        results: Type.Array(
            Type.Object({
                hit_symbols: Type.Array(Type.String()),
                row: Type.Object({
                    ...graphEdge,
                    symbol: Type.String(),
                    context: Type.Optional(Type.Array(Type.String())),
                }),
            }),
        ),
    }),
    name: "code_impact",
    label: "Code Impact",
    description: "Find the impact of changing a symbol.",
    promptSnippet: "Transitive impact analysis of a symbol",
    parameters: Type.Object({ symbol: Type.String({ description: "Symbol name" }) }),
} as const;
export const codeTraceDefinition = {
    ...codeTool,
    outputSchema: Type.Object({
        ...graphFields,
        edges: Type.Number(),
        truncated: Type.Boolean(),
        results: Type.Array(
            Type.Object({
                hit_symbols: Type.Array(Type.String()),
                row: Type.Object({ ...graphEdge, callee: Type.String() }),
            }),
        ),
    }),
    name: "code_trace",
    label: "Code Trace",
    description: "Trace relationships for a symbol.",
    promptSnippet: "Trace symbol relationships as a graph",
    parameters: Type.Object({ symbol: Type.String({ description: "Symbol name" }) }),
} as const;
export const codeInvestigateDefinition = {
    ...codeTool,
    outputSchema: Type.Object({
        ...graphFields,
        results: Type.Array(
            Type.Object({
                symbol: Type.String(),
                error: Type.Optional(Type.String()),
                result: Type.Optional(
                    Type.Object({
                        symbol,
                        source: Type.Optional(Type.String()),
                        investigate_kind: Type.String(),
                        members: Type.Optional(Type.Array(symbol)),
                        refs: Type.Optional(Type.Array(reference)),
                        implements: Type.Optional(Type.Array(implementation)),
                        implementors: Type.Optional(Type.Array(implementation)),
                    }),
                ),
            }),
        ),
    }),
    name: "code_investigate",
    label: "Code Investigate",
    description: "Investigate a symbol in depth.",
    promptSnippet: "Investigate a symbol in depth",
    parameters: Type.Object({ symbol: Type.String({ description: "Symbol name" }) }),
} as const;

export type CodeBatchOperation = Static<typeof codeBatchOperationSchema>;
export type CodeBatchParams = Static<typeof codeBatchParametersSchema>;
