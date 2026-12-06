# Session persistence

Session Runtime owns the file-backed Session catalog, saved transcripts and their lineage, Plan review records,
attachments, and the native writer. Local TUI and ACP runtimes open the store through the package. Workspace can supply
the same store with its registration and coordination services. With managed SSH, the laptop holds the writer and
publishes each generation. The remote process resumes from the transcript the laptop sends over the authenticated
connection. [Store entry](../../../packages/session-runtime/persistence.ts) · [Session bundle ADR](../../adr/014-file-authoritative-session-bundles.md)

Project discovery and canonical identity come from Projects. Session Files supplies passive path and manifest evidence
to Projects during checkout admission. Projects can check for a native writer without loading Session Runtime. Session
Runtime uses Projects to locate current and historical checkout storage, and owns validation, manifest repair, lineage
reconstruction, and the lock handle. CI follows imports from the persistence entry points. [Session Files](../../../packages/session-files/index.ts) · [Boundary check](../../../scripts/check-package-boundaries.ts)

## File store contract

`openLocalFileSessionStore(options?: OpenFileSessionStoreOptions): LocalFileSessionStore` opens the execution account's
Session store. Options accept `baseDir` and `now`. The store exposes `path` and `close(): void`. Runtime's internal
`FileSessionStoreOwner(store, ownsStore?)` exposes `current()`, `ensure()`, and `closeOwned()`. Runtime releases stores it
owns and leaves control of a borrowed store with its caller. [Store contract](../../../packages/session-runtime/persistence/file-session-store-types.ts) · [Store lifetime](../../../packages/session-runtime/persistence/file-session-store-owner.ts)

| Project and catalog operation | Result |
| --- | --- |
| `ensureRuntimeProject(options: EnsureRuntimeProjectOptions)` | `FileSessionProject` registered for the supplied root. |
| `listSessionProjects()` and `getSessionProjectById(projectId)` | All discoverable projects or one matching `FileSessionProject`, if present. |
| `listProjectRootEvidence(projectId)` and `requireSessionProjectRoot(projectId)` | Entered root, canonical root, and root state evidence, or the required current root. |
| `findSessionByLocator(locator: SessionLocator)` and `getSessionById(runwieldSessionId, projectId?)` | A `CatalogedSession` if present. A locator can carry `transcriptPath`, `projectId`, and `piSessionId`. |
| `readSessionManifest(runwieldSessionId, projectId)` | A `FileSessionManifest` if present, for committed history and evidence-aware callers. |
| `archiveSession(runwieldSessionId, projectId?)` and `unarchiveSession(runwieldSessionId, projectId?)` | The updated `CatalogedSession`. |
| `ensureSessionCatalogRecord(locator: EnsureSessionCatalogOptions)` | `Promise<CatalogedSession>`. The store validates the transcript locator before cataloging it. |
| `ensureSessionCatalogRecordAndAcquire({ locator, activation })` | A promise for `session`, `segment`, and `proof` for an admitted Session and its initial writer. |
| `listProjectSessions(projectId, options?: ListSessionOptions)` | `Promise<SessionListResult>` with `sessions`, `diagnostics`, `page`, `pageSize`, `total`, `hasNext`, and `hasPrevious`. |
| `catalogProjectSessions(projectId, options?: ListSessionOptions)` | `Promise<SessionCatalogResult>` with `cataloged` Sessions and `diagnostics`. |

| Lineage, records, and recovery operation | Result |
| --- | --- |
| `listSessionTranscriptSegments(runwieldSessionId)` and `getCurrentSessionSegment(runwieldSessionId)` | All `SessionTranscriptSegment` records or the current segment, if present. |
| `listSessionArtifacts(runwieldSessionId, projectId?)`, `listSessionPlanAssociations(runwieldSessionId, projectId?)`, and `getLastPlanReview(runwieldSessionId, projectId?)` | Stored `SessionArtifactReference[]`, `ManifestPlanAssociation[]`, or a `LastPlanReviewReference`, if present. |
| `appendSessionTranscriptSegment(options: SegmentAppendOptions)` and `sealSessionTranscriptSegment(options: SegmentSealOptions)` | A promise for the new `SessionTranscriptSegment` or the sealed `SessionTranscriptSegment`. |
| `findOrphanRolloverCandidates(options: OrphanSearchOptions)` and `inspectSegmentRolloverRecovery(options: InspectRolloverOptions)` | A promise for `OrphanRolloverCandidate[]` or `RolloverInspection` with the persisted state and reason. |
| `discardOrphanRolloverCandidate(options: DiscardOrphanOptions)` | `Promise<void>` after checking that the candidate can be discarded. |
| `validateSuccessorSegmentLocator(options: SuccessorLocator)` | `Promise<CatalogedTranscriptLocator>` for the validated successor. |
| `registerSessionArtifact(proof, options: RegisterSessionArtifactOptions)` | The registered `SessionArtifactReference`. |
| `stagePlanAssociation(proof, entry: PlanAssociation)` | The `ManifestPlanAssociation` to publish with a generation. |
| `recordLastPlanReview(proof, review)` | `LastPlanReviewReference`. The input supplies `planId`, `planName`, `planningAgentName`, and any `submission`, `handledOperationId`, `workspaceSubmission`, or `approvalImages`. |

| Writer operation | Result |
| --- | --- |
| `inspectSessionActivation(runwieldSessionId)` and `acquireSessionActivation(options: ActivationOptions)` | A `SessionControlSnapshot` or a `FileActivationProof` backed by the native writer lock. |
| `changeSessionActivationPhase(proof, nextPhase, options?)` | A proof for the new phase. |
| `readActiveSessionTranscript(proof)` | Transcript text from the current segment under the writer lock. |
| `writeActiveSessionTranscript(proof, contents, expectedDigestHex)` | `TranscriptEvidence` after checking the digest and writing under the lock. |
| `migrateActiveSessionTranscript(proof, contents, expectedDigestHex)` | A `FileActivationProof` for the migrated transcript baseline. |
| `publishGenerationAndRelease(proof, evidence, options?)` and `releaseUnchangedActivation(proof, options?)` | `SessionControlSnapshot` after settlement and lock release. Publish requires evidence with a generation. |
| `recoverSessionControl(options: SessionRecoveryOptions)` | `SessionControlSnapshot` after comparing persisted evidence and the expected fence. |
| `markSessionReconcileRequired(session, options?)`, `markSessionUncertain(proof, options?)`, and `markSessionReconcileRequiredWithProof(proof, options?)` | A `SessionControlSnapshot` recording the reason for recovery or reconciliation. |
| `commitSegmentRolloverAndPublish(proof, options: RolloverOptions)` | `RolloverCommitResult` with predecessor, successor, activation and generation, and an optional successor proof for a retained lock. |

The store keeps Session identity stable across legacy locators, checkout aliases, archive and restore, and segment
rollover. It serializes writes under the native file lock and checks the operation ID, fence, generation, and segment
before publishing. A live runtime can release an operation and retain its Session view. After a process exits, its
successor can compare the last published generation with the on-disk bytes. The catalog can reconstruct missing
manifests from valid recovery descriptors or lineage markers. [Writer control](../../../packages/session-runtime/persistence/file-session-control.ts) · [Lineage reconstruction](../../../packages/session-runtime/persistence/file-session-lineage.ts)

### Contract values and options

| Value | Properties |
| --- | --- |
| `FileSessionProject`, `StoredSessionProject`, `RemoteProjectLocator` | `projectId`, `legacyProjectId?`, `displayName`, `registeredRoot`, `currentRoot`, `remote?`, `lifecycle`, `accessScope?`, `createdAt`, `updatedAt`, `disabledAt`, `removedAt`, `restoredAt`, `relinkedAt`. Stored projects add `sessionDirectory`. The remote locator carries `host`, `root`, `binding?`, `targetLabel?`, `acceptedHosts?`, and `refusedHosts?`. |
| `CatalogedSession`, `CatalogDiagnostic` | `archivedAt`, `runwieldSessionId`, `projectId`, `displayName`, `source`, `piSessionId`, `transcriptPath`, `transcriptCwd`, `headerVersion`, `headerTimestamp`, `firstCatalogedAt`, `lastCatalogedAt`, and `planAssociations?`. Diagnostic fields are `sessionPath`, `code`, and `message`. |
| `FileSessionManifest` | `version`, `runwieldSessionId`, `projectId`, `transcriptCwd`, `displayName`, `source`, `createdAt`, `updatedAt`, `currentSegmentId`, `fence`, `archivedAt?`, `activation`, `generation`, `segments`, `artifacts?`, `planAssociations?`, and `lastPlanReview?`. |
| `SessionTranscriptSegment` | `segmentId`, `runwieldSessionId`, `projectId`, `piSessionId`, `transcriptPath`, `transcriptCwd`, `ordinal`, `kind`, `sealedAt`, `headerVersion`, `headerTimestamp`, `firstCatalogedAt`, `lastCatalogedAt`, `lineageParentSegmentId`, `lineageParentPiSessionId`, `lineageGroupKey`, `lineageRecordedAt`, `sealedByteLength`, `sealedDigestHex`, and `sealedTerminalEntryId`. |
| `SessionLineageDiagnostic` | `code`, `segmentId`, and `message`. Outcomes are `valid`, `missing_lineage`, `ambiguous_lineage`, `orphaned_lineage`, and `cyclic_lineage`. |
| `FileActivationProof` | `runwieldSessionId`, `projectId`, `ownerInstanceId`, `ownerProcessKind`, `operationId`, `fence`, `phase`, `expectedGeneration`, `expectedCurrentSegmentId?`. Process kinds are `workspace`, `tui`, `acp`, and `test`. Phases are `bootstrap`, `preparing`, `hydrated`, `turning`, and `checkpointing`. |
| `FileSessionActivation`, `PendingTranscriptMigration` | `state`, `phase`, `ownerInstanceId`, `ownerProcessKind`, `operationId`, `expectedGeneration`, `expectedCurrentSegmentId?`, `acquiredAt`, `blockedReason`, `baselineByteLength?`, `baselineDigestHex?`, and `pendingMigration?`. States are `uninitialized`, `idle`, `active`, `uncertain`, and `reconcile_required`. A pending migration carries `beforeByteLength`, `beforeDigestHex`, `after`, and `headerVersion`. |
| `SessionControlSnapshot`, `SessionActivationView` | Nullable `activation` and `generation`. The view carries `runwieldSessionId`, `projectId`, `state`, `phase`, `latestGeneration`, `fence`, `ownerInstanceId`, `ownerProcessKind`, `operationId`, `expectedGeneration`, `currentSegmentId`, `expectedCurrentSegmentId`, `acquiredAt`, `updatedAt`, and `blockedReason`. |
| `FileSessionGeneration`, `TranscriptEvidence`, `SessionTranscriptSnapshot` | A generation carries `runwieldSessionId`, `projectId`, `generation`, `evidenceVersion`, `digestAlgorithm`, `byteLength`, `terminalEntryId`, `digestHex`, `operationId`, `fence`, `currentSegmentId`, and `committedAt`. Transcript evidence carries `byteLength`, `terminalEntryId` and `digestHex` with optional `generation`, `evidenceVersion`, `digestAlgorithm`, and `currentSegmentId`. A transcript snapshot pairs `contents` and `evidence`. |
| `SessionArtifactReference` | `artifactId`, `kind`, `path`, `title`, `registeredAt`, `registeredBy`, and `sourceSegmentId`. Kinds include Plan, PRD, ADR, Work Record, epic artifact, and report. |
| `LastPlanReviewReference`, `PlanReviewImages`, `PlanReviewImageReference` | `planId`, `planName`, `planningAgentName`, `requestedAt`, `submission?`, `approvalImages?`, `handledOperationId?`, and `workspaceSubmission?`. Images carry `segmentId` and `attachments` with `ref`, `name`, `mimeType`, and `digest`. |
| `EnsureRuntimeProjectOptions`, `EnsureSessionCatalogOptions` | Project options carry `root` and `now?`. Catalog options carry `projectId`, `piSessionId`, `transcriptPath`, `transcriptCwd`, `headerVersion?`, `headerTimestamp?`, `source?`, `idFactory?`, and `now?`. |
| `ListSessionOptions` | `archiveState?`, `all?`, `catalog?`, `fullRescan?`, `page?`, `pageSize?`, `idFactory?`, and `now?`. |
| `InitialSessionActivationOptions`, `ActivationOptions`, `SessionRecoveryOptions`, `NativeSessionRecoveryOptions` | Initial options carry `ownerInstanceId`, `ownerProcessKind`, `operationId?`, `idFactory?`, `phase?`, and `now?`. Acquisition adds `runwieldSessionId`, `projectId`, `expectedGeneration?`, and `expectedCurrentSegmentId?`. Evidence-based recovery takes `runwieldSessionId`, `projectId`, `expectedFence`, `expectedGeneration`, `expectedCurrentSegmentId?`, `ownerInstanceId`, `ownerProcessKind`, `operationId?`, `transcriptEvidence`, `now?`, and `idFactory?`. Native recovery accepts `runwieldSessionId`, `projectId?`, `ownerInstanceId`, and `ownerProcessKind`. |
| `SegmentAppendOptions`, `SegmentSealOptions`, `SuccessorLocator`, `CatalogedTranscriptLocator` | Append fields are `runwieldSessionId`, `projectId`, `piSessionId`, `transcriptPath`, `transcriptCwd`, `kind`, `lineageParentSegmentId?`, `lineageParentPiSessionId?`, `lineageGroupKey?`, `idFactory?`, and `now?`. Seal fields are `runwieldSessionId`, `segmentId`, `evidence?`, and `now?`. A successor supplies `runwieldSessionId`, `projectId`, `piSessionId`, `transcriptPath`, and `transcriptCwd`. A validated locator carries `sessionPath`, `piSessionId`, `headerCwd`, `headerVersion`, and `headerTimestamp`. |
| `OrphanSearchOptions`, `InspectRolloverOptions`, `OrphanRolloverCandidate`, `RolloverInspection`, `DiscardOrphanOptions` | Search fields are `runwieldSessionId`, `projectId`, and `transcriptCwd`. Inspection adds `successorTranscriptPath?` and `predecessorSegmentId?`. Candidates carry the search fields plus `transcriptPath`, `piSessionId`, `parentSegmentId`, `parentPiSessionId`, and `lineageGroupKey`. Inspection returns `state`, `transcriptPath`, `segmentId`, and `reason`. Its states are `no_op_retry`, `removable_orphan`, `recoverable_orphan`, and `database_ahead`. Discard takes `runwieldSessionId` and `transcriptPath`. |
| `RolloverOptions`, `RolloverCommitResult` | `retainActivation?`, `predecessorSegmentId`, `predecessorEvidence`, `successor`, `successorSafeLocator`, `generationEvidence`, and `now?`. The result carries the snapshot fields plus `predecessor`, `successor`, and `successorProof?`. |
| `RegisterSessionArtifactOptions`, `ReconcileSession`, `ReconcileOptions` | Registration takes `kind`, `path`, `title`, `registeredBy`, `sourceSegmentId?`, `idFactory?`, and `now?`. Reconciliation accepts `runwieldSessionId` and `projectId` or a proof, plus options `reason?` and `now?`. |

`savePlanReviewImages(images: PlanReviewImage[], segment: SessionTranscriptSegment): PlanReviewImages | undefined`
writes approval images in their original segment and returns their references. The store validates their bytes when
recording the review. Workspace supplies the original validated segment and images with name, MIME type, and base64.
[Attachment operations](../../../packages/session-runtime/persistence/session-attachments.ts)

### Activation and catalog ownership

Runtime and the legacy Workspace SQLite adapter import these types from
`@runwield/session-runtime/persistence`.

| Contract | Use |
| --- | --- |
| `FileActivationProof` and `SessionPhase` | Managed creation, managed operations, and the legacy activation adapter share the proof fields and phase values above. A proof is validated against the writer or activation that issued it. File-backed operations validate the native lock and manifest. Legacy SQLite operations validate the activation row and its deadline. |
| `CatalogedSession` | The native catalog returns the full record. `InteractiveSessionRuntime.adoptManagedSession` accepts the existing record shape without requiring the native archive and Plan association fields. Workspace continuation, local loading, and runtime fixtures pass catalog records through that existing adoption method. |

The legacy SQLite catalog derives its result from `CatalogedSession` without `archivedAt` and
`planAssociations`. SQLite rows, heartbeat deadlines, generation evidence with a nullable current segment,
and receipt serialization stay in the adapter. Workspace's owner coordination service continues to delegate live
Session operations to the native store and uses SQLite for registration, device state, and durable receipts.
The package boundary check rejects Session Runtime imports from the owner coordination adapter, including type imports.
[Public persistence entry](../../../packages/session-runtime/persistence.ts) · [Runtime adoption](../../../packages/session-runtime/services.ts) · [Workspace composition](../../../packages/owner-coordination/index.ts)

## Native host integration

`@runwield/session-runtime/persistence/host` supports the authenticated laptop adapter, the local Pi binding, and
Workspace's historical SQLite catalog adapter. Its calls expose the native paths and persisted Project locators those
adapters still use. [Host entry](../../../packages/session-runtime/persistence/host.ts)

| Host capability | Contract |
| --- | --- |
| Local Pi manager | `createRootSessionManager(mode, cwd, directory?)` creates or continues a manager. `resolveCreatedRootSessionPath(cwd, manager, directory?)` resolves an admitted file. `openPersistedRootSession(options)` restricts reopen to Project and segment evidence. The exported `ResolvePersistedRootSessionOptions` carries `cwd`, `sessionId`, `sessionPath?`, `sessionDir?`, `managedProjectRoot?`, and `managedSegmentCwd?`. The `OpenedPersistedRootSession` result has `sessionManager` and `resolved`, which carries `cwd`, `sessionDir`, `sessionId`, `sessionPath`, and `info`. `getRootSessionBranchEntries(manager)` reads its selected branch. |
| Local discovery | `classifyRootSessionLocator({ cwd, sessionId?, sessionPath?, ownerCoordinationStore?, allowCatalog? })` returns `managed`, `uncataloged`, or `blocked` with optional reason, Session, Project, and validated locator. `listPersistedRootSessions(cwd)` supports recent history. `readCatalogSafeRootSessionLocator({ cwd, sessionPath, sessionDir?, maxHeaderBytes? })` and `listCatalogSafeRootSessionLocators(cwd, options?)` read header evidence with cwd, directory, path, Pi ID, header cwd, version, timestamp, and modification time. The list includes diagnostics and accepts a recent limit. |
| Native transcript store | `openNativeSessionFileStore(options?)` binds the same file store and writer context with host capabilities. `inspectActiveSessionTranscript(proof)` checks the native lock before reading. `inspectSettledSessionTranscript(proof)` resolves the proof's segment even after rollover. Both return `SessionTranscriptSnapshot` with exact JSONL and evidence. `recoverNativeSession(options: NativeSessionRecoveryOptions)` checks the scoped Session, fence, generation, and segment and captures the recovery evidence under the native lock. |
| Native paths | `getRunWieldSessionsBaseDir(executionAccountHome?)`, `getRunWieldSessionDir(cwd)`, `getRunWieldSessionMemoryBackupDir(cwd, sessionId)`, `sessionDirForRoot(baseDir, root)`, and `isPathInside(path, baseDir)` serve existing native adapters and fixtures. `syncTranscriptFileAndParent(transcriptPath)` makes the transcript durable before publishing evidence. |
| Remote Project evidence | `ensureRemoteProject(baseDir, host, target, now?, targetLabel?, binding?)`, `bindRemoteSessionProject(baseDir, project, target, binding, targetLabel)`, `remoteSessionProjectMatches(project, target, binding?)`, `sameRemoteHost(left, right)`, `remoteProjectRoot(target)`, `recordRemoteHostAnswer(baseDir, project, host, style)`, and `listProjectsFromDisk(baseDir)` maintain or read saved host and Project evidence. `RemoteSessionProjectBinding` carries `projectId`, `repositoryId`, `checkoutId`, `personalOwnerIdentity`, and `executionAccountHome`. Host identity carries hostname, user, port, and host-key fingerprint. Target root selection uses cwd, primary root, and Git root. |
| Laptop history and bootstrap | `readSessionProjectManifests(project)` returns the Project's passive evidence. `findRelatedRemoteSessionProject(baseDir, projectId, transcriptPath)` finds the saved Project for record projection. `requireRemoteSessionDirectory(baseDir, projectId, transcriptPath)` checks the preserved Project claim before rollover. `createRemoteRootTranscript(baseDir, { project, piSessionId, headerVersion, cwd })` checks for an existing Session and saves the first header, returning path and timestamp. `readCommittedRemoteLineage(manifest)` checks published and sealed evidence and returns `entries` and `currentContents`. |
| Attachment byte access | `saveImageAttachment(image, directory)`, `readSessionImageAttachment(ref, directory, maxBytes?)`, `parseAttachmentRef(ref)`, and `resolveAttachmentPath(ref, uuid, directory)` serve local attachment routing and the laptop owner. The resolved reference has path, MIME type, and reference type. `readPlanReviewSegmentImages(source, segment)` and `checkedPlanReviewImage(image, reference)` verify review attachments against the original segment, MIME type, and digest. |

`PersistedRootSessionInfo` carries Pi `id`, `path`, and `cwd`, plus optional `messageCount`, `firstMessage`,
`name`, and `modified`. `RootSessionLocatorClassification` carries `kind`, optional `reason`, `session`, `project`,
and `locator`. Its Project locator has `projectId` and `cwd`. The `RootSessionCatalogStore` used for classification
provides `path`, optional `sessionStorageDirectory`, and the store operations `listSessionProjects`,
`listProjectRootEvidence`, `requireSessionProjectRoot`, `findSessionByLocator`, `inspectSessionActivation`,
`listSessionTranscriptSegments`, and `ensureSessionCatalogRecord`. [Locator types](../../../packages/session-runtime/persistence/local-root-session.ts)

`@runwield/session-runtime/persistence/jsonl` provides `parseRemoteSessionTranscript(contents): FileEntry[]`,
`inspectRecoverableSessionTranscript(bytes): RecoverableSessionTranscript`, `sessionDigest(contents): string`,
`decodeSessionTranscript(bytes): string`, `inspectSessionTranscript(bytes): SessionTranscriptSnapshot`,
`serializeSessionTranscript(records): string`,
`serializeSessionManagerTranscript(source): string | null`, and `MAX_SESSION_BYTES` to local persistence, SSH framing,
and native recovery. `SessionTranscriptSource` provides optional `getHeader` and `getEntries`. The serializer produces
one JSON record and newline per `SessionRecord` with a string `type`. Native inspection, Session recovery, and committed
transcript reads require valid UTF-8 and reject a leading byte-order mark. Evidence hashes the original bytes. The header
catalog can still discover these legacy records. `publishGenerationAndRelease` uses the evidence its caller supplies.
The recoverable result carries `contents` and `terminalEntryId`. The parser requires complete, current-format records.
Recovery can drop an interrupted final JSONL fragment after checking the complete prefix. That fragment can contain a
truncated final UTF-8 code point. If recovery encounters malformed UTF-8 or a leading byte-order mark, it leaves the
saved bytes and any published generation intact. [JSONL contract](../../../packages/session-runtime/persistence/session-jsonl.ts)

## Native Session image attachments

Import `sessionImageAttachments` from `@runwield/session-runtime/host/image-attachments` in native Session hosts and tools.
It uses the active Session manager for attachment storage and the supplied Project directory for local references and vision fallback settings.
[Image attachment entry](../../../packages/session-runtime/image-attachments.ts)

| Operation | Contract |
| --- | --- |
| `localDirectory(manager, cwd)` and `persist(image, manager, cwd)` | Get the local attachment directory or save through the current Session owner. A managed Session saves through the laptop bridge and receives a portable reference. |
| `resolveLocalPath(ref, options)` and `read(ref, options)` | Resolve a Session attachment or a Project-relative image. Use `resolveLocalPath` for a local file path and `read` for bytes. Managed attachment reads use the same laptop bridge. |
| `readPlanReview(source, context)` | Read the accepted review images from their original Session segment and check the saved MIME type and digest. Use the laptop owner if the segment is absent from the local store. |
| `modelSupportsImages(model)`, `resolveVisionFallback(registry, projectRoot, network?)`, and `preflight(images, options)` | Check the current model or validate the configured fallback at use time, including its image support and authentication. |
| `prepareForTurn(options)` and `formatMarker(image)` | Prepare direct image bytes for a vision turn or leave reference markers for a text-only model using a configured fallback. |

The existing [managed SSH Session contract](#managed-ssh-session-contract) supplies the transport and its limits.
Handling remote review image sets that exceed the existing transcript limit remains deferred.

## Native transcript rollover

`@runwield/session-runtime/transcript/host` exports `sessionTranscriptRollover` for the managed Runtime and the laptop
Session owner. The host supplies the existing native store, its Session state, and the typed continuation from Workflow.
The package owns activation validation, the Pi successor, synchronization, lineage publication, and the managed metadata
update. The SSH adapter keeps authentication, ordered input validation, and conversion to a receipt without native paths or
proofs. [Rollover entry](../../../packages/session-runtime/segment-rollover.ts)

| Operation | Contract |
| --- | --- |
| `rollManaged(options: ManagedSegmentRolloverOptions)` | Acquire a standalone writer for the hosted Session's current segment and expected generation. Commit and release it. |
| `rollActive(options: ActiveSegmentRolloverOptions)` | Verify the existing writer's Session, phase, and any supplied generation before using or settling its lock. Commit under that lock. Accept the admitted laptop directory and transfer the lock to a new operation when requested. |

Both operations return `SegmentRolloverResult` with the stable RunWield Session ID, Project ID, predecessor and successor
segment IDs, new Pi ID and transcript path, published generation, and continuation. A transferred lock also returns its
successor proof. `SegmentRolloverHost` provides managed metadata, workflow and tutorial context, and manager settlement.
An optional clock supplies the generation publication time. The writer checks that the predecessor is still current and
seals its exact bytes. It syncs the successor's versioned Pi transcript and publishes its lineage and generation together.
A restart reads the committed successor through the file store. A failed write can leave a successor candidate for the
store's existing lineage inspection and discard operations, which verify ownership before deleting any file. A rejected
proof cannot settle a valid writer. [Managed rollover](../../../test-support/integration/session/segment-rollover.test.ts) ·
[Laptop lock and recovery](../../../test-support/integration/session/remote-session-lifecycle.test.ts)

## Managed SSH Session contract

**Artifact provenance compatibility.** A well-formed `artifact` request may supply a string or null
as `sourceSegmentId`. Omission and explicit null both select the current segment. The laptop's legacy
writer also preserves non-null values as sent, including values outside the declared input type. An
authenticated probe confirmed a number, boolean, array, and record in both the receipt and manifest.
The HTTP regression also covers false, zero, and the empty string. First-party production callers
omit this field.

The shared validator checks the allowed keys, artifact kind, and required strings. It returns no parsed
artifact and makes no claim about `sourceSegmentId`. The private laptop command retains the existing
parse and write behavior, preserving its accepted values and saved bytes.

`@runwield/session-runtime/remote` is the host integration for an authenticated laptop Session channel.
The SSH host creates and revokes the credential, forwards the port, admits the connection, and authenticates
HTTP requests. The laptop service resolves the Project binding, acquires and releases native writers, and
owns Session admission, replay, and settlement. Session Runtime owns the save bridge, worker, and guarded
Pi adapter on the remote side. Ordinary APIs use
`@runwield/session-runtime` and `@runwield/session-runtime/transcript` for Session operations, Plan association
lookup, and committed transcript and export reads. The laptop's Plan-associated record projection uses
`@runwield/session-runtime/remote/host`. The wire, control client, and save entries load their transport dependencies from packages.

### Native save entry

[`@runwield/session-runtime/remote/save`](../../../packages/session-runtime/remote/save.ts) groups
`createRemoteRootSessionManager(cwd, connection)`, `getRemoteSessionSaveBridge(manager)`, and
`RemoteSessionSaveBridge`. Remote Runtime hydrates Pi through the admitted operation. Pi session
construction and attachments use the bridge tied to that manager. Native record reads and the
package smoke can open a bridge for an already admitted operation. The SSH host passes its scoped
loopback connection to these native callers.

A dedicated worker handles authenticated HTTP and bounds the response to the request's shared buffer.
The native caller waits with Atomics and verifies the receipt's operation, sequence, and evidence before
advancing. At the deadline or on a worker error, the bridge aborts the bound agent and retains the failure.
Runtime recovers through laptop evidence and a new admitted operation.

Source launches resolve the worker next to the bridge module. The [Bun compiler](../../../scripts/compile-bun.ts)
embeds the worker as a separate entry at its repository-relative path. The standalone executable resolves that
path from its embedded root. Both paths are independent of the current directory. The [compiled CLI smoke](../../../scripts/compile-entrypoint.test.ts)
exercises a save and checkpoint from a separate project with the worker inside the executable.

### Control requests and client

`new RemoteSessionControl(connection: { port: number; credential: string })` uses a host-supplied loopback
port from 1 through 65535 and a 64-character lowercase hexadecimal bearer credential. Requests are JSON
POSTs to `/session/control` with a 10-second client timeout and a 4096-byte HTTP body cap. The control
guard checks the exact keys. Session, admission, and operation IDs must match `[a-f0-9-]{36}`, and
`name` is a string of at most 1024 characters. A question mark in the tables denotes an optional property.

| Client method | Request fields in addition to `kind` | Laptop response |
| --- | --- | --- |
| `create(sessionId: string, name = ""): Promise<string>` | `create` carries `sessionId`, `name`, `admissionId` | `{ operation }` with a newly admitted writer |
| `begin(sessionId: string, expectedGeneration?: number \| null): Promise<string>` | `begin` carries `sessionId`, `admissionId`, and optional `expectedGeneration` | `{ operation }` for an existing saved Session. `{ refreshRequired: true }` releases the unchanged writer when the admitted generation differs. |
| `checkpoint(operation: string): Promise<void>` | `checkpoint` carries `operation` | `{}` after publication and release |
| `markUncertain(operation: string): Promise<void>` | `markUncertain` carries `operation` | `{}` after marking uncertainty and releasing ownership |
| Admission failure handler | `markUncertain` carries `admissionId` | `{}` after cancelling or recording cancellation of that admission |
| `list(sessionId?: string): Promise<RemoteSessionSummary[]>` | `list` carries optional `sessionId` | `{ sessions }` scoped to the admitted target. The client requires an array. |
| `export(sessionId: string): Promise<SessionExport>` | `export` carries `sessionId` | `{ exported }` from committed evidence. The client checks the exported Session ID. |
| `sessionConnection(operation: string): RemoteSessionConnection` | Builds the local save connection without an HTTP request | `{ baseUrl, credential, operation }`. The save bridge also accepts optional `timeoutMs`. |

Create and begin generate one admission ID and send one request. If the request fails or the reply
lacks a valid operation ID, the client attempts cancellation by admission ID and propagates the original
failure. A generation mismatch is a completed refusal and needs no cancellation. The client preserves the submitted
draft and the next submission reads the current Session. The laptop handles cancellation even if it arrives before writer acquisition. For an operation
ID, control uncertainty follows a transferred writer from the predecessor to its current successor.
History summaries
contain `id`, `name`, `firstMessage`, `messageCount`, `modified`, optional `generation`, and optional
`contents`. An explicit Session ID requests committed JSONL in `contents`.

### Save requests and acknowledgements

`POST /session/request` uses an envelope with exactly `operation`, `sequence`, `kind`, and `contents`.
The operation is a 1–128 character string of alphanumerics and hyphens. The sequence is a nonnegative
safe integer and `contents` is a UTF-8 string of at most 16 MiB. The HTTP request body cap is
`6 * 16 MiB + 4096` bytes to allow JSON escaping. The acknowledgement has exactly `operation`,
`sequence`, `contents`, and `evidence`. Evidence carries `byteLength`, `terminalEntryId` (string or null),
and the SHA-256 `digestHex`. Its Session persistence type also admits `generation?`, `evidenceVersion?`,
`digestAlgorithm?`, and `currentSegmentId?`. The save bridge checks correlation and available
transcript evidence before resuming the guarded Pi manager. The save bridge latches its first failure
and aborts the active agent. Later requests through that bridge fail, and a late acknowledgement
cannot clear the fault. Recovery starts with a fresh bridge and manager hydrated from laptop evidence.

The envelope guard checks keys, operation and sequence formats, supported kinds, size, and empty-body
requirements. The laptop validates payload fields in the admitted operation, after the applicable
owner, replay, sequence, hydration, and staged-image checks. Session Runtime owns those pure payload
guards and canonical JSONL parsing. The laptop checks actual ownership, reference membership, file bytes,
image digests, staged offsets, and generation against its current evidence. The Plan review guard
checks allowed keys and required strings. The native store still checks optional submission, ownership,
and image evidence. Review attachment reads check allowed keys before the laptop observes the current
submission and checks reference fields. The Plan review append guard checks the entry wrapper and
content array. Individual image placeholders are checked where each reference is resolved.

Identical retries can return the same receipt for the active operation. Conflicting repeats, stale
operations, and out-of-order saves fail. A successful rollover transfers the held writer to a new
operation. The remote runtime hydrates the successor under that operation before its first save and
retires the predecessor bridge.

| Save kind | Request `contents` | Acknowledgement `contents` |
| --- | --- | --- |
| `hydrate` | Empty | Current Pi version 3 JSONL. Hydrate opens the save phase. Historical `runwield.remote_identity` entries identify `projectId`, `currentSegmentId`, and optionally `piSessionId`. |
| `inspect` | Empty | Current Pi version 3 JSONL. |
| `append` | One JSONL entry, or the empty string for a no-op. A blank JSONL line is rejected. | The empty string. The receipt carries transcript evidence and omits the appended bytes. An empty append advances the sequence and leaves transcript bytes and evidence unchanged. |
| `rewrite` | Exact current JSONL | Empty. Replacement belongs to a laptop lifecycle operation. |
| `attachment` | JSON `{ base64, mimeType }` | JSON `{ base64, mimeType, ref }` |
| `attachment-read` | One `attachment:<id>` reference | JSON with required `base64`, `mimeType`, and matching `ref`. The client checks the exact keys, canonical base64, and MIME type. |
| `plan-review-attachment-read` | JSON `{ segmentId, ref }` | JSON `{ base64, mimeType }` from the recorded submission |
| `plan-review-image-part` | JSON `{ segmentId, ref, index, offset, data }`. Data is nonempty base64 in four-character groups, up to 4 MiB per part. | Empty. The laptop stages bytes for the corresponding approved image block. |
| `plan-review-append` | JSON `{ entry, blocks, digest }`. The entry is a Pi user message with empty image placeholders. Each block is `{ segmentId, ref, index }` and the digest is the SHA-256 of the complete entry bytes. Each image index and attachment ref must occur once, and every placeholder or staged index must be bound. | The empty string. The laptop fills the placeholders using the checked approval bytes or staged image parts and sends updated evidence only. |
| `checkpoint` | Empty | Empty. The laptop publishes the generation and releases the writer. |
| `uncertain` | Empty | Empty. The laptop records uncertainty and releases the writer. |
| `artifact` | JSON `{ kind, path, title, registeredBy, sourceSegmentId? }`. The laptop retains legacy source provenance as described above. | JSON artifact reference with `artifactId`, `kind`, `path`, `title`, `registeredAt`, `registeredBy`, and `sourceSegmentId` |
| `plan-association` | Canonical JSON `{ planId, planName, purpose, segmentId, segmentKind, recordedAt, reviewOperationId?, reviewAttemptId? }` | JSON association with `committedGeneration` added |
| `plan-review` | JSON `{ planId, planName, planningAgentName, submission?, handledOperationId?, workspaceSubmission?, approvalImages? }` | JSON saved Plan review reference, including `requestedAt` |
| `segment` | Empty | JSON string for the current segment kind |
| `records` | Empty | JSON `{ projectId?, planSessions, lastPlanReview, planAssociations }`; the list of Plan Session candidates is empty without a query |
| `plan-sessions` | JSON `{ planId, sessionId? }` | Same records shape, with committed candidates for the requested Plan and optional Session |
| `rollover` | JSON `{ kind, transcriptCwd?, continuation, expectedGeneration?, lineageGroupKey? }`. The inner kind is `execution` or `semantic_repair`. | JSON `{ operation, result }` where `result` contains `runwieldSessionId`, `projectId`, `predecessorSegmentId`, `successorSegmentId`, `piSessionId`, `generation`, and `continuation`. The outer operation and evidence identify the predecessor. The inner operation identifies the successor. |

`planSessions` candidates contain `runwieldSessionId`, `displayName`, `archivedAt`, `piSessionId`,
`transcriptPath` (always the empty string), `associations`, `latestPurpose`, `currentSegmentKind`,
`activationState`, `activeSurface`, `safePlanningResume`, `reason`, and `verified`.
`lastPlanReview` is a saved review reference or null. A review submission identifies `planId`,
`operationId`, `documentRevision`, and `decisionDigest`. Its optional approved images carry
`segmentId` and `attachments` containing `ref`, `name`, `mimeType`, and `digest`. Review image reads
accept up to 20 MiB before base64 expansion, and normal reads accept up to 16 MiB. The laptop record
projection and ordinary Session lookup share classification, and damage to saved evidence leaves
a candidate visible with `verified: false`.

Exports use `{ document, timeline }`. The document is `runwield.session-export` version 1 and
contains `exportedAt`, `session`, `artifacts`, `planAssociations`, and `segments`. Session identity
carries `runwieldSessionId`, `name`, `cwd`, `createdAt`, and `updatedAt`. Each segment has
`ordinal`, `kind`, `label`, `piSessionId`, `sealed`, `current`, and raw Pi `entries`.
Timeline events also carry `segmentOrdinal` and `segmentKind`. The Session contract exposes
artifact paths and execution working directories as recorded data. Native transcript locators
and writer proofs stay with the laptop owner.

Workflow owns the rollover `continuation`. The Session envelope carries it as JSON. The version 1
structured forms share `version`, `kind`, `session`, `plan`, `preparedEvidence`, `activeWorkflow`,
and `executionOwner`. The Session identity contains `runwieldSessionId` and optional `stableSessionId`.
The Plan carries `planId`, `planName`, `approvedRevision`, `approvedStatus`, and approved `markdown`.
Prepared Plan evidence contains `planId`, `planName`, `revision`, `status`, and `worktree`, with optional
`reviewOperationId` and `controllerEvidence`. `activeWorkflow` is the Workflow execution state snapshot.

- `execution` adds `approval` (optional `feedback`, `images` with `base64` and `mimeType`, and optional
  `imageSegmentId`), optional `reviewOperationId`, and `collaboration` with `style` and `recommendation`.
- `semantic_repair` adds `repair` with `semanticRound`, `repairGeneration`, `reviewLedger`,
  optional `repairBaselineTree` and `lastRepairReport`, `executionState`, `ciState`,
  `priorRepairClaims`, `diffText`, and `findingsSection`.

[Control client and wire types](../../../packages/session-runtime/remote.ts) · [Payload guards](../../../packages/session-runtime/remote/payloads.ts)
· [Laptop record projection](../../../packages/session-runtime/remote-session-records.ts) · [Session transcript reads](../../../packages/session-runtime/transcript.ts) · [Workflow continuation](../../../packages/workflow/segment-handoff.ts)
· [Laptop owner](../../../apps/cli/cmd/remote/laptop-session-control.ts) · [Save worker launch](../../../packages/session-runtime/remote/session-save-bridge.ts)
· [Save worker](../../../packages/session-runtime/remote/session-save-worker.ts) · [Pi adapter](../../../packages/session-runtime/remote/root-session.ts)

## Caller status and remaining work

| Surface | Current use and remaining work |
| --- | --- |
| Session Runtime and TUI | Local create, resume and replay use the package's catalog, locator and manager. Explicit resume accepts RunWield or Pi IDs through `resolveSessionContinuation`. Forks and rollover keep Project and segment admission and the same publication boundary. Runtime still wires host settings, model and tool execution, and Workflow continuation through app code. |
| ACP | The CLI opens the package file store and passes it to Session Runtime. ACP retains its connection and Session ID behavior. |
| Workspace | Owner coordination delegates live Session storage to the package and supplies SQLite registration, access state, receipts, and search projections. The older SQLite Session catalog remains a legacy adapter. Workspace owns request admission and live handoff to TUI or ACP. |
| Managed SSH | Laptop control owns authentication, operation admission and cancellation, transport sequence and receipts, and rollover handoff. Its `FileSessionStore` adds `createRemoteSessionOwner(proof)` and `recoverRemoteSession(sessionId, ownerInstanceId, ownerProcessKind?)` to the same store. The remote bridge hydrates a guarded in-memory Pi manager. The authenticated laptop owner stays in the application host and invokes the native transaction in Session Runtime. Workflow owns the handoff payload and continuation rules. |
| Factory | The Factory worker and durable-provider recovery remain separate work. The current persistence contract is the local file store. |
