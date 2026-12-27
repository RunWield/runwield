import { liveSession } from "@runwield/session-runtime/live/host";
import process from "node:process";
import { test } from "node:test";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
    fauxAssistantMessage,
    fauxText,
    getSystemMessageText,
    type Message,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { captureForegroundProcess } from "@runwield/resources/process";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import {
    GUIDED_REVIEW_EVENT_PREFIX,
    parseGuidedReviewMetadataLine,
    parseGuidedReviewUsageEventLine,
    type GuidedReviewUsage,
} from "@runwield/browser-review/guided-review-protocol";
import { generateGuidedReview, runGuidedReviewCommand } from "./index.ts";

interface DeferredSignal {
    promise: Promise<void>;
    resolve: () => void;
}

function deferredSignal(): DeferredSignal {
    let resolve = () => {};
    const promise = new Promise<void>((next) => {
        resolve = next;
    });
    return { promise, resolve };
}

function estimateFauxTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

function contentToText(content: Message["content"]): string {
    if (typeof content === "string") return content;
    return content
        .map((block) => {
            if (block.type === "text") return block.text;
            if (block.type === "thinking") return block.thinking;
            if ("arguments" in block) return `${block.name}:${JSON.stringify(block.arguments)}`;
            return `[image:${block.mimeType}:${block.data.length}]`;
        })
        .join("\n");
}

function messageToText(message: Message): string {
    if (message.role === "system") {
        return [
            getSystemMessageText(message),
            ...(message.toolsRemoved?.map((tool) => `tool-:${JSON.stringify(tool)}`) ?? []),
            ...(message.toolsAdded?.map((tool) => `tool+:${JSON.stringify(tool)}`) ?? []),
        ]
            .filter((part) => part.length > 0)
            .join("\n");
    }
    if (message.role === "toolResult") {
        return [message.toolName, ...message.content.map((block) => contentToText([block]))].join("\n");
    }
    return contentToText(message.content);
}

function estimateFirstFauxUsage(context: TranscriptContext, output: string) {
    const parts = context.messages.map((message) => `${message.role}:${messageToText(message)}`);
    const inputTokens = estimateFauxTokens(parts.join("\n\n"));
    return {
        inputTokens: 0,
        outputTokens: estimateFauxTokens(output),
        cacheReadTokens: 0,
        cacheWriteTokens: inputTokens,
        costUsd: 0,
    };
}

test("guided-review emits the exact runtime usage frame before completing and cleans up its listener and Session", async () => {
    await withRuntimeCommandFixture(
        "guided-review-command-usage-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const reviewJson = JSON.stringify({
                schemaVersion: "1.0",
                title: "Fixture Guided Review",
                sections: [{ title: "Core", role: "core", blocks: [] }],
                everythingElse: [],
            });
            let expectedUsage = {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0,
            };
            setModelResponseFactory((context) => {
                expectedUsage = estimateFirstFauxUsage(context, reviewJson);
                return fauxAssistantMessage(fauxText(reviewJson));
            });
            process.chdir(projectRoot);
            let stdout = "";
            let stderr = "";
            const outputEvents: string[] = [];
            const usageWriteStarted = deferredSignal();
            const usageWriteReleased = deferredSignal();

            const command = runGuidedReviewCommand({
                readStdin: () => Promise.resolve("Generate the fixture Guided Review."),
                writeStdout: (text) => {
                    outputEvents.push("stdout");
                    stdout += text;
                },
                writeStderr: (text) => {
                    outputEvents.push("stderr");
                    stderr += text;
                    usageWriteStarted.resolve();
                    return usageWriteReleased.promise;
                },
            });

            await usageWriteStarted.promise;
            assertStringIncludes(stderr, GUIDED_REVIEW_EVENT_PREFIX);
            assertEquals(stdout, "");
            assertEquals(
                await Promise.race([
                    command.then(() => "completed"),
                    new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
                ]),
                "pending",
            );

            usageWriteReleased.resolve();
            const code = await command;

            const expectedFrame = { version: 2 as const, type: "usage" as const, usage: expectedUsage };
            assertEquals(code, 0);
            assertEquals(outputEvents, ["stderr", "stderr", "stdout"]);
            const [usageLine, metadataLine] = stderr.trim().split("\n");
            assertEquals(parseGuidedReviewUsageEventLine(usageLine), expectedFrame);
            const metadata = parseGuidedReviewMetadataLine(metadataLine);
            assertEquals(metadata?.provider, "runtime-command-fixture");
            assertEquals(metadata?.model, "fixture-model");
            assertEquals(typeof metadata?.thinkingLevel, "string");
            assertEquals(stdout, `${reviewJson}\n`);

            const store = openFileSessionStore();
            try {
                const project = store
                    .listSessionProjects()
                    .find((candidate) => candidate.registeredRoot === projectRoot);
                if (!project) throw new Error("Expected the guided-review command to create a Session project.");
                const sessions = await store.listProjectSessions(project.projectId);
                assertEquals(sessions.sessions.length, 1);
                const { runwieldSessionId } = sessions.sessions[0];
                const segment = store.getCurrentSessionSegment(runwieldSessionId);
                if (!segment) throw new Error("Expected a saved Guided Review transcript.");
                const replies = store
                    .readSessionTranscript(segment)
                    .split("\n")
                    .filter(Boolean)
                    .flatMap((line) => {
                        const entry = JSON.parse(line);
                        return entry.type === "message" && entry.message.role === "assistant"
                            ? entry.message.content
                            : [];
                    });
                assertEquals(
                    replies.some((block) => block.type === "text" && block.text === reviewJson),
                    true,
                );
                assertEquals(await liveSession.discover({ projectId: project.projectId, runwieldSessionId }), []);
            } finally {
                store.close();
            }
        },
    );
});

test("in-memory Guided Review resolves the native Guide and reports usage without opening a managed Session", async () => {
    await withRuntimeCommandFixture("guided-review-in-memory-", async ({ projectRoot, setModelResponseFactory }) => {
        const output = '{"title":"In-memory Guided Review"}';
        const prompt = "Generate the fixture Guided Review.";
        const observedPrompts: TranscriptContext["messages"][] = [];
        setModelResponseFactory((context) => {
            observedPrompts.push([...context.messages]);
            return fauxAssistantMessage(fauxText(output));
        });
        const measuredOutputTokens: GuidedReviewUsage["outputTokens"][] = [];

        const result = await generateGuidedReview(prompt, {
            cwd: projectRoot,
            inMemory: true,
            onUsage: (usage) => {
                measuredOutputTokens.push(usage.outputTokens);
            },
        });

        assertEquals(observedPrompts.length, 1);
        const messages = observedPrompts[0];
        assertStringIncludes(
            messages
                .filter((message) => message.role === "user")
                .map(messageToText)
                .join("\n"),
            prompt,
        );
        assertStringIncludes(
            messages
                .filter((message) => message.role === "system")
                .map(messageToText)
                .join("\n"),
            "You are the Guide — the read-mostly answer and orientation specialist",
        );
        assertEquals(result.stdout, output);
        assertEquals(result.provider, "runtime-command-fixture");
        assertEquals(result.model, "fixture-model");
        assertEquals(measuredOutputTokens, [estimateFauxTokens(output)]);
        const store = openFileSessionStore();
        try {
            assertEquals(
                store.listSessionProjects().some((project) => project.registeredRoot === projectRoot),
                false,
            );
        } finally {
            store.close();
        }
    });
});

test("importing the public native Agent turn entry leaves Session composition unloaded", async () => {
    const builderUrl = new URL("../../../../packages/session-runtime/native-session.ts", import.meta.url);
    const builderPath = await realpath(builderUrl);
    const cwd = fileURLToPath(new URL("../../../../", import.meta.url));

    const runProbe = (loadBuilder: boolean) =>
        captureForegroundProcess(process.execPath, {
            cwd,
            args: [
                "--no-env-file",
                "--no-install",
                "-e",
                `import { plugin } from "bun";
import { readFileSync, realpathSync, writeSync } from "node:fs";
import process from "node:process";
let loads = 0;
plugin({
    name: "count-native-session-loads",
    setup(build) {
        build.onLoad({ filter: /native-session[.]ts$/ }, ({ path }) => {
            if (realpathSync(path) === ${JSON.stringify(builderPath)}) loads++;
            return { contents: readFileSync(path, "utf8"), loader: "ts" };
        });
    },
});
process.on("exit", () => writeSync(1, String(loads)));
const turns = await import("@runwield/session-runtime/host/native-agent-turns");
if (typeof turns.runIsolatedAgentSession !== "function") throw new Error("Native turn host entry failed to load");
if (${loadBuilder}) {
    const builder = await import("@runwield/session-runtime/host/native-session");
    if (typeof builder.buildAgentSession !== "function") throw new Error("Native Session composition failed to load");
}`,
            ],
        });

    const [coldImport, positiveControl] = await Promise.all([runProbe(false), runProbe(true)]);
    const decode = new TextDecoder();
    assertEquals(coldImport.code, 0, decode.decode(coldImport.stderr));
    assertEquals(decode.decode(coldImport.stdout), "0");
    assertEquals(positiveControl.code, 0, decode.decode(positiveControl.stderr));
    assertEquals(decode.decode(positiveControl.stdout), "1");
});
