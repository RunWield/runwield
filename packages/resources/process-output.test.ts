import { test } from "node:test";
import { assertEquals } from "../../test-support/assertions.ts";
import { processOutput } from "@runwield/resources/process";

function outputStream(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
        },
    });
}

test("combined capture saves both streams in the order their chunks are observed", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stderrController = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const stderr = new ReadableStream<Uint8Array>({
        start: stderrController.resolve,
    });
    const controller = await stderrController.promise;
    const saved: string[] = [];
    const capture = await processOutput.capture(
        outputStream(encoder.encode("out-1"), encoder.encode("out-2")),
        stderr,
        {
            tailBytes: 1024,
            sink(chunk) {
                const text = decoder.decode(chunk);
                saved.push(text);
                // Resolve the pending stderr read before capture requests the next stdout chunk.
                if (text === "out-1") {
                    controller.enqueue(encoder.encode("err-1"));
                    controller.close();
                }
                return Promise.resolve();
            },
        },
    );
    assertEquals(saved, ["out-1", "err-1", "out-2"]);
    assertEquals(capture.text, saved.join(""));
});

test("combined capture bounds UTF-8 text while the sink receives every original byte", async () => {
    const bytes = new TextEncoder().encode("é".repeat(50));
    const saved: number[] = [];
    const capture = await processOutput.capture(outputStream(bytes), outputStream(new Uint8Array()), {
        tailBytes: 11,
        sink(chunk) {
            saved.push(...chunk);
            return Promise.resolve();
        },
    });
    assertEquals(capture.text, "é".repeat(5));
    assertEquals(capture.totalBytes, 100);
    assertEquals(capture.truncated, true);
    assertEquals(saved, Array.from(bytes));
});

test("invalid UTF-8 replacement characters cannot exceed the delivered byte budget", async () => {
    const capture = await processOutput.capture(
        outputStream(new Uint8Array(50).fill(255)),
        outputStream(new Uint8Array()),
        {
            tailBytes: 11,
        },
    );
    assertEquals(new TextEncoder().encode(capture.text).byteLength <= 11, true);
    assertEquals(capture.totalBytes, 50);
    assertEquals(capture.truncated, true);
});

test("line trimming keeps complete final lines and marks omitted lines as truncated", () => {
    const result = processOutput.trimLines({ text: "first\nsecond\nlast\n", totalBytes: 18, truncated: false }, 2);
    assertEquals(result, { text: "second\nlast\n", totalBytes: 18, truncated: true });
    const partial = processOutput.trimLines({ text: "partial\nwhole\n", totalBytes: 100, truncated: true }, 200);
    assertEquals(partial, { text: "whole\n", totalBytes: 100, truncated: true });
});
