/** Journal discovery, serialized authorization, bounded delivery, and public status. */
import {
    workflowMetrics,
    MeasurementProjectUnavailableError,
    type MetricsExportDestination,
    type MetricsDeliveryItem,
    type MetricsExportObservation,
    type MetricsExportPosition,
    type MetricsJournalRow,
} from "@runwield/workflow/metrics";
import {
    type InstalledMetricsExporter,
    metricsExporterStillApproved,
    resolveApprovedMetricsExporters,
} from "@runwield/workflow/metrics-exporters";
import { remotePersonalResourcesActive } from "../cmd/remote/personal-resources.ts";
import { isStandaloneExecutable } from "@runwield/resources/runtime-identity";
import {
    grantMatchesExporter,
    measurementProjectForExport,
    type MetricsExportDestinationGrant,
    type MetricsExportProjectStart,
    readMetricsExportGrants,
} from "./metrics-export-grants.ts";
import type { MetricsExportContext, MetricsExporterRequest } from "./metrics-exporter-worker.ts";

export const METRICS_EXPORT_INTERVAL_MS = 60_000;
export const METRICS_EXPORT_DEADLINE_MS = 30_000;
interface CycleOptions {
    signal?: AbortSignal;
    deadlineMs?: number;
}
interface WorkerResult {
    outcome?: string;
    retry?: string;
    code?: string;
    status?: string;
}

function code(value?: string): string | undefined {
    return value === undefined
        ? undefined
        : typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value)
          ? value
          : "unrecognized";
}
function workerScriptUrl(): URL {
    // The compiled entry URL is at the bundle root, and the worker retains its repository path.
    return new URL(
        isStandaloneExecutable()
            ? "./apps/cli/metrics-export/metrics-exporter-worker.ts"
            : "./metrics-exporter-worker.ts",
        import.meta.url,
    );
}

class ExportWorkerSlot {
    private worker: Worker | undefined;
    private entryPath = "";
    private disposed = false;

    acquire(entryPath: string): Worker {
        if (this.worker && this.entryPath === entryPath && !this.disposed) {
            const existing = this.worker;
            this.worker = undefined;
            this.entryPath = "";
            return existing;
        }
        if (this.worker) {
            this.discard(this.worker);
            this.worker = undefined;
            this.entryPath = "";
        }
        return new Worker(workerScriptUrl(), { type: "module" });
    }

    release(entryPath: string, worker: Worker): void {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        if (this.disposed || this.worker) {
            worker.terminate();
            return;
        }
        this.worker = worker;
        this.entryPath = entryPath;
    }

    discard(worker: Worker): void {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        worker.terminate();
    }

    terminate(): void {
        this.disposed = true;
        if (!this.worker) return;
        this.discard(this.worker);
        this.worker = undefined;
        this.entryPath = "";
    }
}

/** A pre-spawned worker has no authority until the locked dispatch hands it a request. */
export class PreparedMetricsExportRequest {
    private worker: Worker;
    private stop: () => void;
    private dispatched = false;
    private canceled = false;
    constructor(
        readonly exporter: InstalledMetricsExporter,
        readonly method: "deliver" | "confirm",
        readonly row: MetricsJournalRow,
        private observation: MetricsExportObservation,
        private signal?: AbortSignal,
        private workerSlot?: ExportWorkerSlot,
    ) {
        this.worker = workerSlot
            ? workerSlot.acquire(exporter.entryPath)
            : new Worker(workerScriptUrl(), { type: "module" });
        this.stop = () => {
            if (this.workerSlot) this.workerSlot.discard(this.worker);
            else this.worker.terminate();
        };
        this.worker.onerror = (event) => {
            event.preventDefault();
            this.cancel();
        };
        signal?.addEventListener("abort", this.cancel, { once: true });
        if (signal?.aborted) this.cancel();
    }
    cancel = () => {
        this.canceled = true;
        this.signal?.removeEventListener("abort", this.cancel);
        this.stop();
    };
    dispatch(context: MetricsExportContext): Promise<WorkerResult> {
        if (this.dispatched || this.canceled || this.signal?.aborted) {
            this.cancel();
            return Promise.resolve({ outcome: "uncertain", code: "shutdown" });
        }
        this.dispatched = true;
        return new Promise((resolve) => {
            let finished = false;
            const finish = (result: WorkerResult, reusable = false) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                this.signal?.removeEventListener("abort", this.cancel);
                if (reusable && this.workerSlot && !this.canceled && !this.signal?.aborted) {
                    this.workerSlot.release(this.exporter.entryPath, this.worker);
                } else {
                    this.canceled = true;
                    this.stop();
                }
                resolve(result);
            };
            this.stop = () => {
                if (this.workerSlot) this.workerSlot.discard(this.worker);
                else this.worker.terminate();
                if (!finished) finish({ outcome: "uncertain", code: "shutdown" });
            };
            const timer = setTimeout(
                () => finish({ outcome: "uncertain", code: "deadline" }),
                Math.max(0, context.deadline - Date.now()),
            );
            this.worker.onerror = (event) => {
                event.preventDefault();
                finish({ outcome: "uncertain", code: "worker_exit" });
            };
            this.worker.onmessageerror = () => finish({ outcome: "uncertain", code: "malformed_result" });
            this.worker.onmessage = ({ data }) => {
                const result: WorkerResult = data;
                if (
                    !result ||
                    typeof result !== "object" ||
                    (this.method === "deliver" &&
                        !(
                            result.outcome === "accepted" ||
                            result.outcome === "uncertain" ||
                            (result.outcome === "not_accepted" &&
                                ["retryable", "needs_correction", "permanent"].includes(result.retry ?? ""))
                        )) ||
                    (this.method === "confirm" &&
                        !["present", "not_found_yet", "mismatch", "unsupported"].includes(result.status ?? ""))
                ) {
                    finish({ outcome: "uncertain", code: "malformed_result" });
                } else {
                    const reusable =
                        this.method === "deliver"
                            ? result.outcome === "accepted" || result.outcome === "not_accepted"
                            : ["present", "not_found_yet", "mismatch", "unsupported"].includes(result.status ?? "");
                    finish(
                        {
                            outcome: result.outcome,
                            retry: result.retry,
                            code: code(result.code),
                            status: result.status,
                        },
                        reusable,
                    );
                }
            };
            const request: MetricsExporterRequest = {
                entryPath: this.exporter.entryPath,
                method: this.method,
                observation: this.observation,
                context,
            };
            try {
                this.worker.postMessage(request);
            } catch {
                finish({ outcome: "uncertain", code: "worker_exit" });
            }
        });
    }
}

interface DispatchOptions {
    prepared: PreparedMetricsExportRequest;
    destination: MetricsExportDestination;
    grant: MetricsExportDestinationGrant;
    project: MetricsExportProjectStart;
    path: string;
    position: MetricsExportPosition;
    historyEpoch: string;
    projectRef: string;
    journalRef: string;
    previous?: MetricsDeliveryItem;
    signal?: AbortSignal;
    deadlineMs?: number;
}
/** Caller holds configuration and journal locks. Never await pending until both locks are released. */
export function authorizeAndDispatchMetricsExport(options: DispatchOptions, epoch: string) {
    const { prepared, grant, project, path, position, previous } = options;
    const row = workflowMetrics.export.readRow(path, position, epoch);
    if (
        epoch !== options.historyEpoch ||
        options.signal?.aborted ||
        !metricsExporterStillApproved(prepared.exporter) ||
        !currentProject(grant, project) ||
        measurementProjectForExport(project)?.journalPath !== path ||
        !row ||
        row.eventId !== prepared.row.eventId ||
        row.historyEpoch !== prepared.row.historyEpoch
    ) {
        prepared.cancel();
        return null;
    }
    const credentials = workflowMetrics.export.readCredentials(grant.destinationId);
    const intent: MetricsDeliveryItem =
        prepared.method === "confirm" && previous
            ? { ...previous, confirming: true, confirmations: previous.confirmations + 1 }
            : {
                  eventId: row.eventId,
                  attemptId: crypto.randomUUID(),
                  grantId: grant.grantId,
                  projectRef: options.projectRef,
                  journalRef: options.journalRef,
                  historyEpoch: epoch,
                  offset: position.offset,
                  state: "sending",
                  at: new Date().toISOString(),
                  credentialsRevision: credentials.revision,
                  attempts: (previous?.attempts ?? 0) + 1,
                  confirmations: 0,
              };
    options.destination.appendDelivery(intent);
    const pending = prepared.dispatch({
        endpoint: grant.endpoint,
        externalProject: grant.externalProject,
        credentials: credentials.credentials,
        deadline: Date.now() + (options.deadlineMs ?? METRICS_EXPORT_DEADLINE_MS),
    });
    return { intent, pending };
}

/** Inventory can use asynchronous package APIs. Cancel it without holding authorization locks. */
async function findApprovedExporter(
    grant: MetricsExportDestinationGrant,
    signal?: AbortSignal,
): Promise<InstalledMetricsExporter | undefined> {
    if (signal?.aborted) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    const stopped = new Promise<undefined>((resolve) => {
        cancel = () => resolve(undefined);
        timer = setTimeout(cancel, 1000);
        signal?.addEventListener("abort", cancel, { once: true });
    });
    try {
        return await Promise.race([
            resolveApprovedMetricsExporters().then(
                (exporters) => exporters.find((e) => grantMatchesExporter(grant, e)),
                () => undefined,
            ),
            stopped,
        ]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
    }
}

function currentProject(
    grant: MetricsExportDestinationGrant,
    project: MetricsExportProjectStart,
): MetricsExportDestinationGrant | undefined {
    return readMetricsExportGrants().find(
        (g) =>
            g.destinationId === grant.destinationId &&
            g.grantId === grant.grantId &&
            g.projects.some(
                (p) =>
                    p.projectRoot === project.projectRoot &&
                    p.projectId === project.projectId &&
                    p.historyEpoch === project.historyEpoch &&
                    p.offset === project.offset,
            ),
    );
}
function shouldSend(item: MetricsDeliveryItem | undefined, revision: string): boolean {
    return (
        !item ||
        (item.state === "pending" && (item.nextAttemptAt ?? 0) <= Date.now()) ||
        (item.state === "rejected" && item.retry === "needs_correction" && item.credentialsRevision !== revision)
    );
}
function retainPending(item: MetricsDeliveryItem): boolean {
    return item.state === "pending" || (item.state === "rejected" && item.retry === "needs_correction");
}

export async function runMetricsExportCycle(options: CycleOptions = {}): Promise<void> {
    if (remotePersonalResourcesActive() || options.signal?.aborted) return;
    workflowMetrics.export.recoverDestinations();
    let grants: MetricsExportDestinationGrant[];
    try {
        grants = readMetricsExportGrants();
    } catch (error) {
        // Another process can hold the legacy adoption guard during discovery.
        // Leave consent and delivery positions intact for the next cycle.
        if (error instanceof MeasurementProjectUnavailableError) return;
        throw error;
    }
    if (!grants.length) return;
    const identity = await workflowMetrics.export.hostIdentity();
    for (const grant of grants) {
        if (options.signal?.aborted) break;
        const destination = workflowMetrics.export.tryOpenDestination(grant.destinationId);
        if (!destination) continue;
        const workerSlot = new ExportWorkerSlot();
        let exporterResolved = false;
        let cachedExporter: InstalledMetricsExporter | undefined;
        const getExporter = async () => {
            if (!exporterResolved) {
                cachedExporter = await findApprovedExporter(grant, options.signal);
                exporterResolved = true;
            }
            return cachedExporter;
        };
        try {
            destination.recover();
            for (const project of grant.projects) {
                if (options.signal?.aborted || !currentProject(grant, project)) break;
                const measurement = measurementProjectForExport(project);
                if (!measurement) continue;
                const path = measurement.journalPath;
                const projectRef = await workflowMetrics.export.reference(identity, "project", project.projectRoot);
                const journalRef = await workflowMetrics.export.reference(identity, "journal", path);
                const delivery = await destination.scanProject(
                    {
                        path,
                        projectRef,
                        grantId: grant.grantId,
                        historyEpoch: project.historyEpoch,
                        offset: project.offset,
                    },
                    options.signal,
                );
                for (const position of delivery.pending()) {
                    if (options.signal?.aborted) break;
                    const previous = delivery.delivery(position.eventId);
                    if (!shouldSend(previous, workflowMetrics.export.readCredentials(grant.destinationId).revision)) {
                        if (previous && !retainPending(previous)) {
                            delivery.acknowledge(position.eventId);
                        }
                        continue;
                    }
                    const exporter = await getExporter();
                    if (!exporter || options.signal?.aborted) continue;
                    const candidate = workflowMetrics.export.readRow(path, position, delivery.historyEpoch);
                    const observation = candidate
                        ? await workflowMetrics.export.buildObservation(candidate, project.projectRoot, identity)
                        : null;
                    if (!candidate || !observation) continue;
                    const prepared = new PreparedMetricsExportRequest(
                        exporter,
                        "deliver",
                        candidate,
                        observation,
                        options.signal,
                        workerSlot,
                    );
                    let authorized;
                    try {
                        // Lock order: send -> configuration -> journal. Dispatch is synchronous;
                        // only the returned object's pending field waits for network I/O.
                        authorized = await workflowMetrics.export.withConfigurationLock(
                            () =>
                                workflowMetrics.journal.withLock(
                                    path,
                                    (epoch) =>
                                        authorizeAndDispatchMetricsExport(
                                            {
                                                prepared,
                                                destination,
                                                grant,
                                                project,
                                                path,
                                                position,
                                                historyEpoch: delivery.historyEpoch,
                                                projectRef,
                                                journalRef,
                                                previous,
                                                ...options,
                                            },
                                            epoch,
                                        ),
                                    options.signal,
                                ),
                            options.signal,
                        );
                    } catch {
                        prepared.cancel();
                        throw new Error("Export authorization failed");
                    }
                    if (!authorized) continue;
                    const result = await authorized.pending;
                    const settlement: MetricsDeliveryItem = {
                        ...authorized.intent,
                        state:
                            result.outcome === "accepted"
                                ? "accepted"
                                : result.outcome === "not_accepted"
                                  ? result.retry === "retryable"
                                      ? "pending"
                                      : "rejected"
                                  : "unconfirmed",
                        code: code(result.code),
                        at: new Date().toISOString(),
                    };
                    if (result.outcome === "not_accepted") {
                        settlement.retry = result.retry as MetricsDeliveryItem["retry"];
                    }
                    if (settlement.state === "pending") {
                        settlement.nextAttemptAt =
                            Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(settlement.attempts - 1, 6));
                    }
                    destination.appendDelivery(settlement);
                    if (!retainPending(settlement)) {
                        delivery.acknowledge(position.eventId);
                    }
                }
                delivery.saveAcknowledgements();
                for (const item of delivery.deliveries()) {
                    if (options.signal?.aborted || !currentProject(grant, project)) break;
                    if (!["accepted", "unconfirmed"].includes(item.state) || item.confirmations >= 3) continue;
                    const exporter = await getExporter();
                    if (!exporter || options.signal?.aborted) continue;
                    const candidate = workflowMetrics.export.readRow(
                        path,
                        { offset: item.offset, eventId: item.eventId },
                        item.historyEpoch,
                    );
                    const observation = candidate
                        ? await workflowMetrics.export.buildObservation(candidate, project.projectRoot, identity)
                        : null;
                    if (!observation) continue;
                    const prepared = new PreparedMetricsExportRequest(
                        exporter,
                        "confirm",
                        candidate!,
                        observation,
                        options.signal,
                        workerSlot,
                    );
                    let authorized;
                    try {
                        authorized = await workflowMetrics.export.withConfigurationLock(
                            () =>
                                workflowMetrics.journal.withLock(
                                    path,
                                    (epoch) =>
                                        authorizeAndDispatchMetricsExport(
                                            {
                                                prepared,
                                                destination,
                                                grant,
                                                project,
                                                path,
                                                position: { offset: item.offset, eventId: item.eventId },
                                                historyEpoch: item.historyEpoch,
                                                projectRef,
                                                journalRef,
                                                previous: item,
                                                ...options,
                                            },
                                            epoch,
                                        ),
                                    options.signal,
                                ),
                            options.signal,
                        );
                    } catch {
                        prepared.cancel();
                        throw new Error("Export authorization failed");
                    }
                    if (!authorized) continue;
                    const result = await authorized.pending;
                    const confirmation: MetricsDeliveryItem = {
                        ...authorized.intent,
                        confirming: false,
                        state: result.status === "present" ? "confirmed" : item.state,
                        confirmations: result.status === "unsupported" ? 3 : authorized.intent.confirmations,
                    };
                    destination.appendDelivery(confirmation);
                }
            }
        } catch {
            /* Local collection and workflows do not depend on export storage or transport. */
        } finally {
            workerSlot.terminate();
            destination.close();
        }
    }
}

export function startMetricsExportScheduler(options: CycleOptions = {}): () => Promise<void> {
    if (remotePersonalResourcesActive()) return () => Promise.resolve();
    const controller = new AbortController();
    let running: Promise<void> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const cycle = () => {
        if (running || controller.signal.aborted) return;
        running = runMetricsExportCycle({ ...options, signal: controller.signal })
            .catch(() => {})
            .finally(() => {
                running = undefined;
            });
    };
    const abort = () => {
        clearInterval(timer);
        controller.abort();
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    cycle();
    if (!controller.signal.aborted) timer = setInterval(cycle, METRICS_EXPORT_INTERVAL_MS);
    return async () => {
        clearInterval(timer);
        options.signal?.removeEventListener("abort", abort);
        controller.abort();
        if (running) {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                running,
                new Promise<void>((resolve) => {
                    timeout = setTimeout(resolve, 2000);
                }),
            ]);
            clearTimeout(timeout);
        }
    };
}

export async function readMetricsExportStatus() {
    const grants = readMetricsExportGrants();
    if (!grants.length) return [];
    const identity = await workflowMetrics.export.hostIdentity();
    const exporters: InstalledMetricsExporter[] = await resolveApprovedMetricsExporters();
    const statuses = [];
    for (const grant of grants) {
        const counts = { pending: 0, accepted: 0, confirmed: 0, unconfirmed: 0, rejected: 0 };
        const destination = workflowMetrics.export.readDestination(grant.destinationId);
        const currentItems: MetricsDeliveryItem[] = [];
        const availableRoots: string[] = [];
        for (const project of grant.projects) {
            const measurement = measurementProjectForExport(project);
            if (!measurement) continue;
            const path = measurement.journalPath;
            availableRoots.push(measurement.root);
            const projectRef = await workflowMetrics.export.reference(identity, "project", project.projectRoot);
            const { pending, deliveries: items } = destination.inspectProject({
                path,
                projectRef,
                grantId: grant.grantId,
                historyEpoch: project.historyEpoch,
                offset: project.offset,
            });
            const credential = workflowMetrics.export.readCredentials(grant.destinationId);
            currentItems.push(...items);
            for (const item of items) {
                if (
                    item.state === "sending" ||
                    (item.state === "rejected" &&
                        item.retry === "needs_correction" &&
                        item.credentialsRevision !== credential.revision)
                )
                    counts.pending++;
                else counts[item.state]++;
            }
            counts.pending += pending.filter((p) => !items.some((item) => item.eventId === p.eventId)).length;
        }
        currentItems.sort((a, b) => a.at.localeCompare(b.at));
        statuses.push({
            destinationId: grant.destinationId,
            grantId: grant.grantId,
            endpoint: grant.endpoint,
            externalProject: grant.externalProject,
            projects: availableRoots,
            credentials: {
                configured:
                    Object.keys(workflowMetrics.export.readCredentials(grant.destinationId).credentials).length > 0,
            },
            exporterApproved: exporters.some((e) => grantMatchesExporter(grant, e)),
            counts,
            latestCodes: currentItems
                .slice(-10)
                .map((item) => code(item.code))
                .filter(Boolean),
            lastAttemptAt:
                currentItems
                    .map((item) => item.at)
                    .sort()
                    .at(-1) ?? null,
        });
    }
    return statuses;
}
