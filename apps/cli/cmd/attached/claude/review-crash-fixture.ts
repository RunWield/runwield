import fs from "node:fs";
import { mock } from "bun:test";
import type { AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";

const rename = fs.renameSync;
const marker = process.env.RUNWIELD_TEST_REVIEW_CRASH_MARKER;
if (!marker) throw new Error("The Attached review crash fixture requires a marker path.");

function renameWithReviewCrash(source: fs.PathLike, destination: fs.PathLike) {
    const path = String(destination);
    if (/[/\\]attached[/\\]workflows[/\\][a-f0-9-]{36}\.json$/.test(path)) {
        const record: AttachedWorkflowRecord = JSON.parse(fs.readFileSync(source, "utf8"));
        if (record.review?.status === "applied" && record.review.outcome?.kind === "approved" && record.plan) {
            fs.writeFileSync(marker!, record.plan.planId);
            process.kill(process.pid, "SIGKILL");
        }
    }
    return rename(source, destination);
}

mock.module("node:fs", () => ({ ...fs, renameSync: renameWithReviewCrash, default: fs }));
