import {
    type DeliveryReport,
    type DeliveryReportArtifact,
    deliveryRowArtifacts,
    formatScenarioTable,
} from "@runwield/workflow/delivery-report";

function artifactUrl(artifactId?: string, sessionId?: string) {
    return sessionId && artifactId
        ? `runwield-artifact://${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}`
        : undefined;
}

export function sessionArtifactLink(title: string, artifactId?: string, sessionId?: string): string {
    const url = artifactUrl(artifactId, sessionId);
    return url ? `\x1b]8;;${url}\x07${title} ↗\x1b]8;;\x07` : `${title} (reader unavailable)`;
}

function literal(text: string) {
    return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/[\\`*_~[\]<>!&:.]/g, "\\$&");
}

export function deliveryReportMarkdown(report: DeliveryReport, sessionId?: string): string {
    const link = (artifact: DeliveryReportArtifact, label = artifact.title) => {
        const url = artifactUrl(artifact.artifactId, sessionId);
        return url ? `[${literal(label)} ↗](<${url}>)` : `${literal(label)} (reader unavailable)`;
    };
    const plan = report.artifacts.find((artifact) => artifact.kind === "plan");
    const confirmation = report.artifacts.find((artifact) => artifact.title === "Merge confirmation");
    const commit = (hash?: string) =>
        hash && confirmation ? link(confirmation, hash) : literal(hash || "Unavailable");
    const facts = [
        `**Plan:** ${literal(report.planName)}${plan ? ` · ${link(plan, "Approved Plan")}` : ""}`,
        `**Checked candidate:** ${commit(report.checkedCommit)}`,
        `**Delivered commit:** ${commit(report.deliveredCommit)}`,
        `**Landing branch:** ${literal(report.targetBranch || "Not applicable / unavailable")}`,
    ];
    const rows = report.rows.map((row) => {
        const details = [
            literal(row.detail),
            ...deliveryRowArtifacts(report, row.label).map((artifact) => link(artifact)),
        ];
        return `**${literal(row.label)}:** ${literal(row.outcome)}  \n${details.filter(Boolean).join(" · ")}`;
    });
    return [
        `## ${literal(report.heading)}`,
        facts.join("  \n"),
        ...rows,
        ...(report.scenarios?.length ? [formatScenarioTable(report.scenarios, literal)] : []),
        `**Settings:** ${literal(report.settings)}`,
        ...(report.artifacts.some((artifact) => artifactUrl(artifact.artifactId, sessionId))
            ? ["Click an artifact link, or press Esc then Alt+] for Session artifacts."]
            : []),
    ].join("\n\n");
}
