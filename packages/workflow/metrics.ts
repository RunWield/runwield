import { captureWorkflowOutcome, recordOperationalRecoveryMetric } from "./outcome-observations.ts";
import { recordSlashCommandObservation, trackSlashCommand } from "./command-observations.ts";
import {
    appendWorkflowMetric,
    captureMetricsExportJournalStart,
    clearWorkflowMetricJournal,
    hasWorkflowMetricsEnablementOverride,
    isWorkflowMetricsEnabled,
    readWorkflowMetricLegacyAdoption,
    readWorkflowMetricLegacySource,
    readWorkflowMetricReportEpoch,
    resolveCollectionEpoch,
    setWorkflowMetricsRecording,
    withWorkflowMetricJournalLock,
    admitMeasurementProject,
    getWorkflowMetricsCapturePath,
    getWorkflowMetricsFilePath,
    hashMetricCwd,
    inspectMeasurementProject,
    buildMetricsExportObservation,
    isExportableMetric,
    metricsExportReference,
    normalizeObservedTime,
    metricsDeliveryInFlight,
    metricsDeliveryInFlightForJournal,
    readMetricsExportLedger,
    recoverMetricsExportDestinations,
    type MetricsDeliveryItem,
    clearMetricsExportCredentials,
    readMetricsExportCredentials,
    readMetricsExportHostIdentity,
    setMetricsExportCredentials,
    withExportConfigurationLock,
    drainWorkflowMetrics,
    readLegacyWorkflowMetric,
    recordWorkflowMetric,
    recordWorkflowOutcome,
    recordWorkflowOutcomeWithAttempt,
    workflowOutcomeEventId,
} from "@runwield/workflow-metrics-journal/workflow";

import { readMetricsExportRow } from "./metrics-export-cursor.ts";

import { MetricsExportDestination, readMetricsExportDestination } from "./metrics-export-destination.ts";

/** Native owner of Project journals and local metrics export bookkeeping. */
export const workflowMetrics = {
    commands: {
        /** Create an invocation handle. The host signals start, dispatch, and settlement. */
        track: trackSlashCommand,
        /** Record an individual command phase reported by a host that keeps its own timing. */
        record: recordSlashCommandObservation,
    },
    recording: {
        /** Sanitize and queue a Project observation under the effective recording consent. */
        record: recordWorkflowMetric,
        /** Wait for process-local queued writes up to the deadline. */
        drain: drainWorkflowMetrics,
        /** Read permitted reporting fields from a legacy journal row. */
        readLegacy: readLegacyWorkflowMetric,
    },
    outcomes: {
        /** Capture an outcome using committed Session evidence or the retained checkout attempt. */
        capture: captureWorkflowOutcome,
        /** Record a validation recovery decision against the active attempt. */
        recordOperationalRecovery: recordOperationalRecoveryMetric,
        /** Record outcome facts and any already resolved Plan or Session attribution. */
        record: recordWorkflowOutcome,
        /** Without a Session segment, resolve missing Plan attribution from the recorded attempt. */
        recordWithAttempt: recordWorkflowOutcomeWithAttempt,
        /** Derive the stable journal identity for a committed operation. */
        eventId: workflowOutcomeEventId,
    },
    projects: {
        /** Admit a checkout and find its Project journal. */
        admit: admitMeasurementProject,
        /** Inspect an admitted checkout and its journal without admitting a new Project. */
        inspect: inspectMeasurementProject,
        /** Find the journal path available to a recorder before its first write. */
        capturePath: getWorkflowMetricsCapturePath,
        /** Resolve the journal path, admitting the checkout when required. */
        journalPath: getWorkflowMetricsFilePath,
        /** Hash a checkout root for local record compatibility. */
        hashRoot: hashMetricCwd,
    },
    journal: {
        /** Append a sanitized observation under the captured consent and history epochs. */
        append: appendWorkflowMetric,
        /** Capture the locked history and byte offset for a new export grant. */
        captureExportStart: captureMetricsExportJournalStart,
        /** Clear a Project history and report delivery already in flight. */
        clear: clearWorkflowMetricJournal,
        /** Read opt-in recording from a scalar or layered setting. */
        isEnabled: isWorkflowMetricsEnabled,
        /** Check whether the Project specified its own recording consent. */
        hasEnablementOverride: hasWorkflowMetricsEnablementOverride,
        /** Read retained proof of legacy journal adoption. */
        legacyAdoption: readWorkflowMetricLegacyAdoption,
        /** Read the original boundary of a renamed journal. */
        legacySource: readWorkflowMetricLegacySource,
        /** Resolve current collection and history epochs for capture and retry. */
        resolveEpoch: resolveCollectionEpoch,
        /** Read the saved history epoch and withhold it while a clear is pending. */
        readReportEpoch: readWorkflowMetricReportEpoch,
        /** Save recording consent and a global boundary for queued work. */
        setRecording: setWorkflowMetricsRecording,
        /** Run bounded local work against a stable history epoch. */
        withLock: withWorkflowMetricJournalLock,
    },
    export: {
        /** Normalize an observed ISO instant to UTC. */
        normalizeObservedTime,
        /** Project an eligible row onto the contract-1 field allowlist. */
        buildObservation: buildMetricsExportObservation,
        /** Check whether the journal row is eligible for export. */
        isExportable: isExportableMetric,
        /** Derive a host-local pseudonymous reference. */
        reference: metricsExportReference,
        /** Find a record by byte position, event identity, and history epoch. */
        readRow: readMetricsExportRow,
        /** Recover abandoned sends on destinations without a live sender. */
        recoverDestinations: recoverMetricsExportDestinations,
        /** Try to acquire the exclusive destination send handle. */
        tryOpenDestination: MetricsExportDestination.tryOpen,
        /** Read a passive snapshot of destination state. */
        readDestination: readMetricsExportDestination,
        /** Read the latest delivery facts across the destination. */
        readDeliveries: (destinationId: string): readonly MetricsDeliveryItem[] => [
            ...readMetricsExportLedger(destinationId).values(),
        ],
        /** Check whether a live sender holds a delivery for a destination. */
        deliveryInFlight: metricsDeliveryInFlight,
        /** Check whether a live sender holds a delivery for a Project. */
        projectDeliveryInFlight: metricsDeliveryInFlightForJournal,
        /** Load or create the local reference identity. */
        hostIdentity: readMetricsExportHostIdentity,
        /** Read transport credentials and their current revision. */
        readCredentials: readMetricsExportCredentials,
        /** Replace transport credentials and create a new revision. */
        setCredentials: setMetricsExportCredentials,
        /** Clear transport credentials and create a new revision. */
        clearCredentials: clearMetricsExportCredentials,
        /** Serialize configuration changes and final export authorization. */
        withConfigurationLock: withExportConfigurationLock,
    },
} as const;

export {
    type ContextSnapshotUsageState,
    type AttemptWorkflowOutcome,
    type WorkflowOutcome,
    type MetricsDeliveryItem,
    type JournalAppendResult,
    type JournalEpochState,
    type JournalInvocation,
    type JournalObservation,
    type JournalResult,
    type MetricsExportJournalStart,
    type WorkflowMetricLegacyAdoption,
    type WorkflowMetricLegacySource,
    MeasurementProjectUnavailableError,
    type MeasurementProject,
    type MetricsExportKind,
    type MetricsExportObservation,
    type MetricsJournalRow,
    type MetricsExportCredentials,
    type MetricsExportCredentialRecord,
    type MetricsExportHostIdentity,
    type LegacyWorkflowMetricInput,
    type LegacyWorkflowMetricReport,
    type WorkflowMetricCategory,
    type WorkflowMetricInput,
    type WorkflowMetricV1Input,
    type WorkflowMetricV2Input,
    type WorkflowMetricRecord,
    type WorkflowMetricReplayResult,
    type WorkflowMetricResult,
} from "@runwield/workflow-metrics-journal/workflow";

export type { MetricsExportPosition } from "./metrics-export-cursor.ts";

export type {
    MetricsExportDestination,
    MetricsExportDestinationSnapshot,
    MetricsExportProject,
    MetricsExportProjectSnapshot,
    MetricsExportProjectSource,
} from "./metrics-export-destination.ts";

export type {
    SlashCommandInvocation,
    SlashCommandObservationInput,
    SlashCommandOptions,
    SlashCommandOutcome,
    SlashCommandSettlement,
} from "./command-observations.ts";

export type { OperationalRecoveryContext, WorkflowOutcomeCapture } from "./outcome-observations.ts";
