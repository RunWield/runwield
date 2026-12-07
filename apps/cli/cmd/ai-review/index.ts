import process from "node:process";
import { agentRegistry } from "@runwield/agents";
import { getCwd } from "../../../../src/constants.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import {
    encodeGuidedReviewMetadata,
    encodeGuidedReviewUsageEvent,
    type GuidedReviewUsage,
} from "@runwield/browser-review/guided-review-protocol";

export interface AiReviewCommandIo {
    readStdin: () => Promise<string>;
    writeStdout: (text: string) => void | Promise<void>;
    writeStderr: (text: string) => void | Promise<void>;
}

interface RuntimeUsageEventLike {
    type: string;
    usage?: GuidedReviewUsage;
}

interface RuntimeUsageEvent extends RuntimeUsageEventLike {
    usage: GuidedReviewUsage;
}

async function readDefaultStdin(): Promise<string> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

async function writeDefaultStdout(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) =>
        process.stdout.write(text, (error) => (error ? reject(error) : resolve())),
    );
}

async function writeDefaultStderr(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) =>
        process.stderr.write(text, (error) => (error ? reject(error) : resolve())),
    );
}

function isRuntimeUsageEvent(event: RuntimeUsageEventLike): event is RuntimeUsageEvent {
    return event.type === RuntimeEventTypes.USAGE && Boolean(event.usage);
}

export function createAiReviewCliIo(): AiReviewCommandIo {
    return {
        readStdin: readDefaultStdin,
        writeStdout: writeDefaultStdout,
        writeStderr: writeDefaultStderr,
    };
}

export async function runAiReviewCommand(io: AiReviewCommandIo): Promise<number> {
    const prompt = await io.readStdin();
    if (!prompt.trim()) {
        await io.writeStderr("RunWield AI review requires a prompt on stdin.\n");
        return 1;
    }

    const runtime = createSessionRuntime({ ownerProcessKind: "workspace" });
    const { sessionId } = await runtime.createSession({
        cwd: getCwd(),
        agentName: agentRegistry.ids.primary.AI_REVIEWER,
    });
    const pendingUsageWrites: Promise<void>[] = [];
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event: RuntimeUsageEventLike) => {
        if (!isRuntimeUsageEvent(event)) return;
        pendingUsageWrites.push(
            Promise.resolve().then(() => io.writeStderr(encodeGuidedReviewUsageEvent(event.usage))),
        );
    });
    try {
        const result = await runtime.promptSession(sessionId, {
            initialRequest: prompt,
            emitInitialEvents: false,
        });
        await Promise.all(pendingUsageWrites);
        if (!result.ok) throw new Error(result.error || "AI review generation failed.");
        const output = await runtime.getLastAssistantText(sessionId);
        if (!output) throw new Error("RunWield AI review returned no assistant output.");
        const snapshot = runtime.getSessionSnapshot(sessionId);
        if (snapshot?.activeModel?.provider && snapshot.activeModel.model) {
            await io.writeStderr(
                encodeGuidedReviewMetadata({
                    provider: snapshot.activeModel.provider,
                    model: snapshot.activeModel.model,
                    thinkingLevel: snapshot.thinkingLevel,
                }),
            );
        }
        await io.writeStdout(`${output}\n`);
        return 0;
    } finally {
        unsubscribe();
        runtime.closeSession(sessionId);
    }
}
