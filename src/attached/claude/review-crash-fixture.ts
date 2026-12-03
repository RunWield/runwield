import fs from "node:fs";
import { dirname } from "node:path";
import { mock } from "bun:test";
import process from "node:process";

interface ReceiptWrite {
    planId: string;
    registrationPending?: boolean;
    reviewAnswerDigest?: string;
    outcome: { status: string };
}

const rename = fs.renameSync;
const crashMarker = process.env.RUNWIELD_TEST_REVIEW_CRASH_MARKER ?? "";
if (!crashMarker) throw new Error("The Attached review crash fixture requires a marker path.");
let accepted: { path: string; planId: string } | undefined;

function renameWithReviewCrash(source: fs.PathLike, destination: fs.PathLike) {
    const path = String(destination);
    if (!/[/\\]operations[/\\][a-f0-9-]{36}\.json$/.test(path)) return rename(source, destination);

    const receipt: ReceiptWrite = JSON.parse(fs.readFileSync(source, "utf8"));
    if (
        accepted &&
        path !== accepted.path &&
        dirname(path) === dirname(accepted.path) &&
        receipt.planId === accepted.planId &&
        receipt.registrationPending &&
        !receipt.reviewAnswerDigest
    ) {
        // The browser committed its approval. Stop before the first readiness receipt can replace its file.
        fs.writeFileSync(crashMarker, accepted.planId);
        process.kill(process.pid, "SIGKILL");
    }
    rename(source, destination);
    if (receipt.reviewAnswerDigest && receipt.outcome.status === "completed") {
        accepted = { path, planId: receipt.planId };
    }
}

// Replace only the filesystem syscall before the MCP child loads RunWield.
mock.module("node:fs", () => ({ ...fs, renameSync: renameWithReviewCrash, default: fs }));
