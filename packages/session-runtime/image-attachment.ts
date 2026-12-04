/** An image carried by a user message or queued input, with optional persisted reference. */
export type ImageAttachment = {
    base64: string;
    mimeType: string;
    ref?: string;
    path?: string;
};
