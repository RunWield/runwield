import type { Static } from "typebox";
import { Check } from "typebox/value";
import { workRecordCompletedDefinition } from "./definitions/work-record-completed.ts";

type WorkRecordCompletedParameters = Static<typeof workRecordCompletedDefinition.parameters>;

/** Validate the tool schema and required text without modifying the submitted sections. */
export function validateWorkRecordSections(sections: WorkRecordCompletedParameters): string | null {
    if (!Check(workRecordCompletedDefinition.parameters, sections)) {
        return "Provide only the fields defined by work_record_completed, using their declared types.";
    }
    return sections.title.trim() && sections.summary.trim() ? null : "Provide a non-empty title and summary.";
}
