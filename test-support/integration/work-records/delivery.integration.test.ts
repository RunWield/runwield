import { test } from "node:test";
import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rename } from "node:fs/promises";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { getHomeDir, getCwd } from "@runwield/resources/home";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";

async function fixture() {
    const root = await mkdtemp(join(getHomeDir(), "delivery-record-"));
    const project = await projects.open(root);
    const { plans, workRecords } = openPlanStore(project);
    const plan = await plans.write({ name: "new-work", body: "# Replace the old process" });
    const writer = await plans.lock(plan.id, "test");
    await plans.advance(writer, { type: "user_verify", note: "Checked on device", at: "2026-12-15T01:00:00Z" });
    await plans.unlock(writer);
    return { root, project, plan, plans, workRecords };
}

test("separate Recorder processes save one result and retries retain the user's edits after a move", async () => {
    const { root, project, plan, workRecords } = await fixture();
    const program = `
        import {openWorkRecordRecording} from "@runwield/workflow/work-record-recording";
        const recorder=openWorkRecordRecording(process.argv[1],{async runRecorder({acceptSections}){
            const sections=await acceptSections({title:"On device",summary:process.argv[3]});
            return {kind:"submitted",sections};
        }});
        const result=await recorder.retry(process.argv[2]);
        if(result.status!=="generated" && result.status!=="linked")throw Error(result.message);
        console.log(result.recordId);
    `;
    const run = async (cwd: string, summary: string) => {
        const { stdout } = await promisify(execFile)(
            execPath,
            ["--no-env-file", "--no-install", "-e", program, cwd, plan.id, summary],
            { cwd: getCwd(), env: { ...env, HOME: getHomeDir() }, timeout: 12000 },
        );
        return stdout.trim();
    };
    const [a, b] = await Promise.all([run(root, "alpha"), run(root, "beta")]);
    equal(a, b);
    const records = await workRecords.list(true);
    equal(records.length, 1);
    equal(records[0].id, a);
    equal(records[0].completionMode, "user_verified");
    match(records[0].body, /alpha|beta/);
    await workRecords.write({ id: a, body: "Corrected by the user" });
    const moved = root + "-moved";
    await rename(root, moved);
    equal((await projects.open(moved)).id, project.id);
    equal(await run(moved, "duplicate"), a);
    equal((await workRecords.get(a)).body, "Corrected by the user");
});

test("a failed or canceled Recorder does not hide a Plan from backfill", async () => {
    const { root, plan, workRecords } = await fixture();
    const signal = new AbortController();
    const recording = openWorkRecordRecording(root, {
        signal: signal.signal,
        async runRecorder({ acceptSections }) {
            await rejects(acceptSections({ title: " ", summary: "text" }), /non-empty/);
            signal.abort();
            const sections = await acceptSections({ title: "Ready", summary: "Do not save" });
            return { kind: "submitted", sections };
        },
    });
    equal((await recording.retry(plan.id)).status, "failed");
    deepEqual(await workRecords.list(true), []);
    const retry = openWorkRecordRecording(root, {
        runRecorder() {
            return Promise.resolve({ kind: "submitted", sections: { title: "Passed", summary: "Saved on retry" } });
        },
    });
    deepEqual(
        (await retry.previewBackfill()).map((item) => item.id),
        [plan.id],
    );
    equal((await retry.retry(plan.id)).status, "generated");
    deepEqual(await retry.previewBackfill(), []);
});

test("competing supersession approvals preserve a single decision and leave unrelated records searchable", async () => {
    const { project, workRecords } = await fixture();
    const original = await workRecords.write({ name: "before", body: "first outcome" });
    const proposals = [{ recordId: original.id, reason: "replaced by the next delivery" }];
    const a = await workRecords.write({ name: "a", body: "second outcome", proposals });
    const b = await workRecords.write({ name: "b", body: "third outcome", proposals });
    const answers = await Promise.allSettled(
        [a, b].map((item) => openPlanStore(project).workRecords.decide(item.id, original.id, "confirm")),
    );
    equal(answers.filter((r) => r.status === "fulfilled").length, 1);
    const winner = (await workRecords.get(original.id)).supersededBy;
    ok(winner === a.id || winner === b.id);
    const other = winner === a.id ? b : a;
    await workRecords.decide(other.id, original.id, "reject");
    deepEqual(await workRecords.pendingProposals(), []);
    ok(!(await workRecords.search("first outcome")).some(({ id }) => id === original.id));
    equal((await workRecords.search("first outcome", true))[0].id, original.id);
    equal((await workRecords.search("outcome")).length, 2);
    await workRecords.archive(winner);
    deepEqual(await workRecords.previewPrune(0, 0), []);
    equal((await workRecords.get(original.id)).supersededBy, winner);
});

test("exiting immediately after the Recorder accepts a submission leaves one recoverable Work Record", async () => {
    const { root, plan, workRecords } = await fixture();
    const program = `
        import {openWorkRecordRecording} from "@runwield/workflow/work-record-recording";
        const recording=openWorkRecordRecording(process.argv[1],{async runRecorder({acceptSections}){
            await acceptSections({title:"First",summary:"Saved before disconnect"});
            process.exit(0);
        }});
        await recording.retry(process.argv[2]);
        process.exit(1);
    `;
    await promisify(execFile)(execPath, ["--no-env-file", "--no-install", "-e", program, root, plan.id], {
        cwd: getCwd(),
        env: { ...env, HOME: getHomeDir() },
        timeout: 12000,
    });
    const saved = await workRecords.list(true);
    equal(saved.length, 1);
    match(saved[0].body, /Saved before disconnect/);
    const retry = openWorkRecordRecording(root, {
        runRecorder() {
            return Promise.reject(new Error("Unexpected second turn"));
        },
    });
    const result = await retry.retry(plan.id);
    if (result.status !== "linked") throw Error(result.message);
    equal(result.recordId, saved[0].id);
    equal((await workRecords.list(true)).length, 1);
});
