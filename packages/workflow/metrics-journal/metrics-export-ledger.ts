import { readFileSync, truncateSync } from "node:fs";
/** Durable delivery fences, not a payload queue. */
import { join } from "node:path";
import {
    exportDestinationDirectory,
    listMetricsExportDestinations,
    readStoredMetricsExportHostIdentity,
    tryMetricsExportSendLock,
    writeExportFile,
} from "./metrics-export-storage.ts";
import { metricsExportReference } from "./metrics-export-record.ts";

export type MetricsDeliveryState = "sending" | "pending" | "accepted" | "confirmed" | "unconfirmed" | "rejected";
export interface MetricsDeliveryItem {
    eventId: string;
    attemptId: string;
    grantId: string;
    projectRef: string;
    journalRef: string;
    historyEpoch: string;
    offset: number;
    state: MetricsDeliveryState;
    at: string;
    code?: string;
    retry?: "retryable" | "needs_correction" | "permanent";
    credentialsRevision: string;
    attempts: number;
    nextAttemptAt?: number;
    confirmations: number;
    confirming?: boolean;
}

export function metricsExportLedgerKey(projectRef: string, historyEpoch: string, eventId: string): string {
    return `${projectRef}:${historyEpoch}:${eventId}`;
}

export function readMetricsExportLedger(destinationId: string): Map<string, MetricsDeliveryItem> {
    const items = new Map<string, MetricsDeliveryItem>();
    let text;
    try {
        text = readFileSync(join(exportDestinationDirectory(destinationId), "ledger.jsonl"), "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return items;
        throw error;
    }
    for (const line of text.split("\n").slice(0, -1)) {
        const item: MetricsDeliveryItem = JSON.parse(line);
        items.set(metricsExportLedgerKey(item.projectRef, item.historyEpoch, item.eventId), item);
    }
    return items;
}

export function appendMetricsExportLedger(destinationId: string, item: MetricsDeliveryItem): void {
    const path = join(exportDestinationDirectory(destinationId), "ledger.jsonl");
    // A crash may leave only the final append incomplete. Keep all preceding fences.
    try {
        const bytes = readFileSync(path);
        const end = bytes.lastIndexOf(10) + 1;
        if (end !== bytes.length) truncateSync(path, end);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    writeExportFile(path, JSON.stringify(item) + "\n", true);
}

export async function metricsDeliveryInFlightForJournal(projectRoot: string): Promise<boolean> {
    const identity = readStoredMetricsExportHostIdentity();
    if (identity === undefined) return false;
    const reference = await metricsExportReference(identity, "project", projectRoot);
    return listMetricsExportDestinations().some((destinationId) => {
        const hasAttempt = [...readMetricsExportLedger(destinationId).values()].some(
            (item) => item.projectRef === reference && (item.state === "sending" || item.confirming === true),
        );
        return hasAttempt && destinationHasLiveSender(destinationId);
    });
}

function destinationHasLiveSender(destinationId: string): boolean {
    // Try-only: this is safe while clear holds the journal lock or revoke holds the configuration lock.
    const lock = tryMetricsExportSendLock(destinationId);
    if (!lock) return true;
    lock.close();
    return false;
}

export function metricsDeliveryInFlight(destinationId: string): boolean {
    return (
        [...readMetricsExportLedger(destinationId).values()].some(
            (item) => item.state === "sending" || item.confirming === true,
        ) && destinationHasLiveSender(destinationId)
    );
}

export function recoverMetricsExportLedger(destinationId: string) {
    const ledger = readMetricsExportLedger(destinationId);
    for (const [key, item] of ledger) {
        if (item.state !== "sending" && !item.confirming) continue;
        const lost: MetricsDeliveryItem =
            item.state === "sending"
                ? {
                      ...item,
                      state: "unconfirmed",
                      code: "process_lost",
                      at: new Date().toISOString(),
                  }
                : { ...item, confirming: false };
        appendMetricsExportLedger(destinationId, lost);
        ledger.set(key, lost);
    }
    return ledger;
}
export function recoverMetricsExportDestinations(): void {
    for (const destinationId of listMetricsExportDestinations()) {
        const lock = tryMetricsExportSendLock(destinationId);
        if (!lock) continue;
        try {
            recoverMetricsExportLedger(destinationId);
        } finally {
            lock.close();
        }
    }
}
