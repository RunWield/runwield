import {
    type DeliveryReport,
    type DeliveryReportArtifact,
    formatDeliveryReportText,
} from "@runwield/workflow/delivery-report";

export function sessionArtifactLink(title: string, artifactId?: string, sessionId?: string): string {
    return sessionId && artifactId
        ? `\x1b]8;;runwield-artifact://${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}\x07${title} ↗\x1b]8;;\x07`
        : `${title} (reader unavailable)`;
}

export function deliveryReportText(report: DeliveryReport, sessionId?: string): string {
    const link = (artifact: DeliveryReportArtifact, label?: string) =>
        sessionArtifactLink(
            label || (artifact.kind === "plan" ? "Approved Plan" : artifact.title),
            artifact.artifactId,
            sessionId,
        );
    const text = formatDeliveryReportText(report, link);
    return report.artifacts.length ? text + "\nClick an artifact link, or Esc then Alt+] for Session artifacts." : text;
}
