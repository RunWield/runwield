import { test } from "node:test";
import { mkdir, readFile as fsReadFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { Buffer } from "node:buffer";
import { saveImageAttachment } from "@runwield/session-runtime/persistence/host";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import { sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { recordApprovedReview, sessionChannel } from "./testing/session-channel-fixture.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
    assertRemoteStorageAbsent,
    assertSmallControlBodies,
    latch,
    largeReviewPng,
    within,
    withRemoteRuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";

test("remote SessionRuntime stays unsaved until the first submitted message", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const child = await f.start();
        const ready = await child.read();
        assertEquals(ready.kind, "ready");
        assertEquals(ready.managed, false);
        assertEquals(await f.control.list(), []);
        assertEquals(f.store.listSessionProjects(), []);
        assertEquals(
            f.controls.filter((entry) => entry.request.kind === "create"),
            [],
        );
        assertEquals(f.saves, []);
        assertSmallControlBodies(f);
        await assertRemoteStorageAbsent(f);
    });
});

test("a remote channel keeps its command checkout while another turn switches checkouts", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const linked = join(f.remoteHome, "catalog-linked");
        await git(f.remoteProject, ["worktree", "add", "-b", "catalog-linked", linked]);
        for (const [root, name] of [
            [f.remoteProject, "primary-only"],
            [linked, "linked-only"],
        ]) {
            const prompts = join(root, ".wld", "prompts");
            await mkdir(prompts, { recursive: true });
            await writeFile(join(prompts, `${name}.md`), `---\nagent: engineer\n---\n${name} body\n`);
        }
        f.setModelResponseFactories([() => fauxAssistantMessage(fauxText("Saved."))]);
        const owner = await f.start();
        await owner.read();
        await owner.send({ kind: "turn", text: "Save the catalog Session." });
        const initial = await owner.read();
        assert(initial.ok && initial.savedId);
        const sessionId = initial.savedId;
        const reader = await f.start();
        await reader.read();
        await reader.send({ kind: "load", sessionId });
        const loaded = await reader.read();
        assertEquals(loaded.ok, true, loaded.error);
        await reader.send({ kind: "catalog" });
        assertEquals((await reader.read()).promptNames?.includes("primary-only"), true);

        await owner.send({ kind: "blocker", catalogCheckout: linked });
        assertEquals((await owner.read()).ok, true);
        f.setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("fixture_blocker", {})),
            () => fauxAssistantMessage(fauxText("Settled.")),
        ]);
        try {
            await owner.send({ kind: "turn-start", text: "Switch commands during this turn." });
            assertEquals((await owner.read()).kind, "turn-started");
            await within(
                (async () => {
                    while (!(await stat(join(f.remoteProject, "block-started")).catch(() => null))) {
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                })(),
            );
            const [saved] = await f.control.list(sessionId);
            assertStringIncludes(saved.contents || "", linked);
            await owner.send({ kind: "catalog" });
            const live = await owner.read();
            assertEquals(live.promptNames?.includes("linked-only"), true, live.error);
            assertEquals(live.promptNames?.includes("primary-only"), false);
            const controlStart = f.controls.length;
            await reader.send({ kind: "catalog" });
            const independent = await reader.read();
            assertEquals(independent.promptNames?.includes("primary-only"), true, independent.error);
            assertEquals(independent.promptNames?.includes("linked-only"), false);
            assertEquals(f.controls.slice(controlStart), []);
        } finally {
            await writeFile(join(f.remoteProject, "block-release"), "release");
        }
        const settled = await owner.read();
        assertEquals(settled.ok, true, settled.error);
        await reader.send({ kind: "load", sessionId });
        const reopened = await reader.read();
        assertEquals(reopened.ok, true, reopened.error);
        await reader.send({ kind: "catalog" });
        const after = await reader.read();
        assertEquals(after.promptNames?.includes("linked-only"), true, after.error);
        assertEquals(after.promptNames?.includes("primary-only"), false);
        let submittedToModel = "";
        f.setModelResponseFactories([
            (context) => {
                submittedToModel = JSON.stringify(context.messages.findLast(({ role }) => role === "user"));
                return fauxAssistantMessage(fauxText("Retried after settlement."));
            },
        ]);
        await reader.send({ kind: "turn", text: "/linked-only use the settled checkout" });
        const retried = await reader.read();
        assertEquals(retried.ok, true, retried.error);
        assertStringIncludes(submittedToModel, "linked-only body");
        assertStringIncludes(submittedToModel, "use the settled checkout");
        assertSmallControlBodies(f);
    });
});

test("remote named turns use the selected checkout and refuse a foreign replacement", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const linked = join(f.remoteHome, "command-checkout");
        await git(f.remoteProject, ["worktree", "add", "-b", "command-checkout", linked]);
        for (const [root, title] of [
            [f.remoteProject, "Original command checkout"],
            [linked, "Winning command checkout"],
        ]) {
            const prompts = join(root, ".wld", "prompts");
            await mkdir(prompts, { recursive: true });
            await writeFile(join(prompts, "lease-check.md"), `---\nagent: engineer\n---\n${title}\n`);
        }
        const inputs: string[] = [];
        f.setModelResponseFactories(
            Array.from({ length: 3 }, () => (context) => {
                inputs.push(JSON.stringify(context.messages.findLast(({ role }) => role === "user")));
                return fauxAssistantMessage(fauxText("Done."));
            }),
        );
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Start the remote Session." });
        const initial = await client.read();
        assert(initial.ok && initial.savedId);
        const sessionId = initial.savedId;
        const owner = await f.start();
        await owner.read();
        await owner.send({ kind: "load", sessionId });
        assertEquals((await owner.read()).ok, true);
        await owner.send({ kind: "seed-rollover-context", catalogCheckout: linked });
        const seeded = await owner.read();
        assertEquals(seeded.ok, true, seeded.error);

        const reopened = await f.start();
        await reopened.read();
        await reopened.send({ kind: "load", sessionId });
        const loaded = await reopened.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.activeWorkflow?.executionCwd, linked);
        await reopened.send({ kind: "turn", text: "/lease-check use winning context", image: true });
        const named = await reopened.read();
        assertEquals(named.ok, true, named.error);
        assertStringIncludes(inputs[1], "Winning command checkout");
        assertStringIncludes(inputs[1], "use winning context");
        assertStringIncludes(inputs[1], '"type":"image"');
        assertEquals(inputs[1].includes("Original command checkout"), false);

        const parked = join(f.remoteHome, "command-checkout-parked");
        await rename(linked, parked);
        try {
            await mkdir(join(linked, ".wld", "prompts"), { recursive: true });
            await git(linked, ["init", "-b", "foreign"]);
            await writeFile(join(linked, ".wld", "prompts", "lease-check.md"), "Foreign command body");
            for (const session of [owner, reopened]) {
                await session.send({ kind: "turn", text: "/lease-check must not read a foreign checkout" });
                const denied = await session.read();
                assertEquals(denied.ok, false);
                assertStringIncludes(denied.error || "", "checkout no longer belongs to this Project");
            }
            assertEquals(inputs.length, 2);
            const saved = (await f.control.list(sessionId))[0].contents || "";
            assertEquals(saved.includes("Foreign command body"), false);
            assertEquals(saved.includes("must not read a foreign checkout"), false);
        } finally {
            await rm(linked, { recursive: true, force: true });
            await rename(parked, linked);
        }

        // The first channel did not adopt the other channel's workflow. Its successor has no checkout override.
        await client.send({ kind: "rollover", segmentKind: "execution" });
        const rolled = await client.read();
        assertEquals(rolled.ok, true, rolled.error);
        assert(rolled.rollover);
        await reopened.send({ kind: "load", sessionId });
        const successor = await reopened.read();
        assertEquals(successor.ok, true, successor.error);
        assertEquals(successor.piSessionId, rolled.rollover.piSessionId);
        await reopened.send({ kind: "turn", text: "/lease-check use the current segment" });
        const continued = await reopened.read();
        assertEquals(continued.ok, true, continued.error);
        assertEquals(continued.savedId, sessionId);
        assertEquals(continued.piSessionId, rolled.rollover.piSessionId);
        assertEquals(continued.activeWorkflow, null);
        assertStringIncludes(inputs[2], "Original command checkout");
        assertStringIncludes(inputs[2], "use the current segment");
        assertEquals(inputs[2].includes("Winning command checkout"), false);
        assertSmallControlBodies(f);
        await assertRemoteStorageAbsent(f);
    });
});

test("remote normal turns wait for laptop user-save acknowledgement and resume committed context under the same id", async () => {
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
                    fauxToolCall("write", { path: "sentinel.txt", content: "remote edited\n" }),
                );
            },
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(fauxText("Remote edit complete. Remember amber-741."));
            },
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(fauxText("Later turn keeps amber-741."));
            },
            (context) => {
                contexts.push(JSON.stringify(context));
                return fauxAssistantMessage(fauxText("Fresh process keeps amber-741 and the edit."));
            },
        ]);
        const saved = latch();
        const acknowledge = latch();
        f.policy.handle = async (input, path, response) => {
            if (
                path === "/session/request" &&
                input.kind === "append" &&
                "contents" in input &&
                input.contents.includes('"role":"user"')
            ) {
                saved.release();
                await acknowledge.promise;
            }
            return response;
        };
        const child = await f.start();
        await child.read();
        await child.send({ kind: "turn", text: "Read the sentinel, edit it, and remember amber-741." });
        let progressed = false;
        const firstReport = child.read().then((value) => {
            progressed = true;
            return value;
        });
        try {
            await within(saved.promise);
            // The real owner wrote the user entry, but the reverse HTTP boundary has not acknowledged it.
            assert(f.saves.some((entry) => entry.kind === "append" && entry.contents.includes("amber-741")));
            await new Promise((resolve) => setTimeout(resolve, 100));
            assertEquals(progressed, false, "The turn must not finish before the user save is acknowledged");
            assertEquals(contexts, []);
            assertEquals(
                f.saves.some((entry) => entry.contents.includes('"role":"assistant"')),
                false,
            );
            assertEquals(await fsReadFile(join(f.remoteProject, "sentinel.txt"), "utf8"), "remote initial\n");
        } finally {
            acknowledge.release();
        }
        const first = await firstReport;
        assertEquals(first.ok, true, first.error);
        assert(first.savedId);
        assertEquals(first.dormant, false);
        const firstEvidence = (await f.control.list(first.savedId))[0].contents || "";
        assert(
            contexts.length >= 3,
            `Normal turn did not reach the laptop model: ${
                firstEvidence.match(/\"errorMessage\":\"[^\"]*/)?.[0] || firstEvidence
            }`,
        );
        assertStringIncludes(contexts[1], "remote initial");
        assertEquals(await fsReadFile(join(f.remoteProject, "sentinel.txt"), "utf8"), "remote edited\n");
        assertEquals(await fsReadFile(join(f.projectRoot, "sentinel.txt"), "utf8"), "laptop initial\n");
        const evidence = (await f.control.list(first.savedId))[0];
        assert(evidence.contents);
        assertStringIncludes(evidence.contents, "Remote edit complete");
        assertStringIncludes(evidence.contents, '"role":"toolResult"');
        const controlStart = f.controls.length;
        await child.send({ kind: "turn", text: "What did we do earlier?" });
        const later = await child.read();
        assertEquals(later.ok, true, later.error);
        assertEquals(later.savedId, first.savedId);
        assertStringIncludes(contexts[3], "Remote edit complete");
        assertEquals(f.controls.slice(controlStart), [], "Continuing uses the existing channel");
        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "load", sessionId: first.savedId });
        const loaded = await fresh.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.savedId, first.savedId);
        await fresh.send({ kind: "turn", text: "Continue the saved conversation." });
        const resumed = await fresh.read();
        assertEquals(resumed.ok, true, resumed.error);
        assertEquals(resumed.savedId, first.savedId);
        assertStringIncludes(contexts[4], "Later turn keeps amber-741");
        assertStringIncludes(contexts[4], "remote initial");
        assertEquals((await f.control.list()).length, 1);
        assertSmallControlBodies(f);
        for (const exchange of f.controls) {
            if (exchange.request.kind !== "list") {
                const receipt = JSON.parse(exchange.response);
                assert(
                    Object.keys(receipt).every((key) => ["operation"].includes(key)),
                    exchange.response,
                );
                for (const forbidden of [
                    f.remoteProject,
                    f.projectRoot,
                    f.homeDir,
                    "proof",
                    "lockHandle",
                    "transcriptPath",
                ]) {
                    assertEquals(exchange.response.includes(forbidden), false, exchange.response);
                }
            }
        }
        await assertRemoteStorageAbsent(f);
    });
});

test("fresh remote runtime reads a laptop attachment through attachment-read after resume", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const contexts: string[] = [];
        f.setModelResponseFactory((context) => {
            contexts.push(JSON.stringify(context));
            return fauxAssistantMessage(fauxText("Image received."));
        });
        const child = await f.start();
        await child.read();
        await child.send({ kind: "turn", text: "Start a conversation for image storage.", image: true });
        const first = await child.read();
        assertEquals(first.ok, true, first.error);
        assert(first.savedId);
        const summary = (await f.control.list()).find((session) => session.id === first.savedId);
        assert(summary);
        const attachmentRef = summary.firstMessage.match(/attachment:[a-f0-9-]+/)?.[0];
        assert(attachmentRef, summary.firstMessage);
        const marker = `[Image attached: ${attachmentRef} image/png]`;
        assertStringIncludes(summary.firstMessage, marker);
        const hydrated = (await f.control.list(first.savedId))[0].contents;
        assert(hydrated);
        const entries: SessionEntry[] = hydrated
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const user = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
        assert(user?.type === "message" && user.message.role === "user");
        assert(Array.isArray(user.message.content));
        assertEquals(
            user.message.content.filter((block) => block.type === "text"),
            [
                {
                    type: "text",
                    text: `Start a conversation for image storage.\n\n${marker}`,
                },
            ],
        );
        assert(user.message.content.some((block) => block.type === "image"));
        assertStringIncludes(contexts[0], marker);
        assertStringIncludes(contexts[0], '"type":"image"');
        await child.send({ kind: "upload" });
        const uploaded = await child.read();
        const ref = uploaded.ref;
        assert(ref, JSON.stringify(uploaded));
        assert(ref.startsWith("attachment:"));
        assertEquals(uploaded.base64, "AQIDBA==");
        assertEquals(JSON.stringify(uploaded).includes(f.resources), false);
        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "load", sessionId: first.savedId });
        assertEquals((await fresh.read()).ok, true);
        await fresh.send({ kind: "image-read", sessionId: first.savedId, ref: attachmentRef });
        const submittedImage = await fresh.read();
        assertEquals(submittedImage.kind, "image-read", JSON.stringify(submittedImage));
        assertEquals(submittedImage.ref, attachmentRef);
        assertEquals(
            submittedImage.base64,
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        );
        await fresh.send({ kind: "image-read", sessionId: first.savedId, ref });
        const result = await fresh.read();
        assertEquals(result.kind, "image-read", JSON.stringify(result));
        assertEquals(result.base64, "AQIDBA==");
        assertEquals(result.ref, ref);
        assert(f.saves.some((entry) => entry.kind === "attachment-read" && entry.contents === ref));
        assertSmallControlBodies(f);
        await assertRemoteStorageAbsent(f);
    });
});

test("a managed remote successor reads a 17 MiB review image from its original Session segment", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Remote turn finished.")));
        const child = await f.start();
        await child.read();
        await child.send({ kind: "turn", text: "Open the saved Session for a review." });
        const first = await child.read();
        assertEquals(first.ok, true, first.error);
        assert(first.savedId);
        const runwieldSessionId = first.savedId;
        const original = f.store.getCurrentSessionSegment(runwieldSessionId);
        assert(original);
        const review = { planId: "image-review-plan", planName: "image-review", planningAgentName: "planner" };
        const smallPng = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
        );
        const bytes = largeReviewPng();
        const approvalImages = savePlanReviewImages(
            [
                {
                    name: "review evidence.png",
                    base64: bytes.toString("base64"),
                    mimeType: "image/png",
                },
            ],
            original,
        );
        assert(approvalImages);
        const unrelated = saveImageAttachment(
            { base64: smallPng.toString("base64"), mimeType: "image/png" },
            join(dirname(original.transcriptPath), `${original.piSessionId}_images`),
        );
        assert(unrelated.ref);
        const reviewChannel = sessionChannel(f.control, await f.control.begin(runwieldSessionId));
        await recordApprovedReview(reviewChannel, review, approvalImages);
        await reviewChannel.close();
        // Open a new channel to pick up the approval recorded by the review channel.
        await child.send({ kind: "load", sessionId: runwieldSessionId });
        const loaded = await child.read();
        assertEquals(loaded.ok, true, loaded.error);

        await child.send({ kind: "rollover", segmentKind: "execution" });
        const rolled = await child.read();
        assertEquals(rolled.ok, true, rolled.error);
        const successor = f.store.getCurrentSessionSegment(runwieldSessionId);
        assert(successor && successor.segmentId !== original.segmentId);
        await child.send({ kind: "turn", text: "Settle the successor segment." });
        const continued = await child.read();
        assertEquals(continued.ok, true, continued.error);

        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "image-read", sessionId: runwieldSessionId, planReviewImages: approvalImages });
        const read = await fresh.read();
        assertEquals(read.kind, "image-read", JSON.stringify(read));
        assertEquals(read.reviewImages, [
            {
                name: "review evidence.png",
                mimeType: "image/png",
                digest: sessionDigest(bytes),
                byteLength: bytes.length,
            },
        ]);
        const request = f.saves.findLast(({ kind }) => kind === "plan-review-attachment-read");
        assert(request);
        assertEquals(JSON.parse(request.contents), {
            segmentId: original.segmentId,
            ref: approvalImages.attachments[0].ref,
        });

        await fresh.send({
            kind: "image-read",
            sessionId: runwieldSessionId,
            planReviewImages: approvalImages,
            reviewImageTurn: "run",
        });
        const turn = await fresh.read();
        assertEquals(turn.kind, "image-read", JSON.stringify(turn));
        assertEquals(turn.providerImageDigest, sessionDigest(bytes), JSON.stringify(turn));
        assertEquals(turn.savedImageDigest, sessionDigest(bytes));
        const append = f.saves.findLast(({ kind }) => kind === "plan-review-append");
        assert(append);
        assert(append.contents.length < 4096);
        assertEquals(
            f.saves.some(({ kind }) => kind === "plan-review-image-part"),
            false,
        );
        const persisted = await fsReadFile(successor.transcriptPath, "utf8");
        assert(persisted.includes(bytes.toString("base64")));
        await fresh.send({ kind: "image-read", sessionId: runwieldSessionId, reviewImageTurn: "reload" });
        const reloaded = await fresh.read();
        assertEquals(reloaded.kind, "image-read", JSON.stringify(reloaded));
        assertEquals(reloaded.savedImageDigest, sessionDigest(bytes));

        const unapproved = {
            ...approvalImages,
            attachments: [
                {
                    ref: unrelated.ref,
                    name: "unrelated",
                    mimeType: "image/png",
                    digest: sessionDigest(smallPng),
                },
            ],
        };
        await fresh.send({ kind: "image-read", sessionId: runwieldSessionId, planReviewImages: unapproved });
        const rejected = await fresh.read();
        assertEquals(rejected.ok, false, JSON.stringify(rejected));
        assertStringIncludes(rejected.error || "", "refused (409)");
        assertSmallControlBodies(f);
        await assertRemoteStorageAbsent(f);
    });
});
