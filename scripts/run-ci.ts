#!/usr/bin/env bun
import { getCwd } from "@runwield/resources/home";
import { openNativeFileLock } from "@runwield/resources/fs";
import { spawnNativeProcess } from "@runwield/resources/process";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { runWithSnip, writeSnipCommandResult } from "./run-with-snip.ts";

import process from "node:process";

export const STATIC_CHECK_TASKS = [
    "submodules:check",
    "check",
    "workspace:check",
    "desktop:check",
    "desktop:build",
    "lint",
    "plan-store:check",
    "doc-links:check",
    "docs:check",
    "skills:sync:check",
] as const;

export const PRE_TEST_TASKS = [
    ...STATIC_CHECK_TASKS,
    // The suites below skip the build their everyday tasks run first; building
    // here overlaps it with the checks instead of serializing it before tests.
    "workspace:build",
] as const;

export type CiTaskName = (typeof PRE_TEST_TASKS)[number] | "desktop:setup" | "test:suite" | "test:all:suite";

export interface CiTaskResult {
    name: CiTaskName;
    code: number;
    elapsedMs?: number;
}

export interface CiResult {
    exitCode: number;
    failures: CiTaskResult[];
}

export type ExecuteCiTask = (taskName: CiTaskName) => Promise<CiTaskResult>;

function failedStartResult(taskName: CiTaskName): CiTaskResult {
    return { name: taskName, code: 1 };
}

async function settleTask(taskName: CiTaskName, executeTask: ExecuteCiTask): Promise<CiTaskResult> {
    try {
        return await executeTask(taskName);
    } catch {
        return failedStartResult(taskName);
    }
}

function failedTasks(results: CiTaskResult[]): CiTaskResult[] {
    return results.filter((result) => result.code !== 0);
}

function printFailureSummary(failures: CiTaskResult[]): void {
    if (failures.length === 0) return;
    console.error("CI failed tasks:");
    for (const failure of failures) {
        console.error(`- ${failure.name}: exit ${failure.code}`);
    }
}

export interface CiOptions {
    sourceOnly?: boolean;
    staticOnly?: boolean;
}

export async function runCi(executeTask: ExecuteCiTask, options: CiOptions = {}): Promise<CiResult> {
    // CI must keep running after the display sleeps. -w also releases the assertion if this process exits.
    const sleepInhibitor =
        (process.platform === "win32" ? "windows" : process.platform) === "darwin"
            ? spawnNativeProcess("/usr/bin/caffeinate", {
                  args: ["-i", "-w", String(process.pid)],
                  stdin: "null",
                  stdout: "null",
                  stderr: "null",
                  cwd: getCwd(),
              })
            : null;
    try {
        // Provision the binary before build and checks start in parallel.
        const setup = await settleTask("desktop:setup", executeTask);
        if (setup.code !== 0) {
            printFailureSummary([setup]);
            return { exitCode: 1, failures: [setup] };
        }
        const tasksToRun = options.staticOnly ? STATIC_CHECK_TASKS : PRE_TEST_TASKS;
        const preTestRuns = tasksToRun.map((taskName) => settleTask(taskName, executeTask));
        const preTestResults = await Promise.all(preTestRuns);
        const preTestFailures = failedTasks(preTestResults);

        if (preTestFailures.length > 0 || options.staticOnly) {
            printFailureSummary(preTestFailures);
            return { exitCode: preTestFailures.length > 0 ? 1 : 0, failures: preTestFailures };
        }

        const testResult = await settleTask(options.sourceOnly ? "test:suite" : "test:all:suite", executeTask);
        const testFailures = failedTasks([testResult]);
        printFailureSummary(testFailures);
        return { exitCode: testResult.code, failures: testFailures };
    } finally {
        if (sleepInhibitor) {
            sleepInhibitor.kill("SIGTERM");
            await sleepInhibitor.status;
        }
    }
}

async function executeRuntimeTask(taskName: CiTaskName, failFast: boolean): Promise<CiTaskResult> {
    const start = performance.now();
    const args = ["run", "--silent", taskName];
    if (failFast && (taskName === "test:suite" || taskName === "test:all:suite")) args.push("--fail-fast");
    const result = await runWithSnip(process.execPath, args, {
        stdin: "inherit",
        failureLabel: `ci ${taskName}`,
        quietOnSuccess: true,
    });
    await writeSnipCommandResult(result);
    return { name: taskName, code: result.code, elapsedMs: performance.now() - start };
}

function formatElapsed(elapsedMs: number): string {
    if (elapsedMs < 1000) return `${Math.round(elapsedMs)}ms`;
    return `${(elapsedMs / 1000).toFixed(1)}s`;
}

async function runCli(cliArgs: string[]): Promise<number> {
    if (cliArgs.some((arg) => arg !== "--source-only" && arg !== "--static-only" && arg !== "--fail-fast")) {
        throw new Error("usage: bun run ci [--static-only] [--source-only] [--fail-fast]");
    }
    const start = performance.now();
    const timings: CiTaskResult[] = [];
    const result = await runCi(
        async (name) => {
            const task = await executeRuntimeTask(name, cliArgs.includes("--fail-fast"));
            timings.push(task);
            return task;
        },
        {
            sourceOnly: cliArgs.includes("--source-only"),
            staticOnly: cliArgs.includes("--static-only"),
        },
    );
    await fsWriteFile(
        ".ci-cache/ci-timings.json",
        JSON.stringify(
            {
                elapsedMs: performance.now() - start,
                tasks: timings,
            },
            null,
            2,
        ) + "\n",
    );
    if (result.exitCode === 0) console.log(`CI passed (${formatElapsed(performance.now() - start)})`);
    return result.exitCode;
}

if (import.meta.main) {
    await fsMkdir(".ci-cache", { recursive: true });
    // The build replaces the Workspace files that the running suite still needs.
    const lock = openNativeFileLock(".ci-cache/ci.lock");
    try {
        if (!lock.tryLockSync(true)) {
            console.log("Waiting for another CI run in this checkout to finish.");
            await lock.lock(true);
        }
        process.exitCode = await runCli(process.argv.slice(2));
    } finally {
        lock.close();
    }
}
