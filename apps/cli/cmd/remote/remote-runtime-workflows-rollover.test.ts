import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { dirname, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { approvalHash } from "@runwield/plan-store";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { parseRemoteSessionTranscript, serializeSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import type { RemoteRolloverReceipt, RemoteSessionResponse } from "@runwield/session-runtime/remote";
import { postSessionRequest, sessionChannel } from "./testing/session-channel-fixture.ts";
import { REMOTE_SESSION_IDENTITY_ENTRY } from "@runwield/session-runtime/remote";
import {
    assertRemoteStorageAbsent,
    latch,
    within,
    withRemoteRuntimeFixture,
    withRemoteWorkflowFixture,
} from "./testing/remote-runtime-test-fixture.ts";

import {
    deliveryStore,
    executeDelivery,
    prepareDelivery,
    readWorkflowResult,
} from "./testing/remote-runtime-workflows-fixture.ts";

for (const fault of [
    "before commit",
    "lost receipt",
    "two failed requests",
    "one refused append",
    "two refused appends",
] as const) {
    test(`${fault.startsWith("two") ? "CORE-VAL-11" : "CORE-VAL-10"}: remote repair recovers after ${fault}`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            await prepareDelivery(f);
            const { plans } = deliveryStore(f);
            const draft = await plans.get("remote-delivery");
            await plans.approve(draft.id, approvalHash(draft.body));
            await writeFile(
                join(f.remoteProject, ".wld/settings.json"),
                JSON.stringify({
                    verification_command: "echo 'Remote repair fixture failure'; exit 1",
                    codereview: "none",
                }),
            );
            const client = await f.start();
            await client.read();
            await client.send({ kind: "turn", text: "Create the saved Session." });
            const { savedId } = await client.read();
            assert(savedId);
            await executeDelivery(f, client);
            let failed = 0;
            const failures = fault.startsWith("two") ? 2 : 1;
            if (fault === "lost receipt") {
                f.policy.handle = (request, _path, response) => {
                    if (request.kind !== "rollover" || !response.ok || failed) return Promise.resolve(response);
                    failed++;
                    return Promise.resolve(new Response("Missing repair rollover receipt", { status: 503 }));
                };
            } else if (fault.endsWith("append") || fault.endsWith("appends")) {
                let rolled = false;
                f.policy.before = (request) => {
                    if (request.kind === "rollover") rolled = true;
                    if (
                        rolled &&
                        request.kind === "append" &&
                        failed < failures &&
                        request.contents.includes('"type":"model_change"')
                    ) {
                        failed++;
                        return Promise.resolve(new Response("Laptop refused the repair model save", { status: 503 }));
                    }
                    return Promise.resolve(undefined);
                };
            } else {
                f.policy.before = (request) => {
                    if (request.kind !== "rollover" || failed >= failures) return Promise.resolve(undefined);
                    failed++;
                    return Promise.resolve(new Response("Laptop unavailable for repair rollover", { status: 503 }));
                };
            }
            const repairPrompts: string[] = [];
            f.setModelResponseFactory((context) => {
                repairPrompts.push(JSON.stringify(context.messages));
                return fauxAssistantMessage("I need help with the remote check.");
            });
            await client.send({ kind: "workflow-validate" });
            const result = await readWorkflowResult(client);
            assertEquals(result.result?.kind, "paused", JSON.stringify(result));
            assertEquals(failed, failures, JSON.stringify(result));
            if (failures === 2) {
                assert(result.result?.reason?.includes("Resume repair"));
                assertEquals(repairPrompts.length, 0);
                await client.send({ kind: "workflow-validate" });
                await readWorkflowResult(client);
            }
            assertEquals(repairPrompts.length, 1);
            assert(repairPrompts[0].includes("Remote repair fixture failure"));
            assertEquals((await plans.get(draft.id)).validationCounts?.ciRepairs, 1);
            assertEquals(
                f.store.listSessionTranscriptSegments(savedId).filter(({ kind }) => kind === "validation_repair")
                    .length,
                1,
            );
            await client.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}

test("CORE-TUI-NAME-1: a remote rename during first-message admission survives creation and resume", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Ready.")));
        const client = await f.start();
        await client.read();
        const admission = latch();
        const release = latch();
        f.policy.before = async (request) => {
            if (request.kind !== "create") return;
            admission.release();
            await release.promise;
        };
        try {
            await client.send({ kind: "rename", text: "Before submit" });
            assertEquals((await client.read()).name, "Before submit");
            await client.send({ kind: "turn-start", text: "Hello" });
            assertEquals((await client.read()).kind, "turn-started");
            await within(admission.promise);
            await client.send({ kind: "rename", text: "While saving" });
            assertEquals((await client.read()).name, "While saving");
        } finally {
            release.release();
        }
        const created = await client.read();
        assertEquals(created.ok, true, created.error);
        assertEquals(created.name, "While saving");
        assert(created.savedId);
        await client.close();
        const resumed = await f.start();
        await resumed.read();
        await resumed.send({ kind: "load", sessionId: created.savedId });
        const loaded = await resumed.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.name, "While saving");
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("runtime hydrates a saved transcript with the historical remote identity marker", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const sessionId = crypto.randomUUID();
        const seed = sessionChannel(f.control, await f.control.create(sessionId));
        const initial = await seed.send("hydrate", 0);
        assert(initial.selection);
        const header = parseRemoteSessionTranscript(initial.contents)[0];
        assert(header.type === "session");
        await seed.send(
            "append",
            1,
            serializeSessionTranscript([
                {
                    type: "custom",
                    id: "historical-identity",
                    parentId: null,
                    timestamp: header.timestamp,
                    customType: "runwield.remote_identity",
                    data: { projectId: initial.selection.projectId, currentSegmentId: initial.selection.segmentId },
                },
            ]),
        );
        await seed.send(
            "append",
            2,
            serializeSessionTranscript([
                {
                    type: "message",
                    id: "historical-message",
                    parentId: "historical-identity",
                    timestamp: header.timestamp,
                    message: {
                        role: "user",
                        content: [{ type: "text", text: "Saved before migration." }],
                        timestamp: Date.parse(header.timestamp),
                    },
                },
            ]),
        );
        await seed.close();
        const modelInputs: string[] = [];
        f.setModelResponseFactory((context) => {
            modelInputs.push(JSON.stringify(context.messages));
            return fauxAssistantMessage(fauxText("I see the old request."));
        });

        const client = await f.start();
        await client.read();
        await client.send({ kind: "load", sessionId });
        const loaded = await client.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.savedId, sessionId);
        assertEquals(loaded.piSessionId, initial.selection.piSessionId);
        await client.send({ kind: "turn", text: "Continue the historical conversation." });
        const continued = await client.read();
        assertEquals(continued.ok, true, continued.error);
        assert(modelInputs[0]?.includes("Saved before migration."));
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

for (const kind of ["execution", "semantic_repair"] as const) {
    test(`remote ${kind} rollover retries the same rollover receipt and resumes saved lineage`, async () => {
        await withRemoteRuntimeFixture(async (f) => {
            f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved remote response.")));
            const client = await f.start();
            assertEquals((await client.read()).kind, "ready");
            await client.send({ kind: "turn", text: "Predecessor request." });
            const first = await client.read();
            assertEquals(first.ok, true, first.error);
            assert(first.savedId);
            const id = first.savedId;
            const originalCount = (await f.control.list(id))[0].messageCount;
            const predecessor = f.store.getCurrentSessionSegment(id)!;
            const committed = latch();
            const returnReceipt = latch();
            let firstReceipt: RemoteSessionResponse | undefined;
            f.policy.handle = async (request, _path, response) => {
                if (request.kind === "rollover" && response.ok && !firstReceipt) {
                    firstReceipt = await response.clone().json();
                    committed.release();
                    await returnReceipt.promise;
                }
                return response;
            };
            await client.send({ kind: "rollover", segmentKind: kind, text: "Continue from saved evidence." });
            try {
                // The real HTTP reply is held after the laptop transaction, before remote hydration.
                await within(committed.promise);
                const successor = f.store.getCurrentSessionSegment(id)!;
                assert(successor.segmentId !== predecessor.segmentId);
                assertEquals(successor.lineageParentSegmentId, predecessor.segmentId);
                assertEquals(successor.kind, kind);
                assertEquals(dirname(successor.transcriptPath), dirname(predecessor.transcriptPath));
                const rollover = f.saves.findLast((request) => request.kind === "rollover");
                assert(rollover && firstReceipt);
                const connection = f.control.sessionConnection(rollover.operation);
                const retry = await postSessionRequest(connection, rollover);
                assertEquals(retry.status, 200);
                assertEquals(await retry.json(), firstReceipt);
                const receipt: RemoteRolloverReceipt = JSON.parse(firstReceipt.contents);
                assertEquals(receipt.result.successorSegmentId, successor.segmentId);
                assertEquals("transcriptPath" in receipt.result, false);
                const conflicting = await postSessionRequest(connection, {
                    ...rollover,
                    contents: JSON.stringify({ kind, continuation: { handoff: "Different handoff" } }),
                });
                assertEquals(conflicting.status, 409);
                await conflicting.text();
                const previous = await postSessionRequest(connection, {
                    ...rollover,
                    kind: "inspect",
                    sequence: rollover.sequence + 1,
                    contents: "",
                });
                assertEquals(previous.status, 409, "The rollover channel cannot continue on its predecessor");
                await previous.text();
                const saved = (await f.control.list(id))[0];
                assert(saved.contents?.includes("Predecessor request."));
                assert(!f.store.readSessionTranscript(successor).includes("Predecessor request."));
                assertEquals(saved.messageCount, originalCount);
            } finally {
                returnReceipt.release();
            }
            const rolled = await client.read();
            assertEquals(rolled.ok, true, rolled.error);
            assertEquals(rolled.rollover?.transcriptPath, "");
            await client.send({ kind: "turn", text: "Successor request." });
            const continued = await client.read();
            assertEquals(continued.ok, true, continued.error);
            assertEquals(continued.savedId, id);
            assertEquals(continued.piSessionId, rolled.rollover?.piSessionId);
            const [saved] = await f.control.list(id);
            const current = f.store.getCurrentSessionSegment(id);
            assert(current);
            const contents = f.store.readSessionTranscript(current);
            assert(saved.messageCount > originalCount);
            assert(saved.contents?.includes("Predecessor request."));
            assert(saved.contents?.includes("Successor request."));
            const entries = parseRemoteSessionTranscript(contents);
            assertEquals(
                saved.messageCount,
                originalCount + entries.filter((entry) => entry.type === "message").length,
            );
            const identity = entries.find(
                (entry) => entry.type === "custom" && entry.customType === REMOTE_SESSION_IDENTITY_ENTRY,
            );
            assert(identity?.type === "custom");
            assertEquals(identity.data, {
                projectId: rolled.rollover?.projectId,
                currentSegmentId: rolled.rollover?.successorSegmentId,
                piSessionId: rolled.rollover?.piSessionId,
            });
            assertEquals(entries[0].type === "session" && entries[0].id, rolled.rollover?.piSessionId);
            await client.send({
                kind: "rollover",
                segmentKind: kind === "execution" ? "semantic_repair" : "execution",
            });
            const secondRoll = await client.read();
            assertEquals(secondRoll.ok, true, secondRoll.error);
            assertEquals(secondRoll.rollover?.predecessorSegmentId, rolled.rollover?.successorSegmentId);
            assertEquals(f.store.listSessionTranscriptSegments(id).length, 3);
            const chained = (await f.control.list(id))[0];
            assertEquals(chained.messageCount, saved.messageCount);
            assert(chained.contents?.includes("Predecessor request."));
            assert(chained.contents?.includes("Successor request."));
            await client.close();
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "resume-command", sessionId: id });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.savedId, id);
            assertEquals(loaded.replayedUserMessages, ["Predecessor request.", "Successor request."]);
            await resumed.send({ kind: "turn", text: "Resumed successor request." });
            const result = await resumed.read();
            assertEquals(result.ok, true, result.error);
            assertEquals(result.savedId, id);
            assertEquals(result.piSessionId, secondRoll.rollover?.piSessionId);
            await resumed.close();
            assert((await f.control.list(id))[0].messageCount > saved.messageCount);
            await assertRemoteStorageAbsent(f);
        });
    });
}

test("a lost rollover acknowledgement closes the old channel and resume uses saved evidence", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved once.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Do not replay this predecessor." });
        const first = await client.read();
        assertEquals(first.ok, true, first.error);
        assert(first.savedId);
        const id = first.savedId;
        const predecessor = f.store.getCurrentSessionSegment(id)!;
        f.policy.handle = (request, _path, response) =>
            Promise.resolve(
                request.kind === "rollover" && response.ok ? new Response("lost receipt", { status: 503 }) : response,
            );
        await client.send({ kind: "rollover", segmentKind: "execution" });
        const failed = await client.read();
        assertEquals(failed.ok, false);
        assert(failed.error?.includes("Laptop Session save refused (503)"), failed.error || "missing failure");
        assertEquals(failed.savedId, id);
        await client.send({ kind: "turn", text: "Do not continue on a failed channel." });
        const denied = await client.read();
        assertEquals(denied.ok, false, denied.error);
        assertEquals(f.modelRequests.length, 1);
        const successor = f.store.getCurrentSessionSegment(id)!;
        assert(successor.segmentId !== predecessor.segmentId);
        const rollover = f.saves.findLast(({ kind }) => kind === "rollover");
        assert(rollover);
        const stale = await postSessionRequest(f.control.sessionConnection(rollover.operation), rollover);
        assertEquals(stale.status, 409);
        await stale.text();
        await client.close();
        f.policy.handle = undefined;
        const resumed = await f.start();
        await resumed.read();
        await resumed.send({ kind: "resume-command", sessionId: id });
        const loaded = await resumed.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.savedId, id);
        const saved = (await f.control.list(id))[0];
        assertEquals((saved.contents?.match(/Do not replay this predecessor\./g) || []).length, 1);
        assertEquals(f.modelRequests.length, 1, "Recovery cannot repeat the predecessor model turn");
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("a connection that closes after saving a rollover cannot hydrate its successor", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponse("Saved before the connection closed.");
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Start the saved predecessor." });
        const first = await client.read();
        assert(first.ok && first.savedId, first.error || "missing saved Session");
        const predecessor = f.store.getCurrentSessionSegment(first.savedId);
        assert(predecessor);
        const saved = latch();
        const acknowledge = latch();
        f.policy.handle = async (request, _path, response) => {
            if (request.kind === "rollover" && response.ok) {
                saved.release();
                await acknowledge.promise;
            }
            return response;
        };
        await client.send({ kind: "rollover", segmentKind: "execution" });
        try {
            await within(saved.promise);
            await f.dropConnection();
        } finally {
            acknowledge.release();
        }
        const failed = await client.read();
        assertEquals(failed.ok, false, failed.error);
        assertEquals(failed.savedId, first.savedId);
        await client.close();
        const successor = f.store.getCurrentSessionSegment(first.savedId);
        assert(successor && successor.segmentId !== predecessor.segmentId);
        assertEquals(f.store.listSessionTranscriptSegments(first.savedId).length, 2);
        const reconnect = await f.start();
        await reconnect.read();
        await reconnect.send({ kind: "load", sessionId: first.savedId });
        const loaded = await reconnect.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.piSessionId, successor.piSessionId);
        assertEquals(f.modelRequests.length, 1, "Reconnecting cannot repeat the predecessor turn");
        await assertRemoteStorageAbsent(f);
    });
});

test("remote rollover restores workflow and tutorial metadata and execution ownership on the next operation", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Context saved.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create the predecessor." });
        const first = await client.read();
        assertEquals(first.ok, true, first.error);
        assert(first.savedId);
        const name = "Laptop repair Session";
        await client.send({ kind: "rename", text: name });
        assertEquals((await client.read()).name, name);
        await client.send({ kind: "seed-rollover-context" });
        const seeded = await client.read();
        assertEquals(seeded.ok, true, seeded.error);
        await client.send({ kind: "rollover", segmentKind: "semantic_repair" });
        const rolled = await client.read();
        assertEquals(rolled.ok, true, rolled.error);
        assertEquals(rolled.name, name);
        const successor = f.store.getCurrentSessionSegment(first.savedId);
        assert(successor);
        const entries = parseRemoteSessionTranscript(f.store.readSessionTranscript(successor));
        assert(entries.some((entry) => entry.type === "session_info" && entry.name === name));
        assertEquals(rolled.workflowContext?.planName, "remote-rollover");
        assertEquals(rolled.tutorialContext?.shownExplanationIds, ["rollover"]);
        await client.send({ kind: "turn", text: "Continue with the saved workflow." });
        const continued = await client.read();
        assertEquals(continued.ok, true, continued.error);
        assertEquals(continued.activeWorkflow?.planName, "remote-rollover");
        assertEquals(continued.tutorialContext?.shownExplanationIds, ["rollover"]);
        await client.close();
        const resumed = await f.start();
        await resumed.read();
        await resumed.send({ kind: "load", sessionId: first.savedId });
        const loaded = await resumed.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.name, name);
        assertEquals(loaded.workflowContext?.planName, "remote-rollover");
        assertEquals(loaded.tutorialContext?.shownExplanationIds, ["rollover"]);
        await resumed.send({ kind: "turn", text: "Recover saved execution ownership." });
        const recovered = await resumed.read();
        assertEquals(recovered.ok, true, recovered.error);
        assertEquals(recovered.activeWorkflow?.planName, "remote-rollover");
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("two remote runtimes use the laptop model and one keeps its predecessor after the other rolls over", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        const modelInputs: string[] = [];
        f.setModelResponseFactories(
            Array.from({ length: 4 }, () => (context) => {
                modelInputs.push(JSON.stringify(context.messages));
                return fauxAssistantMessage(fauxText("Laptop model reply."));
            }),
        );
        const first = await f.start();
        const second = await f.start();
        await first.read();
        await second.read();
        await first.send({ kind: "turn", text: "Let's start on the predecessor." });
        const original = await first.read();
        assert(original.ok && original.savedId, original.error || "missing saved Session");
        const predecessor = f.store.getCurrentSessionSegment(original.savedId);
        assert(predecessor);
        await second.send({ kind: "load", sessionId: original.savedId });
        const loaded = await second.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.piSessionId, predecessor.piSessionId);
        await second.send({ kind: "turn", text: "Second channel before rollover." });
        const earlier = await second.read();
        assertEquals(earlier.ok, true, earlier.error);
        assertEquals(earlier.piSessionId, predecessor.piSessionId);

        await first.send({ kind: "rollover", segmentKind: "execution" });
        const rolled = await first.read();
        assert(rolled.ok && rolled.rollover, rolled.error || "missing rollover receipt");
        assertEquals(rolled.rollover.predecessorSegmentId, predecessor.segmentId);
        const successor = f.store.getCurrentSessionSegment(original.savedId);
        assert(successor && successor.piSessionId !== predecessor.piSessionId);
        await first.send({ kind: "turn", text: "Only the successor channel sees this." });
        const newer = await first.read();
        assertEquals(newer.ok, true, newer.error);
        assertEquals(newer.piSessionId, successor.piSessionId);
        await second.send({ kind: "turn", text: "Continue on the selected predecessor." });
        const continued = await second.read();
        assertEquals(continued.ok, true, continued.error);
        assertEquals(continued.savedId, original.savedId);
        assertEquals(continued.piSessionId, predecessor.piSessionId);

        assertEquals(f.modelRequests.length, 4);
        assert(modelInputs[1]?.includes("Let's start on the predecessor."));
        assert(modelInputs[2]?.includes("Only the successor channel sees this."));
        assert(modelInputs[3]?.includes("Second channel before rollover."));
        assert(modelInputs[3]?.includes("Continue on the selected predecessor."));
        assert(!modelInputs[3]?.includes("Only the successor channel sees this."));
        const oldContents = f.store.readSessionTranscript(predecessor);
        const newContents = f.store.readSessionTranscript(successor);
        assert(oldContents.includes("Continue on the selected predecessor."));
        assert(!oldContents.includes("Only the successor channel sees this."));
        assert(newContents.includes("Only the successor channel sees this."));
        assert(!newContents.includes("Continue on the selected predecessor."));
        assertEquals(f.store.getCurrentSessionSegment(original.savedId)?.segmentId, successor.segmentId);
        await assertRemoteStorageAbsent(f);
    });
});
