import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { RuntimeMessageImage } from "./events.ts";

const NAMED_INVOCATION_CUSTOM_TYPE = "runwield.named_invocation";
const NAMED_INVOCATION_VERSION = 1;

type NamedInvocationKind = "prompt_template" | "skill";
export type NamedInvocationSource = "local" | "home" | "bundled" | "package" | "external";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface NamedInvocationProfile {
    agentName?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
}

export interface NamedInvocationPayload {
    version: 1;
    kind: NamedInvocationKind;
    compactInvocation: string;
    expandedRequest: string;
    imageReferences: RuntimeMessageImage[];
    source: {
        layer: NamedInvocationSource;
        name: string;
        packageSource?: string;
    };
    expansionDigest: string;
    profile: NamedInvocationProfile;
}

interface NamedInvocationEntry {
    type?: string;
    customType?: string;
    data?: NamedInvocationPayload;
}

interface HistoricNamedInvocationData {
    version?: number;
    compactInvocation?: string;
    expandedRequest?: string;
    imageReferences?: NamedInvocationImageReference[];
}

function isNamedInvocationEntry(entry: Pick<NamedInvocationEntry, "type" | "customType">): boolean {
    return entry.type === "custom" && entry.customType === NAMED_INVOCATION_CUSTOM_TYPE;
}

function readNamedInvocationPayload(entry: NamedInvocationEntry): NamedInvocationPayload | null {
    if (!isNamedInvocationEntry(entry) || entry.data?.version !== NAMED_INVOCATION_VERSION) return null;
    return entry.data;
}

function readHistoricNamedInvocationData(entry: SessionEntry): HistoricNamedInvocationData | null {
    if (entry.type !== "custom" || !isNamedInvocationEntry(entry)) return null;
    const data = entry.data as HistoricNamedInvocationData | null | undefined;
    return data?.version === NAMED_INVOCATION_VERSION ? data : null;
}

export function namedInvocationDisplayText(entry: NamedInvocationEntry) {
    const payload = readNamedInvocationPayload(entry);
    if (!payload) return "";
    if (payload.kind === "prompt_template") return payload.expandedRequest || payload.compactInvocation || "";
    return payload.compactInvocation || "";
}

export function namedInvocationCompactText(entry: NamedInvocationEntry) {
    return readNamedInvocationPayload(entry)?.compactInvocation || "";
}

export function readNamedInvocationText(entry: SessionEntry) {
    const data = readHistoricNamedInvocationData(entry);
    if (typeof data?.expandedRequest !== "string") return null;
    return {
        expandedRequest: data.expandedRequest,
        compactInvocation: typeof data.compactInvocation === "string" ? data.compactInvocation : "",
    };
}

export interface NamedInvocationImageReference {
    ref?: string;
    path?: string;
    mimeType: string;
}
export interface NamedInvocationContextData {
    version: number;
    expandedRequest: string;
    imageReferences: NamedInvocationImageReference[];
}
export function readNamedInvocationContextEntry(entry: SessionEntry): NamedInvocationContextData | null {
    const data = readHistoricNamedInvocationData(entry);
    if (!data || typeof data !== "object" || typeof data.expandedRequest !== "string") return null;
    const imageReferences = Array.isArray(data.imageReferences)
        ? data.imageReferences.filter(
              (image) => image !== null && typeof image === "object" && typeof image.mimeType === "string",
          )
        : [];
    return { version: NAMED_INVOCATION_VERSION, expandedRequest: data.expandedRequest, imageReferences };
}

export function namedInvocationImageReferences(entry: NamedInvocationEntry): RuntimeMessageImage[] {
    return readNamedInvocationPayload(entry)?.imageReferences.map((image) => ({ ...image })) || [];
}

export async function createNamedInvocationPayload(options: {
    kind: NamedInvocationKind;
    compactInvocation: string;
    expandedRequest: string;
    images: RuntimeMessageImage[];
    source: { layer: NamedInvocationSource; name: string; packageSource?: string };
    profile: NamedInvocationProfile;
}): Promise<NamedInvocationPayload> {
    return {
        version: NAMED_INVOCATION_VERSION,
        kind: options.kind,
        compactInvocation: options.compactInvocation,
        expandedRequest: options.expandedRequest,
        imageReferences: options.images.map((image) => ({
            ...(image.ref ? { ref: image.ref } : {}),
            ...(image.path ? { path: image.path } : {}),
            ...(image.base64 ? { base64: image.base64 } : {}),
            ...(image.mimeType ? { mimeType: image.mimeType } : {}),
        })),
        source: options.source,
        expansionDigest: await sha256Hex(options.expandedRequest),
        profile: options.profile,
    };
}

function appendNamedInvocationEntry(sessionManager: SessionManager, payload: NamedInvocationPayload): void {
    sessionManager.appendCustomEntry(NAMED_INVOCATION_CUSTOM_TYPE, payload);
}

export async function withNamedInvocationDisplayMessage<T>(
    sessionManager: SessionManager,
    payload: NamedInvocationPayload,
    body: () => Promise<T>,
    options: { persistModelChange?: boolean } = {},
): Promise<T> {
    const originalAppendMessage = sessionManager.appendMessage.bind(sessionManager);
    const modelWritableManager = sessionManager as SessionManager & {
        appendModelChange: (provider: string, modelId: string) => string;
    };
    const originalAppendModelChange = modelWritableManager.appendModelChange.bind(modelWritableManager);
    if (options.persistModelChange === false) {
        modelWritableManager.appendModelChange = () => "";
    }
    let captured = false;
    sessionManager.appendMessage = ((message: Parameters<SessionManager["appendMessage"]>[0]) => {
        if (!captured && isUserMessage(message)) {
            captured = true;
            const expandedContent = structuredClone(message.content);
            appendNamedInvocationEntry(sessionManager, payload);
            const userEntryId = originalAppendMessage(toCompactUserMessage(message, payload.compactInvocation));
            sessionManager.appendContextEdit(userEntryId, { content: expandedContent });
            return userEntryId;
        }
        return originalAppendMessage(message);
    }) as SessionManager["appendMessage"];
    try {
        return await body();
    } finally {
        sessionManager.appendMessage = originalAppendMessage;
        modelWritableManager.appendModelChange = originalAppendModelChange;
    }
}

async function sha256Hex(text: string) {
    const bytes = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];
type AppendableUserMessage = Extract<AppendableMessage, { role: "user" }>;

function isUserMessage(message: AppendableMessage): message is AppendableUserMessage {
    return typeof message === "object" && message !== null && "role" in message && message.role === "user";
}

function toCompactUserMessage(message: AppendableUserMessage, text: string): AppendableUserMessage {
    const cloned = structuredClone(message);
    const content = Array.isArray(cloned.content) ? cloned.content : [];
    const nonTextContent = content.filter((block) => block.type !== "text");
    cloned.content = [{ type: "text", text }, ...nonTextContent];
    return cloned;
}
