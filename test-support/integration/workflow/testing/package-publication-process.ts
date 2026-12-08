/** Kill actual durable filesystem effects, then use the ordinary publication driver. */
import fs from "node:fs";
import promises from "node:fs/promises";
import { mock } from "bun:test";
import { rejects } from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const shutdown = new AbortController();
const rename = fs.renameSync;
mock.module("node:fs", () => ({
    ...fs,
    default: fs,
    renameSync(from: fs.PathLike, to: fs.PathLike) {
        rename(from, to);
        const path = String(to);
        if (
            config.crashAfter === "retained_input" &&
            path.includes("/plan-packages/publications/") &&
            path.endsWith(".json")
        )
            process.exit(86);
        if (path.endsWith("/plan.wld.json")) {
            const metadata = JSON.parse(fs.readFileSync(path, "utf8"));
            if (
                config.crashAfter === "parent_completion" &&
                metadata.planId === "parent" &&
                metadata.definition.status === "reviewed" &&
                metadata.definition.epicCompletionMode === "done_enough"
            )
                process.exit(86);
            if (config.crashAfter === "input_reference" && metadata.workflow?.publication) process.exit(86);
            if (
                config.crashAfter === "revalidation_reset" &&
                metadata.definition.status === "implemented" &&
                metadata.workflow?.publication
            )
                process.exit(86);
            if (config.crashAfter === "package_settlement" && metadata.workflow?.delivery) process.exit(86);
        }
    },
}));
const move = promises.rename;
const open = promises.open;
const coverageFixture = join(config.projectRoot, ".wld", "coverage-fixture");
let stalledCoveragePath: string | undefined;
let resumeCoverage: Promise<void> | undefined;
async function openWithCoverageStall(...args: Parameters<typeof open>) {
    const file = await open(...args);
    const path = String(args[0]);
    if (
        config.crashAfter === "stall_coverage_flush" &&
        path.split(/[\\/]/).includes("publication-coverage") &&
        path.endsWith(".tmp")
    ) {
        const sync = file.sync.bind(file);
        file.sync = async () => {
            await sync();
            if (!fs.readFileSync(path, "utf8").includes('"coverage": "complete"')) return;
            stalledCoveragePath = path;
            resumeCoverage = (async () => {
                await promises.writeFile(`${coverageFixture}.flushed`, "");
                while (!fs.existsSync(`${coverageFixture}.release`)) await sleep(25);
            })();
            await resumeCoverage;
        };
    }
    return file;
}
const write = promises.writeFile;
async function writeCopy(...args: Parameters<typeof promises.writeFile>) {
    await write(...args);
    if (config.crashAfter === "copy_write" && String(args[0]) === `${config.executionCwd}/docs/plans/one/context.md`)
        process.exit(86);
}
mock.module("node:fs/promises", () => ({
    ...promises,
    default: { ...promises, open: openWithCoverageStall, writeFile: writeCopy },
    open: openWithCoverageStall,
    writeFile: writeCopy,
    async rename(from: Parameters<typeof promises.rename>[0], to: Parameters<typeof promises.rename>[1]) {
        await move(from, to);
        if (String(to).endsWith("/worktrees.json")) {
            const registry = JSON.parse(fs.readFileSync(to, "utf8"));
            const attempt = registry.entries?.find(
                (entry: { id: string }) => entry.id === config.attemptId,
            )?.publication;
            if (config.crashAfter === "revalidation_intent" && attempt?.revalidation) process.exit(86);
            if (config.crashAfter === "candidate_receipt" && attempt?.phase === "candidate_sealed") process.exit(86);
            if (config.crashAfter === "artifact_receipt" && attempt?.phase === "artifacts_committed") process.exit(86);
            if (config.crashAfter === "abort_at_cleanup_receipt" && attempt?.phase === "cleanup_complete")
                shutdown.abort();
        }
    },
}));
if (config.crashAfter === "abort_at_cleanup_receipt") {
    const { openCheckoutWorkflow } = await import("@runwield/workflow/checkout");
    const { ValidationHostShutdown } = await import("@runwield/workflow/host-contract");
    const workflow = await openCheckoutWorkflow({ cwd: config.projectRoot, planName: config.planName });
    const attempt = await workflow.resumeAttempt({ attemptId: config.attemptId });
    await rejects(attempt.advanceHostValidation({ signal: shutdown.signal }), ValidationHostShutdown);
} else {
    const { runPublicationDriver } = await import("./publication-process-driver.ts");
    await runPublicationDriver(config);
    if (config.crashAfter === "stall_coverage_flush") {
        if (!resumeCoverage || !stalledCoveragePath) throw new Error("The complete coverage file was never flushed");
        await promises.writeFile(`${coverageFixture}.pruned`, "");
        await resumeCoverage;
        while (fs.existsSync(stalledCoveragePath)) await sleep(25);
    }
}
