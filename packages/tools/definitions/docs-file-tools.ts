import { Type } from "typebox";

const docsPathGuideline =
    "The path must end with .md, .html, or .htm (case-insensitive). Other paths, such as .markdown, .mdx, .xhtml, .html.bak, .ts, and paths without an extension, are rejected.";

// Match the native write tool's schema so the adapter can forward these arguments directly.
const writeParameters = Type.Object({
    path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
    content: Type.String({ description: "Content to write to the file" }),
});

const singleEditParameters = Type.Object(
    {
        path: Type.String({ description: "Path to the file to edit (relative or absolute)." }),
        oldText: Type.String({
            description: "Exact text to replace. It must match one unique region in the file.",
        }),
        newText: Type.String({ description: "Replacement text for oldText." }),
    },
    { additionalProperties: false },
);

export const writeDocsDefinition = {
    name: "write_docs",
    label: "write_docs",
    description:
        "Create or overwrite a Markdown (.md) or HTML (.html, .htm) document. Rejects all other extensions before writing.",
    promptSnippet: "Create or overwrite Markdown or HTML documents",
    promptGuidelines: [
        "Use write_docs only for new documents or user-approved full rewrites",
        "Prefer Markdown unless the user asks for HTML or a one-page explainer or artifact",
        docsPathGuideline,
        "Prefer edit_docs for focused updates to an existing document",
    ],
    parameters: writeParameters,
} as const;

export const editDocsDefinition = {
    name: "edit_docs",
    label: "edit_docs",
    description:
        "Replace one exact text block in a Markdown (.md) or HTML (.html, .htm) document. Rejects all other extensions before editing.",
    promptSnippet: "Replace one exact text block in a Markdown or HTML document",
    promptGuidelines: [
        "Use edit_docs for focused updates to one document: path, oldText, newText",
        docsPathGuideline,
        "oldText must match exactly one location, including whitespace and newlines",
    ],
    parameters: singleEditParameters,
} as const;
