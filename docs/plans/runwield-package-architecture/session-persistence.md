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

## Caller status and remaining work

| Surface | Current use and remaining work |
| --- | --- |
| Session Runtime and TUI | Local create, resume and replay use the package's catalog, locator and manager. Explicit resume accepts RunWield or Pi IDs through `resolveSessionContinuation`. Forks and rollover keep Project and segment admission and the same publication boundary. Runtime still wires host settings, model and tool execution, and Workflow continuation through app code. |
| ACP | The CLI opens the package file store and passes it to Session Runtime. ACP retains its connection and Session ID behavior. |
| Workspace | Owner coordination delegates live Session storage to the package and supplies SQLite registration, access state, receipts, and search projections. The older SQLite Session catalog remains a legacy adapter. Workspace owns request admission and live handoff to TUI or ACP. |
| Managed SSH | Laptop control owns authentication, operation admission and cancellation, transport sequence and receipts, and rollover handoff. Its `FileSessionStore` adds `createRemoteSessionOwner(proof)` and `recoverRemoteSession(sessionId, ownerInstanceId, ownerProcessKind?)` to the same store. The remote bridge hydrates a guarded in-memory Pi manager. The remaining owner protocol and Workflow rollover orchestration can move after their app dependencies are separated. |
| Factory | The Factory worker and durable-provider recovery remain separate work. The current persistence contract is the local file store. |
