/** Browser-safe delivery evidence data and presentation values. */
import type { ArtifactKind } from "@runwield/resources/artifact-kind";
import type { ScenarioEvidenceRow } from "./scenario-evidence.ts";
export interface DeliveryReportArtifact {
    title: string;
    kind: ArtifactKind;
    path: string;
    artifactId?: string;
}
export interface DeliveryReportRow {
    label: string;
    outcome: string;
    detail: string;
    tone: "success" | "warning" | "neutral";
}
export interface DeliveryReport {
    version: 1;
    planName: string;
    planId?: string;
    heading: string;
    checkedCommit?: string;
    deliveredCommit?: string;
    targetBranch?: string;
    rows: DeliveryReportRow[];
    scenarios?: ScenarioEvidenceRow[];
    artifacts: DeliveryReportArtifact[];
    settings: string;
    workRecordFailed: boolean;
}
export function singleLine(value: string): string {
    return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
}

export function formatScenarioMatch(match: ScenarioEvidenceRow["matches"][number]): string {
    if (typeof match === "string") return singleLine(match);
    const name = match.className ? `${match.className}: ${match.name}` : match.name;
    return `${singleLine(name)} (${match.status})`;
}

export function deliveryRowArtifacts(report: DeliveryReport, label: string): DeliveryReportArtifact[] {
    const titles: Record<string, string[]> = {
        "Mechanical tests / CI": ["Test results"],
        "AI Code Review": ["Reviewer findings"],
        "Code Review": ["Review decisions", "Human decisions"],
        // Saved delivery reports retain their original row labels.
        "Human code review": ["Review decisions", "Human decisions"],
        "Semantic AI review": ["Reviewer findings"],
        Merge: ["Merge confirmation", "Delivery Report"],
        "Work Record": ["Work Record"],
    };
    return report.artifacts.filter((artifact) => titles[label]?.includes(artifact.title));
}
