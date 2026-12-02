import type { CreateProjectWorkRecord } from "../store.ts";

const creationFields = new Set<keyof CreateProjectWorkRecord>([
    "body",
    "status",
    "scope",
    "workKind",
    "origin",
    "completionMode",
    "createdAt",
    "tickets",
    "supersedes",
    "supersessionProposal",
    "provenance",
]);

export function validateWorkRecordCreation(input: CreateProjectWorkRecord): void {
    for (const field of Object.keys(input))
        if (!creationFields.has(field as keyof CreateProjectWorkRecord))
            throw new Error(`Work Record creation cannot set protected field: ${field}`);
    if (typeof input.body !== "string" || /^\s*\ufeff?---\s*\r?\n/.test(input.body))
        throw new Error("Work Record creation requires a Markdown body without front matter.");
    if (
        input.createdAt !== undefined &&
        (typeof input.createdAt !== "string" || Number.isNaN(Date.parse(input.createdAt)))
    )
        throw new Error("Work Record creation requires a valid createdAt timestamp.");
}
