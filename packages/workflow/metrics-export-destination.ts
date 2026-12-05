import type { NativeFileLock } from "@runwield/resources/fs";
import {
    readMetricsExportCursors,
    scanMetricsExportProject,
    writeMetricsExportCursors,
    type MetricsExportCursors,
    type MetricsExportCursorStart,
    type MetricsExportPosition,
    type MetricsExportProjectCursor,
} from "./metrics-export-cursor.ts";
import {
    appendMetricsExportLedger,
    metricsExportLedgerKey,
    readMetricsExportLedger,
    recoverMetricsExportLedger,
    type MetricsDeliveryItem,
} from "./metrics-export-ledger.ts";
import { tryMetricsExportSendLock } from "./metrics-export-storage.ts";
import { resolveCollectionEpoch, withWorkflowMetricJournalLock } from "./metrics-journal.ts";

/** Journal and consent boundary from which to discover one Project's candidates. */
export interface MetricsExportProjectSource extends MetricsExportCursorStart {
    path: string;
    projectRef: string;
}

function projectDeliveries(
    ledger: ReadonlyMap<string, MetricsDeliveryItem>,
    source: MetricsExportProjectSource,
    epoch: string,
): MetricsDeliveryItem[] {
    return [...ledger.values()]
        .filter(
            (item) =>
                item.grantId === source.grantId &&
                item.projectRef === source.projectRef &&
                item.historyEpoch === epoch &&
                (epoch !== source.historyEpoch || item.offset >= source.offset),
        )
        .map((item) => ({ ...item }));
}

/** Project candidates and delivery facts observed without a cursor write. */
export interface MetricsExportProjectSnapshot {
    pending: readonly MetricsExportPosition[];
    deliveries: readonly MetricsDeliveryItem[];
}

/** Read-only view of a destination's saved cursor and delivery ledger. */
export interface MetricsExportDestinationSnapshot {
    /** Project journal rows observed from the loaded cursor and consent boundary. */
    inspectProject(source: MetricsExportProjectSource): MetricsExportProjectSnapshot;
}

/** Load saved cursors and delivery items without taking the send lock or advancing positions. */
export function readMetricsExportDestination(destinationId: string): MetricsExportDestinationSnapshot {
    const ledger = readMetricsExportLedger(destinationId);
    const cursors = readMetricsExportCursors(destinationId);
    return {
        inspectProject(source: MetricsExportProjectSource) {
            const epoch = resolveCollectionEpoch(source.path).historyEpoch;
            const cursor = scanMetricsExportProject(source.path, source, cursors[source.projectRef], epoch);
            return { pending: cursor.pending, deliveries: projectDeliveries(ledger, source, epoch) };
        },
    };
}

/** A destination's send lock guards its working cursor and delivery ledger. */
export class MetricsExportDestination {
    #closed = false;
    #ledger?: Map<string, MetricsDeliveryItem>;
    #cursors?: MetricsExportCursors;

    private constructor(
        private readonly destinationId: string,
        private readonly lock: NativeFileLock,
    ) {}

    /** Attempt exclusive send ownership without waiting. */
    static tryOpen(destinationId: string): MetricsExportDestination | null {
        const lock = tryMetricsExportSendLock(destinationId);
        return lock ? new MetricsExportDestination(destinationId, lock) : null;
    }

    /** Release the send lock and invalidate write handles. */
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.lock.close();
    }

    #requireOpen(): void {
        if (this.#closed) throw new Error("Metrics export destination is closed");
    }

    /** Reconcile attempts after process loss and reload the saved cursor. */
    recover(): void {
        this.#requireOpen();
        this.#cursors = undefined;
        this.#ledger = undefined;
        this.#ledger = recoverMetricsExportLedger(this.destinationId);
        this.#cursors = readMetricsExportCursors(this.destinationId);
    }

    #getLedger(): Map<string, MetricsDeliveryItem> {
        this.#requireOpen();
        return (this.#ledger ??= readMetricsExportLedger(this.destinationId));
    }

    /** Append and sync a delivery transition before making it visible to this handle. */
    appendDelivery(item: MetricsDeliveryItem): void {
        const ledger = this.#getLedger();
        appendMetricsExportLedger(this.destinationId, item);
        ledger.set(metricsExportLedgerKey(item.projectRef, item.historyEpoch, item.eventId), { ...item });
    }

    /** Discover and save positions from the guarded journal before authorizing any send. */
    async scanProject(project: MetricsExportProjectSource, signal?: AbortSignal): Promise<MetricsExportProject> {
        this.#requireOpen();
        const source = { ...project };
        const cursors = (this.#cursors ??= readMetricsExportCursors(this.destinationId));
        const previous = cursors[source.projectRef];
        const requireCurrent = (expected: MetricsExportProjectCursor | undefined) => {
            this.#requireOpen();
            if (this.#cursors !== cursors || cursors[source.projectRef] !== expected) {
                throw new Error("Metrics export project has been rescanned");
            }
        };
        const cursor = await withWorkflowMetricJournalLock(
            source.path,
            (epoch) => {
                requireCurrent(previous);
                return scanMetricsExportProject(source.path, source, previous, epoch);
            },
            signal,
        );
        requireCurrent(previous);
        cursors[source.projectRef] = cursor;
        writeMetricsExportCursors(this.destinationId, cursors);
        const ledger = this.#getLedger();
        return new MetricsExportProject(
            source,
            cursor,
            ledger,
            () => requireCurrent(cursor),
            () => writeMetricsExportCursors(this.destinationId, cursors),
        );
    }
}

/** Working position and delivery view for the current scan of one Project. */
export class MetricsExportProject {
    constructor(
        private readonly source: MetricsExportProjectSource,
        private readonly cursor: MetricsExportProjectCursor,
        private readonly ledger: ReadonlyMap<string, MetricsDeliveryItem>,
        private readonly requireCurrent: () => void,
        private readonly save: () => void,
    ) {}

    /** History identity observed under the journal lock. */
    get historyEpoch(): string {
        return this.cursor.historyEpoch;
    }

    /** Snapshot of positions still pending in this scan. */
    pending(): readonly MetricsExportPosition[] {
        return this.cursor.pending.map((position) => ({ ...position }));
    }

    /** Latest delivery fact for an event in the scanned history. */
    delivery(eventId: string): MetricsDeliveryItem | undefined {
        const item = this.ledger.get(metricsExportLedgerKey(this.source.projectRef, this.historyEpoch, eventId));
        return item && { ...item };
    }

    /** Latest delivery facts within this Project and grant boundary. */
    deliveries(): readonly MetricsDeliveryItem[] {
        return projectDeliveries(this.ledger, this.source, this.historyEpoch);
    }

    /** Remove a pending event from this scan's working cursor. */
    acknowledge(eventId: string): void {
        this.requireCurrent();
        this.cursor.pending = this.cursor.pending.filter((position) => position.eventId !== eventId);
    }

    /** Save completed acknowledgements before moving on to confirmations. */
    saveAcknowledgements(): void {
        this.requireCurrent();
        this.save();
    }
}
