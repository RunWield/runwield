/** Host integration for native managed Sessions on the authenticated loopback channel. */
export {
    MAX_PLAN_REVIEW_IMAGE_BASE64,
    MAX_PLAN_REVIEW_IMAGE_PART,
    MAX_SESSION_SNAPSHOT_BYTES,
    REMOTE_SESSION_IDENTITY_ENTRY,
    validateSessionControlRequest,
    validateSessionRequest,
    type RemoteArtifactOptions,
    type RemotePlanReview,
    type RemotePlanReviewAppend,
    type RemotePlanReviewAttachmentQuery,
    type RemotePlanReviewImageBlock,
    type RemotePlanReviewImagePart,
    type RemotePlanSessionQuery,
    type RemoteRolloverOptions,
    type RemoteRolloverReceipt,
    type RemoteRolloverResult,
    type RemoteSessionConnection,
    type RemoteSessionControlRequest,
    type RemoteSessionControlResponse,
    type RemoteSessionRecords,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
    type RemoteSessionSummary,
} from "./remote/protocol.ts";
export { RemoteSessionControl, type RemoteSessionControlConnection } from "./remote/control-client.ts";
export {
    hasRemotePlanReviewAttachmentFields,
    hasRemotePlanReviewImageIndex,
    hasRemotePlanReviewImagePartData,
    hasRemotePlanReviewImagePartKeys,
    parseRemotePlanAssociation,
    parseRemotePlanSessionQuery,
    parseRemoteRolloverOptions,
    requireRemotePlanReviewImagePlaceholder,
    validateRemoteArtifactFields,
    validateRemotePlanReviewAppendFields,
    validateRemotePlanReviewAttachmentReadKeys,
    validateRemotePlanReviewFields,
    validateRemotePlanReviewImageBindings,
    validateRemoteSessionAppendCardinality,
} from "./remote/payloads.ts";
export {
    hasRemoteSessionAttachmentFields,
    parseRemoteSessionAttachment,
    parseRemoteSessionAttachmentReadAcknowledgement,
} from "./remote/attachment-payloads.ts";
export type { SessionAttachmentData } from "./image-attachment.ts";
