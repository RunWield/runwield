import { test } from "node:test";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertRemoteStorageAbsent, withRemoteRuntimeFixture } from "./testing/remote-runtime-test-fixture.ts";

test("a lost tool save reply resumes without repeating a project write", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const contexts: string[] = [];
        f.setModelResponseFactories([
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(fauxToolCall("read", { path: "sentinel.txt" }));
            },
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(
                    fauxToolCall("write", { path: "sentinel.txt", content: "one durable effect\n" }),
                );
            },
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(fauxText("Effect finished."));
            },
        ]);
        let interrupted = false;
        // The laptop saved the tool result. Drop only its network acknowledgement.
        f.policy.handle = async (input, path, response) => {
            if (
                path === "/session/request" &&
                input.kind === "append" &&
                "contents" in input &&
                input.contents.includes('"toolName":"write"')
            ) {
                interrupted = true;
                await response.text();
                return new Response("Lost append acknowledgement", { status: 503 });
            }
            return response;
        };
        const child = await f.start();
        await child.read();
        await child.send({ kind: "turn", text: "Read the sentinel and write exactly one durable effect." });
        const failed = await child.read();
        assert(failed.savedId, JSON.stringify(failed));
        const summary = (await f.control.list(failed.savedId))[0];
        assert(
            interrupted,
            `The intended fault was not reached: ${
                summary?.contents?.match(/\"errorMessage\":\"[^\"]*/)?.[0] || JSON.stringify(failed)
            }`,
        );
        assertEquals(failed.ok, false, JSON.stringify(failed));
        assertEquals(await fsReadFile(join(f.remoteProject, "sentinel.txt"), "utf8"), "one durable effect\n");
        assertEquals(await fsReadFile(join(f.projectRoot, "sentinel.txt"), "utf8"), "laptop initial\n");
        await child.close();
        f.policy.handle = undefined;
        const before = await fsStat(join(f.remoteProject, "sentinel.txt"));
        const requestCount = contexts.length;
        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "load", sessionId: failed.savedId });
        const resumed = await fresh.read();
        assertEquals(resumed.ok, true, resumed.error);
        assertEquals(resumed.savedId, failed.savedId);
        assertEquals(contexts.length, requestCount, "Loading saved history must not replay a model or tool call");
        assertEquals((await fsStat(join(f.remoteProject, "sentinel.txt"))).mtime, before.mtime);
        f.setModelResponseFactory((context) => {
            contexts.push(JSON.stringify(context));
            return fauxAssistantMessage(fauxText("Continue without repeating the saved edit."));
        });
        await fresh.send({ kind: "turn", text: "Continue without repeating earlier tools." });
        const continued = await fresh.read();
        assertEquals(continued.ok, true, continued.error);
        assertEquals(continued.savedId, failed.savedId);
        assertStringIncludes(contexts.at(-1) || "", "one durable effect");
        const saved = (await f.control.list(failed.savedId))[0].contents || "";
        const entries = saved.trim().split("\n");
        assertEquals(
            entries.filter((line) => line.includes('"role":"toolResult"') && line.includes('"toolName":"write"'))
                .length,
            1,
        );
        assertEquals((await fsStat(join(f.remoteProject, "sentinel.txt"))).mtime, before.mtime);
        await assertRemoteStorageAbsent(f);
    });
});
