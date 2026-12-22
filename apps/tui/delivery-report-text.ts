import {
    type DeliveryReport,
    type DeliveryReportArtifact,
    formatDeliveryReportText,
} from "@runwield/workflow/delivery-report";

export function deliveryReportText(report: DeliveryReport, sessionId?: string): string {
    const link = (artifact: DeliveryReportArtifact, label?: string) => {
        const title = label || (artifact.kind === "plan" ? "Approved Plan" : artifact.title);
        return sessionId && artifact.artifactId
            ? `\x1b]8;;runwield-artifact://${encodeURIComponent(sessionId)}/${encodeURIComponent(
                  artifact.artifactId,
              )}\x07${title} ↗\x1b]8;;\x07`
            : `${title} (reader unavailable)`;
    };
    const text = formatDeliveryReportText(report, link);
    return report.artifacts.length ? text + "\nClick an artifact link, or Esc then Alt+] for Session artifacts." : text;
}
