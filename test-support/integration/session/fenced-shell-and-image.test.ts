import { test } from "node:test";
import { equal, match, doesNotMatch, ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

test("two opens can run shell commands with independent persistence choices", async () => {
    await withRuntimeCommandFixture("local-shell-persistence-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const first = fixture.openRuntime("test", "persistent-shell");
        const second = fixture.openRuntime("test", "transient-shell");
        try {
            const transient = await second.runtime.runLocalShellCommand(second.adoptedSessionId, {
                command: "printf 'transient output'",
                persist: false,
            });
            ok(transient.ok && "output" in transient, JSON.stringify(transient));
            equal(transient.output, "transient output");
            const persisted = await first.runtime.runLocalShellCommand(first.adoptedSessionId, {
                command: "printf 'saved output'",
                persist: true,
            });
            ok(persisted.ok && "output" in persisted, JSON.stringify(persisted));
            equal(persisted.output, "saved output");
            const transcript = await readFile(fixture.transcriptPath, "utf8");
            match(transcript, /saved output/);
            doesNotMatch(transcript, /transient output/);
        } finally {
            await first.close();
            await second.close();
            await fixture.cleanup();
        }
    });
});

test("each open can persist an image in the selected segment without replacing the other image", async () => {
    await withRuntimeCommandFixture("local-image-persistence-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const first = fixture.openRuntime("test", "first-image");
        const second = fixture.openRuntime("test", "second-image");
        try {
            const [a, b] = await Promise.all([
                first.runtime.persistSessionImage(first.adoptedSessionId, {
                    base64: btoa("first image bytes"),
                    mimeType: "image/png",
                }),
                second.runtime.persistSessionImage(second.adoptedSessionId, {
                    base64: btoa("second image bytes"),
                    mimeType: "image/png",
                }),
            ]);
            ok("path" in a && a.path && "path" in b && b.path, JSON.stringify({ a, b }));
            equal(await readFile(a.path, "utf8"), "first image bytes");
            equal(await readFile(b.path, "utf8"), "second image bytes");
        } finally {
            await first.close();
            await second.close();
            await fixture.cleanup();
        }
    });
});
