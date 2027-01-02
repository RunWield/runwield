/** Kinds supported by stored artifact links in Sessions and delivery reports. */
export const ARTIFACT_KINDS = ["plan", "prd", "adr", "work-record", "epic-artifact", "report", "prototype"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export function isArtifactKind(value: string): value is ArtifactKind {
    return ARTIFACT_KINDS.some((kind) => kind === value);
}
