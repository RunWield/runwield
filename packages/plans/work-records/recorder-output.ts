import { isWorkRecordId, type GeneratedWorkRecordSections, type WorkRecordSupersessionCandidate } from "./documents.ts";

function optionalTrimmedString<Value>(value: Value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeSupersessionProposals<Value>(value: Value): WorkRecordSupersessionCandidate[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error("Recorder supersessionProposals must be an array.");
    const candidates = [];
    const seen = new Set();
    for (const item of value) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error("Each Recorder supersession proposal must be an object.");
        }
        const recordId = optionalTrimmedString(item.recordId);
        const reason = optionalTrimmedString(item.reason);
        if (!recordId || !isWorkRecordId(recordId)) {
            throw new Error("Recorder supersession proposal recordId must be a valid UUID.");
        }
        if (!reason) throw new Error("Recorder supersession proposal reason must be non-blank.");
        const identity = recordId.toLowerCase();
        if (seen.has(identity)) continue;
        seen.add(identity);
        candidates.push({ recordId, reason });
    }
    return candidates.length ? candidates : undefined;
}

// Recorder submissions cross the model boundary and need runtime shape checks.
export function normalizeRecorderOutput<Value>(value: Value): GeneratedWorkRecordSections {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Recorder output must be a JSON object.");
    }
    for (const [key, field] of Object.entries(value)) {
        if (
            ![
                "title",
                "summary",
                "deviationsFromPlan",
                "deferredWork",
                "outOfScope",
                "futurePlanningNotes",
                "supersessionProposals",
            ].includes(key)
        ) {
            throw new Error(`Recorder output field is not supported: ${key}.`);
        }
        if (key !== "supersessionProposals" && typeof field !== "string") {
            throw new Error(`Recorder output ${key} must be text.`);
        }
    }
    const title = optionalTrimmedString("title" in value ? value.title : undefined);
    const summary = optionalTrimmedString("summary" in value ? value.summary : undefined);
    if (!title) throw new Error("Recorder output requires a non-empty title.");
    if (!summary) throw new Error("Recorder output requires a non-empty summary.");
    const supersessionProposals = normalizeSupersessionProposals(
        "supersessionProposals" in value ? value.supersessionProposals : undefined,
    );
    const outOfScope = optionalTrimmedString("outOfScope" in value ? value.outOfScope : undefined);
    const futurePlanningNotes = optionalTrimmedString(
        "futurePlanningNotes" in value ? value.futurePlanningNotes : undefined,
    );
    return {
        title,
        summary,
        ...(outOfScope ? { outOfScope } : {}),
        ...(futurePlanningNotes ? { futurePlanningNotes } : {}),
        ...(supersessionProposals ? { supersessionProposals } : {}),
    };
}

function parseRecorderJson(text: string) {
    try {
        return JSON.parse(text);
    } catch {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
        if (fenced) return JSON.parse(fenced);
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
        throw new Error("Recorder output must be structured JSON.");
    }
}

export function parseRecorderSections(text: string): GeneratedWorkRecordSections {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Recorder returned no structured output.");
    return normalizeRecorderOutput(parseRecorderJson(trimmed));
}
