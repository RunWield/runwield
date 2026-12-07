import { workflowMetrics } from "@runwield/workflow/metrics";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { planFixtureControllerPath } from "../../../../src/shared/testing/plan-state-fixture.ts";
import type { spawn } from "bun";
import fsPromises from "node:fs/promises";
import { readFileSync } from "node:fs";
import { mock } from "bun:test";

import type { PublicationAttempt } from "@runwield/workflow/publication";
import process from "node:process";
import { openPublication } from "@runwield/workflow/publication-runtime";

const [projectRoot, boundary, supplied] = process.argv.slice(2);
const attempt: PublicationAttempt | null = supplied
    ? JSON.parse(supplied)
    : await openPublication(projectRoot).attempt("attempt-demo").load();
if (!attempt) throw new Error("Publication fixture is missing");

if (boundary === "settlement-after-flush") {
    const store = checkoutPlanPublication.retainedCompletion;
    const completion = await store.open(projectRoot, attempt);
    if (!completion) throw new Error("Publication fixture is unverified");
    const controllerPath = planFixtureControllerPath(projectRoot, {
        planId: attempt.planId,
        planName: attempt.planName,
    });
    const nativeOpen = fsPromises.open;
    const now = Date.now;
    const deadline = now() + 5000;
    let flushed = false;
    const openWithExpiryOnFlush = async (...args: Parameters<typeof nativeOpen>) => {
        const file = await nativeOpen(...args);
        const [path] = args;
        if (typeof path === "string" && path.startsWith(`${controllerPath}.`) && path.endsWith(".tmp")) {
            const sync = file.sync.bind(file);
            file.sync = async () => {
                await sync();
                flushed = true;
            };
        }
        return file;
    };
    mock.module("node:fs/promises", () => ({ ...fsPromises, open: openWithExpiryOnFlush }));
    Date.now = () => (flushed ? deadline : now());
    await store.settleObservation(
        projectRoot,
        attempt,
        {
            eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
            historyEpoch: completion.historyEpoch,
            coverage: "complete",
        },
        deadline,
    );
    if (!flushed) throw new Error("The controller temporary file was never flushed");
    process.exit(0);
}

// Interrupt at the real Git subprocess boundary, without replacing publication
// storage, transition logic, or journal writes.
interface FixtureSpawnOptions {
    cmd: string[];
}
interface FixtureRuntime {
    spawn(options: FixtureSpawnOptions): ReturnType<typeof spawn>;
}
const runtime = Reflect.get(globalThis, "Bun") as FixtureRuntime;
const nativeSpawn = runtime.spawn.bind(runtime);
let metadataReads = 0;
let injectedFaults = 0;
runtime.spawn = (options) => {
    const [executable, ...args] = options.cmd;
    if (
        executable === "git" &&
        (boundary === "before"
            ? args[0] === "merge-base"
            : boundary === "after" && args[0] === "worktree" && args[1] === "remove")
    ) {
        process.kill(process.pid, "SIGKILL");
    }
    if (executable === "git" && args[0] === "show" && args[1] === `${attempt.artifactCommit}:docs/plans/demo.md`) {
        metadataReads++;
        const redundantRead = metadataReads === (boundary.endsWith("early") ? 1 : 2);
        if (boundary.startsWith("metadata-") && redundantRead) {
            injectedFaults++;
            if (boundary.includes("throw")) throw new Error("private filesystem diagnostic must not be retained");
            return nativeSpawn({
                ...options,
                cmd: [
                    process.execPath,
                    "-e",
                    `await Bun.sleep(5500); const child = Bun.spawn(${JSON.stringify(options.cmd)}, {stdin:"ignore", stdout:"inherit", stderr:"inherit"}); process.exit(await child.exited);`,
                ],
            });
        }
    }
    return nativeSpawn(options);
};
let coverageFaults = 0;
let coverageReadBlocked = false;
const nativeReadFile = fsPromises.readFile;
const controllerPath = planFixtureControllerPath(projectRoot, { planId: attempt.planId, planName: attempt.planName });
const readFileWithFault = async (...args: Parameters<typeof nativeReadFile>) => {
    if (args[0] === controllerPath && boundary.startsWith("coverage-")) {
        let recorded = false;
        try {
            recorded = readFileSync(workflowMetrics.projects.journalPath(projectRoot), "utf8").includes(
                '"event":"publication_confirmed"',
            );
        } catch {
            /* The journal has not been created yet. */
        }
        if (recorded) {
            coverageFaults++;
            if (boundary.includes("throw")) throw new Error("private controller filesystem diagnostic");
            // Keep the read unresolved until this process exits. Successful cleanup
            // proves the observation deadline detached it, independent of scheduler lag.
            coverageReadBlocked = true;
            await new Promise<void>(() => {});
        }
    }
    return await nativeReadFile(...args);
};
if (boundary.startsWith("coverage-"))
    mock.module("node:fs/promises", () => ({ ...fsPromises, readFile: readFileWithFault }));
const started = Date.now();
const result = await openPublication(projectRoot).resume(attempt).cleanup();
console.log(
    JSON.stringify({
        complete: result.complete,
        attempt: result.attempt,
        elapsedMs: Date.now() - started,
        metadataReads,
        injectedFaults,
        coverageFaults,
        coverageReadBlocked,
    }),
);
