import type { WorkRecordFrontMatter } from "./documents.ts";

export function supersedeWorkRecord(attrs: WorkRecordFrontMatter, supersededBy: string): WorkRecordFrontMatter {
    if (typeof supersededBy !== "string" || !supersededBy.trim()) {
        throw new Error("supersededBy must be a non-blank string to supersede a Work Record.");
    }
    const id = supersededBy.trim();
    if (id.toLowerCase() === attrs.recordId.toLowerCase()) throw new Error("A Work Record cannot supersede itself.");
    if (attrs.supersededBy && attrs.supersededBy.toLowerCase() !== id.toLowerCase()) {
        throw new Error(`Work Record ${attrs.recordId} is already superseded by ${attrs.supersededBy}.`);
    }
    return {
        ...attrs,
        status: "superseded",
        supersededBy: attrs.supersededBy || id,
    };
}

export function approveWorkRecord(attrs: WorkRecordFrontMatter): WorkRecordFrontMatter {
    return { ...attrs, status: "approved" };
}
