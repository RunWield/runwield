import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { projects } from "@runwield/projects";
import { ok as assert } from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { assertRemoteStorageAbsent, withRemoteWorkflowFixture } from "./testing/remote-runtime-test-fixture.ts";
import {
    ciRuns,
    executeDelivery,
    planDelivery,
    prepareDelivery,
    readOnlyEvidenceSnapshot,
    readWorkflowResult,
    scriptReviewAndRecord,
} from "./testing/remote-runtime-workflows-fixture.ts";

for (const evidenceAvailable of [true, false]) {
    test(`reconnect checks an unsaved publication result without replay (${evidenceAvailable ? "confirmed" : "uncertain"} evidence)`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            const upstream = await prepareDelivery(f);
            const client = await f.start();
            await client.read();
            const id = await planDelivery(f, client);
            const execution = await executeDelivery(f, client);
            scriptReviewAndRecord(f);
            let interrupted = false;
            f.policy.before = (request, path) => {
                if (
                    path === "/session/request" &&
                    request.kind === "append" &&
                    request.contents.includes('"outcome":"verified"')
                ) {
                    interrupted = true;
                    return Promise.resolve(new Response("unsaved-publication-result", { status: 503 }));
                }
                return Promise.resolve(undefined);
            };
            await client.send({ kind: "workflow-validate" });
            await readWorkflowResult(client);
            assert(interrupted, "Refuse the append before the laptop owner saves it");
            const commands = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(
                commands.split("\n").filter((line) => line.startsWith("push ")).length,
                1,
                "The publication already happened",
            );
            const saved = (await f.control.list(id))[0].contents || "";
            assert(
                !saved.includes('"outcome":"verified"'),
                "No successful publication result can be durable on the laptop",
            );
            assert(saved.includes("Implemented the remote change."));
            await f.dropConnection();
            await client.terminate();
            f.policy.before = undefined;
            const hiddenEvidence: Array<{ from: string; to: string }> = [];
            if (!evidenceAvailable) {
                const project = projects.inspect(f.remoteProject);
                assert(project);
                hiddenEvidence.push({
                    from: join(project.path, "plans", "remote-delivery"),
                    to: join(f.remoteHome, "unavailable-plan"),
                });
            }
            for (const item of hiddenEvidence) await rename(item.from, item.to);
            // Cleanup can finish before the terminal Session save. Keep Git registration intact for this crash window.
            if (execution.executionCwd !== f.remoteProject)
                await rename(execution.executionCwd!, join(f.remoteHome, "cleaned-execution"));
            const refs = await git(upstream, ["show-ref"]);
            const ci = await ciRuns(f);
            const models = f.modelRequests.length;
            const evidenceBefore = await readOnlyEvidenceSnapshot(f);
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "resume-command", sessionId: id });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.savedId, id);
            await resumed.send({ kind: "local-recovery" });
            const local = await resumed.read();
            assertEquals(
                local.publicationPhase === "published",
                loaded.workflowContext?.validationProgress?.outcome === "verified",
                "Remote reconnect must agree with local publication recovery for the same evidence",
            );
            assertEquals(
                loaded.workflowContext?.validationProgress?.outcome,
                evidenceAvailable ? "verified" : "paused",
                JSON.stringify(loaded),
            );
            if (!evidenceAvailable) {
                const uncertainty = loaded.workflowContext?.validationProgress?.message;
                assert(uncertainty, JSON.stringify(loaded));
                assert(uncertainty.includes("uncertain"), JSON.stringify(loaded));
                assert(
                    loaded.notices?.some((notice) => notice.includes(uncertainty)),
                    "The restored conversation must show the full uncertain publication result",
                );
            }
            assertEquals(await ciRuns(f), ci, "Reconnect cannot replay CI");
            assertEquals(f.modelRequests.length, models, "Reconnect cannot replay review, repair, or Recorder");
            assertEquals(await git(upstream, ["show-ref"]), refs);
            const after = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(
                after.split("\n").filter((line) => line.startsWith("push ")).length,
                1,
                "Reconnect cannot repeat push",
            );
            assertEquals(
                await readOnlyEvidenceSnapshot(f),
                evidenceBefore,
                "Reconnect cannot rewrite remote Plan, transition, publication, or Git evidence",
            );
            for (const item of hiddenEvidence) await rename(item.to, item.from);
            await resumed.send({ kind: "reload" });
            const checked = await resumed.read();
            assertEquals(checked.ok, true, checked.error);
            assertEquals(checked.workflowContext?.validationProgress?.outcome, "verified", JSON.stringify(checked));
            f.setModelMessages([
                fauxAssistantMessage(fauxText("Confirmed the recovered publication without repeating delivery.")),
            ]);
            await resumed.send({ kind: "turn", text: "Confirm the recovered publication. Do not repeat delivery." });
            const continued = await resumed.read();
            assertEquals(continued.ok, true, JSON.stringify(continued));
            assertEquals(await ciRuns(f), ci, "Confirmed publication must not repeat CI");
            assertEquals(f.modelRequests.length, models + 1, "Only the requested confirmation turn may run");
            assertEquals(await git(upstream, ["show-ref"]), refs);
            const continuedCommands = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(continuedCommands.split("\n").filter((line) => line.startsWith("push ")).length, 1);
            await resumed.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}
