/** Plan document codecs used by the local Plan store. */
export {
    getKnownFrontMatterRevision,
    isCanonicalPlanStatus,
    normalizeNonNegativeInteger,
    normalizeOptionalBoolean,
    normalizeStringList,
    observePlanRevisions,
    stripSequencePrefix,
} from "./format/implementation.ts";

/** Convert a title into a filesystem-safe Plan name segment. */
export function slugifyPlanTitle(title: string): string {
    return String(title || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}
