import { requireSupportedBun } from "./check-bun-runtime.ts";
import { tmpdir } from "node:os";
import {
    copyFile as fsCopyFile,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readdir as fsReaddir,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
/**
 * Runs the test suite with each file in its own process and disposable home.
 *
 * Each file gets a fresh HOME, temporary directory and Mnemoteca database, even
 * when worker slots are reused. Only dependency caches and immutable fixture
 * templates may be shared. Mutable settings, stores, registries and locks stay
 * isolated; process-global environment or cwd changes cannot affect other files.
 *
 * Usage:
 *   bun scripts/run-tests.ts                    isolated run of every test file
 *   bun scripts/run-tests.ts --isolated <paths>  isolated run of matching files
 *
 * `--exclude <path>` removes matching files from discovery. `bun run test`
 * excludes the Golden portfolio; `bun run ci` includes source and Golden tests.
 * Type checking is a separate `bun run check` gate.
 *
 * Bun refuses legacy runtime permission flags instead of silently dropping
 * their restrictions. Only the frozen, installed dependency graph is used.
 */
import { retainTestEvidence } from "./retain-test-evidence.ts";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";
import { listCiFiles } from "./ci-files.ts";
import { REMOTE_COMPILE_TEST_NAME } from "./compile-command-test-name.ts";
import { runBoundedTest } from "./run-with-snip.ts";
import {
    mergeTestTimings,
    orderTestsByTiming,
    readTestTimings,
    writeTestTimings,
    type ObservedTestTiming,
} from "./test-timings.ts";

export interface RunnerArguments {
    /** Absolute file or directory paths to drop from discovery. */
    excludedPaths: string[];
    /** Stop scheduling files after the first failure. */
    failFast: boolean;
    /** Timing history input and output path. */
    timingsFile: string | undefined;
    /** One-based shard index/count. */
    shard: string | undefined;
    /** Directory for per-test JUnit reports. */
    reportDir: string | undefined;
    /** Test name substring or /regular expression/. */
    filter: string | undefined;
    /** Every remaining argument, in the order it was given. */
    rest: string[];
}

export interface SuiteOptions {
    failFast?: boolean;
    timingsFile?: string;
    reportDir: string;
    shard?: string;
    filter?: string;
}

interface TestFileFailure {
    file: string;
    failureLogPath: string;
}

export interface TestSandboxEnvironment extends Record<string, string> {
    WLD_TEST_SANDBOX_HOME: string;
}

const TEST_FILE_TIMEOUT_MS = Number(process.env.WLD_TEST_FILE_TIMEOUT_MS || 10 * 60 * 1000);
if (!Number.isSafeInteger(TEST_FILE_TIMEOUT_MS) || TEST_FILE_TIMEOUT_MS < 1)
    throw new Error("WLD_TEST_FILE_TIMEOUT_MS must be a positive integer.");
const REPO_ROOT = dirname(dirname(fromFileUrl(import.meta.url)));
const PLANNOTATOR_ROOT = join(REPO_ROOT, "third_party", "plannotator");
const TEST_FILE_PATTERN = /(^|\/)(test|.+[._]test)\.(js|mjs|jsx|ts|tsx|mts)$/;
const SKIP_DIRS = new Set([
    "node_modules",
    "third_party",
    "dist",
    "bin",
    "_fresh",
    ".git",
    ".astro",
    ".history",
    ".wld",
]);

async function* findTestFiles(dir: string): AsyncGenerator<string> {
    for await (const entry of await fsReaddir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            yield* findTestFiles(join(dir, entry.name));
        } else if (!entry.name.startsWith("__debug") && TEST_FILE_PATTERN.test(entry.name)) {
            // Throwaway debug harnesses (files starting with `__debug`) never run in the
            // discovered suite; they are diagnosis scratch and may fail by design. Run one
            // explicitly by passing its path as an argument.
            yield join(dir, entry.name);
        }
    }
}

export async function createSandboxEnv(sandboxRoot: string, name: string): Promise<TestSandboxEnvironment> {
    const home = join(sandboxRoot, name);
    const temp = join(home, "tmp");
    await Promise.all([
        fsMkdir(join(home, ".wld"), { recursive: true }),
        fsMkdir(join(home, "AppData", "Roaming"), { recursive: true }),
        fsMkdir(join(home, "AppData", "Local"), { recursive: true }),
        fsMkdir(join(home, "ProgramData"), { recursive: true }),
        fsMkdir(temp, { recursive: true }),
        fsMkdir(join(home, ".config"), { recursive: true }),
        fsMkdir(join(home, ".cache"), { recursive: true }),
        fsMkdir(join(home, ".local", "share"), { recursive: true }),
    ]);
    // Reuse installed ML dependencies unless running in FTS-only mode.
    // Otherwise each isolated file downloads the same models before it can index a Work Record.
    const ftsOnly = /^(1|true|yes|on)$/i.test((process.env.MNEMOTECA_FTS_ONLY || "").trim());
    const sourceHome = ftsOnly ? undefined : process.env.HOME || process.env.USERPROFILE;
    if (sourceHome) {
        const runtime = join(home, ".local", "share", "mnemoteca");
        await fsMkdir(runtime, { recursive: true });
        for (const name of ["lib", "models"]) {
            const source = join(sourceHome, ".local", "share", "mnemoteca", name);
            try {
                if ((await fsStat(source)).isDirectory())
                    await fsSymlink(source, join(runtime, name), process.platform === "win32" ? "junction" : "dir");
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
        }
    }
    if (process.platform === "win32") {
        await fsWriteFile(join(home, ".gitconfig"), "[core]\n\tlongpaths = true\n");
    }
    // WLD_TEST_SANDBOX_HOME is the marker packages/resources/home.ts refuses to run without.
    return {
        HOME: home,
        USERPROFILE: home,
        ...(process.platform === "win32" ? { GIT_CONFIG_GLOBAL: join(home, ".gitconfig") } : {}),
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        ProgramData: join(home, "ProgramData"),
        WLD_TEST_SANDBOX_HOME: home,
        MNEMOTECA_DB_PATH: join(home, "mnemoteca-test.db"),
        SNIP_DB_PATH: join(home, "snip-tracking.db"),
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_DATA_HOME: join(home, ".local", "share"),
    };
}

export function parseRunnerArguments(args: string[]): RunnerArguments {
    const excludedPaths: string[] = [];
    const rest: string[] = [];
    let failFast = false;
    let filter;
    let timingsFile;
    let reportDir;
    let shard = process.env["WLD_TEST_SHARD"];
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--filter" || arg.startsWith("--filter=")) {
            filter = arg === "--filter" ? args[++index] : arg.slice("--filter=".length);
            if (filter === undefined || filter.startsWith("--")) throw new Error("--filter requires a value.");
            continue;
        }
        if (arg === "--fail-fast") {
            failFast = true;
            continue;
        }
        if (arg === "--shard") {
            shard = args[++index];
            if (!shard) throw new Error("--shard requires index/count.");
            continue;
        }
        if (arg === "--report-dir") {
            const value = args[++index];
            if (!value) throw new Error("--report-dir requires a path.");
            reportDir = resolve(REPO_ROOT, value);
            continue;
        }
        if (arg === "--timings-file") {
            const value = args[++index];
            if (!value) throw new Error("--timings-file requires a path.");
            timingsFile = resolve(REPO_ROOT, value);
            continue;
        }
        if (arg !== "--exclude") {
            rest.push(arg);
            continue;
        }
        const value = args[++index];
        if (!value) throw new Error("--exclude requires a test file or directory.");
        excludedPaths.push(resolve(REPO_ROOT, value));
    }
    return { excludedPaths, failFast, timingsFile, reportDir, shard, filter, rest };
}

/**
 * Assign every file exactly once, independent of each runner's timing cache.
 * Sorting before round-robin assignment makes filesystem traversal irrelevant.
 */
export function selectTestShard(files: string[], shard: string | undefined) {
    if (!shard) return files;
    const match = /^(\d+)\/(\d+)$/.exec(shard);
    const index = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < index) {
        throw new Error(`Invalid test shard ${shard}; expected index/count with 1 <= index <= count.`);
    }
    return [...files].sort().filter((_file, position) => position % count === index - 1);
}

function isPathAtOrBelow(root: string, file: string) {
    if (file === root) return true;
    const child = relative(root, file);
    return (
        child !== "" &&
        child !== "." &&
        !child.startsWith("..") &&
        !child.startsWith("/") &&
        !/^[A-Za-z]:[\\/]/.test(child)
    );
}

function isExcluded(file: string, excludedPaths: string[]) {
    return excludedPaths.some((excluded) => isPathAtOrBelow(excluded, file));
}

/**
 * Read the Bun reporter's summary and require recorded test cases.
 * Assertions may be zero for node:assert tests, so they are not a completion signal.
 */
function readBunTestReport(xml: string) {
    const markup = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, "");
    const summary = /<testsuites\b([^>]*)>/.exec(markup)?.[1];
    if (!summary || !/<\/testsuites>\s*$/.test(markup)) throw new Error("Incomplete Bun JUnit report.");

    const count = (name: string) => {
        const value = new RegExp(`(?:^|\\s)${name}="(\\d+)"`).exec(summary)?.[1];
        if (value === undefined) throw new Error(`Missing JUnit ${name} count.`);
        return Number(value);
    };
    const tests = count("tests");
    const skipped = count("skipped");
    if (tests === 0 || tests !== [...markup.matchAll(/<testcase\b/g)].length || skipped > tests) {
        throw new Error("JUnit report contains no tests or inconsistent test counts.");
    }
    return { tests, skipped, failures: count("failures") };
}

async function prepareCrossCompileCache(sandboxRoot: string): Promise<string> {
    const { getCwd, getHomeDir } = await import("@runwield/resources/home");
    const cache = resolve(
        getCwd(),
        process.env.BUN_INSTALL_CACHE_DIR || join(getHomeDir(), ".bun", "install", "cache"),
    );
    const entry = join(sandboxRoot, "warm-bun-cache.ts");
    await fsWriteFile(entry, "export {};\n");
    // Let Bun populate its versioned runtime cache before the isolated compile test starts.
    for (const target of ["bun-linux-x64", "bun-linux-arm64"]) {
        const result = await runBoundedTest(
            ["build", "--compile", `--target=${target}`, "--outfile", join(sandboxRoot, "warm-bun-cache"), entry],
            {
                cwd: REPO_ROOT,
                env: { BUN_INSTALL_CACHE_DIR: cache },
                failureLabel: `prepare ${target} compiler runtime`,
                timeoutMs: TEST_FILE_TIMEOUT_MS,
            },
        );
        if (result.code !== 0) throw new Error(`Cannot prepare ${target} compiler runtime:\n${result.stderr}`);
    }
    return cache;
}

async function runIsolatedSuite(
    sandboxRoot: string,
    roots: string[],
    excludedPaths: string[],
    options: SuiteOptions,
): Promise<number> {
    const suiteStart = performance.now();
    const reportDir = options.reportDir;
    await fsMkdir(reportDir, { recursive: true });
    // This directory represents one invocation, including files never scheduled
    // after fail-fast. Do not leave a previous run's XML or summary as evidence.
    for (const entry of await fsReaddir(reportDir, { withFileTypes: true })) {
        if (
            entry.isFile() &&
            (entry.name.endsWith(".xml") || entry.name.endsWith(".xml.log") || entry.name === "run.json")
        ) {
            await fsRm(join(reportDir, entry.name));
        }
    }
    const discovered = new Set<string>();
    const repositoryFiles = (await listCiFiles(REPO_ROOT)).map((file) => resolve(REPO_ROOT, file));
    for (const root of roots) {
        const path = resolve(REPO_ROOT, root);
        const stat = await fsStat(path);
        if (stat.isFile()) {
            if (TEST_FILE_PATTERN.test(path)) discovered.add(path);
            continue;
        }
        if (isPathAtOrBelow(REPO_ROOT, path)) {
            for (const file of repositoryFiles) {
                if (
                    isPathAtOrBelow(path, file) &&
                    !basename(file).startsWith("__debug") &&
                    TEST_FILE_PATTERN.test(file)
                ) {
                    discovered.add(file);
                }
            }
            continue;
        }
        for await (const file of findTestFiles(path)) discovered.add(file);
    }
    const discoveredFiles = [...discovered].filter((file) => !isExcluded(file, excludedPaths)).sort();
    const previousTimings = options.timingsFile ? await readTestTimings(options.timingsFile) : {};
    const files = orderTestsByTiming(selectTestShard(discoveredFiles, options.shard), REPO_ROOT, previousTimings);
    const crossCompileTest = join(REPO_ROOT, "scripts", "compile-command.test.ts");
    const filterPattern =
        options.filter === undefined
            ? undefined
            : options.filter.startsWith("/") && options.filter.endsWith("/")
              ? options.filter.slice(1, -1)
              : options.filter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const filterArgs = filterPattern === undefined ? [] : ["--test-name-pattern", filterPattern];
    const prewarmStarted = performance.now();
    const crossCompileCache =
        files.includes(crossCompileTest) &&
        (filterPattern === undefined || new RegExp(filterPattern).test(REMOTE_COMPILE_TEST_NAME))
            ? await prepareCrossCompileCache(sandboxRoot)
            : undefined;
    const prewarmMs = crossCompileCache ? performance.now() - prewarmStarted : 0;

    // Most integration work waits on Git and other subprocesses. Keep enough
    // independent files in flight to use the machine, with an explicit override
    // for smaller CI runners and concurrent local workloads.
    const configured = Number(process.env["WLD_TEST_CONCURRENCY"] || "");
    const concurrency =
        Number.isFinite(configured) && configured > 0
            ? Math.max(1, Math.floor(configured))
            : Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 8));
    const queue = [...files];
    const failures: TestFileFailure[] = [];
    const observedTimings: ObservedTestTiming[] = [];
    let completed = 0;
    let skippedFiles = 0;
    let stopScheduling = false;
    const startedAt = Date.now();

    const worker = async (slot: number) => {
        let slotRuns = 0;
        while (queue.length > 0 && !stopScheduling) {
            const file = queue.shift();
            if (!file) return;
            const name = relative(REPO_ROOT, file);
            const fileStartedAt = Date.now();

            const env = await createSandboxEnv(sandboxRoot, `${slot}-${slotRuns}`);
            if (file === crossCompileTest && crossCompileCache) env.BUN_INSTALL_CACHE_DIR = crossCompileCache;
            for (const key of ["WLD_TEST_SSHFS", "WLD_TEST_SSHFS_STALL"]) {
                if (process.env[key] === "1") env[key] = "1";
            }
            if (process.env.MNEMOTECA_FTS_ONLY) env.MNEMOTECA_FTS_ONLY = process.env.MNEMOTECA_FTS_ONLY;

            for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TERM", "TZ"]) {
                if (process.env[key]) env[key] = process.env[key];
            }

            // Nested runners must obey the same hosted artifact privacy boundary.
            if (process.env.GITHUB_ACTIONS === "true") env.GITHUB_ACTIONS = "true";

            // Nested runner tests must exercise their entire fixture suite.
            env.WLD_TEST_SHARD = "";
            slotRuns += 1;
            const reportPath = join(reportDir, `${name.replace(/[^a-zA-Z0-9.-]/g, "_")}.xml`);
            // Each child writes into its fresh sandbox; report files from other
            // invocations can never satisfy this execution's evidence check.
            const freshReportPath = join(env.WLD_TEST_SANDBOX_HOME, "junit.xml");
            const reportArgs = ["--reporter=junit", `--reporter-outfile=${freshReportPath}`];
            // Plannotator preloads its own sandbox and cleans up detached Inbox processes.
            // Bun's --no-orphans kills the Inbox as soon as its starter exits.
            const plannotator = isPathAtOrBelow(PLANNOTATOR_ROOT, file);
            const isolationArgs = plannotator
                ? []
                : ["--no-orphans", "--preload", join(REPO_ROOT, "scripts", "bun-test-sandbox.ts")];
            const testArgs = [
                "test",
                "--no-env-file",
                "--no-install",
                ...isolationArgs,
                "--timeout",
                String(TEST_FILE_TIMEOUT_MS),
                ...reportArgs,
                ...filterArgs,
                file,
            ];
            const result = await runBoundedTest(testArgs, {
                command: process.execPath,
                clearEnv: true,
                cwd: plannotator ? PLANNOTATOR_ROOT : REPO_ROOT,
                env,
                failureLabel: `tests (${name})`,
                timeoutMs: TEST_FILE_TIMEOUT_MS,
            });
            let evidenceFailure = "";
            let skipped = false;
            try {
                const xml = await fsReadFile(freshReportPath, "utf8");
                const evidence = readBunTestReport(xml);
                await fsCopyFile(freshReportPath, reportPath);
                if (evidence.failures > 0) throw new Error("JUnit report contains failing tests.");
                skipped = evidence.tests === evidence.skipped;
            } catch (error) {
                evidenceFailure = `Missing or invalid fresh JUnit test evidence: ${error instanceof Error ? error.message : String(error)}`;
            }
            const durationMs = Date.now() - fileStartedAt;
            observedTimings.push({ file: name, durationMs });

            completed += 1;
            if (result.code !== 0 || evidenceFailure) {
                if (evidenceFailure) {
                    const diagnosticPath = `${reportPath}.log`;
                    await fsWriteFile(diagnosticPath, `${evidenceFailure}\n${result.stdout}${result.stderr}`);
                    console.error(`${name}: ${evidenceFailure}`);
                    result.failureLogPath ||= diagnosticPath;
                }
                failures.push({
                    file: name,
                    failureLogPath: result.failureLogPath || "failure log unavailable",
                });
                if (options.failFast) stopScheduling = true;
            } else if (skipped) {
                skippedFiles += 1;
            }
        }
    };

    // The source CLI imports HTML from the shared Plannotator checkout. Keep
    // the stubs in place until all workers finish, rather than letting the first
    // file that created them remove them while another file still needs them.
    const hookDist = files.some((file) => isPathAtOrBelow(PLANNOTATOR_ROOT, file))
        ? await import("../third_party/plannotator/tests/helpers/hook-dist-stub.ts")
        : undefined;
    const stubs = hookDist?.stubHookDistHtml() ?? [];
    try {
        await Promise.all(Array.from({ length: concurrency }, (_unused, slot) => worker(slot)));
    } finally {
        hookDist?.removeStubbedHtml(stubs);
    }

    failures.sort((left, right) => left.file.localeCompare(right.file));
    for (const failure of failures) console.log(`FAIL ${failure.file} — failure log: ${failure.failureLogPath}`);
    if (options.timingsFile) {
        await writeTestTimings(options.timingsFile, mergeTestTimings(previousTimings, observedTimings));
    }
    if (options.reportDir) {
        await fsWriteFile(
            join(options.reportDir, "run.json"),
            JSON.stringify(
                {
                    elapsedMs: performance.now() - suiteStart,
                    prewarmMs,
                    concurrency,
                    shard: options.shard || null,
                    completed,
                    failed: failures.length,
                    passed: completed - failures.length - skippedFiles,
                    skipped: files.length - completed + skippedFiles,
                    files: observedTimings,
                },
                null,
                2,
            ) + "\n",
        );
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
        `\n${failures.length === 0 ? "ok" : "FAILED"} | ${completed - failures.length - skippedFiles} files passed | ` +
            `${failures.length} failed | ${files.length - completed + skippedFiles} skipped (${seconds}s, ${concurrency} at a time)`,
    );
    return failures.length === 0 ? 0 : 1;
}

export async function main(args = process.argv.slice(2)) {
    requireSupportedBun();
    const {
        excludedPaths,
        failFast,
        filter,
        shard,
        timingsFile: requestedTimingsFile,
        reportDir: requestedReportDir,
        rest: runnerArgs,
    } = parseRunnerArguments(args);
    selectTestShard([], shard);

    const unsupported = runnerArgs.filter(
        (arg, index) => arg.startsWith("-") && !(index === 0 && arg === "--isolated"),
    );
    if (unsupported.length) {
        throw new Error(`Unsupported Bun test runner options: ${unsupported.join(", ")}.`);
    }

    // Worktree paths encode the project path again; keep Windows sandboxes below Git's path limit.
    const sandboxRoot = await fsMkdtemp(
        join(tmpdir(), process.platform === "win32" ? "rw-" : "runwield-test-sandboxes-"),
    );
    // Return through finally so every isolated sandbox is cleaned before exit.
    let exitCode = 0;
    const nested = Boolean(process.env["WLD_TEST_SANDBOX_HOME"]);
    const reportsRoot = nested ? sandboxRoot : join(REPO_ROOT, ".ci-cache");
    const focused = runnerArgs.length > 0 || filter !== undefined;
    const suffix = shard ? `-${shard.replace("/", "-of-")}` : "";
    let reportDir = requestedReportDir ?? join(reportsRoot, `tests${suffix}-report`);
    try {
        if (focused && !nested && !requestedReportDir) {
            const focusedRoot = join(reportsRoot, "focused-tests");
            await fsMkdir(focusedRoot, { recursive: true });
            reportDir = await fsMkdtemp(join(focusedRoot, "run-"));
            console.log(`Reports: ${reportDir}`);
        }
        const timingsFile =
            requestedTimingsFile ??
            (focused ? join(reportDir, "timings.json") : join(reportsRoot, `tests${suffix}-timings.json`));
        if (runnerArgs[0] === "--isolated") {
            const roots = runnerArgs.slice(1);
            if (roots.length === 0) throw new Error("--isolated requires at least one test file or directory.");
            exitCode = await runIsolatedSuite(sandboxRoot, roots, excludedPaths, {
                failFast,
                filter,
                timingsFile,
                reportDir,
                shard,
            });
        } else if (runnerArgs.length > 0) {
            exitCode = await runIsolatedSuite(sandboxRoot, runnerArgs, excludedPaths, {
                failFast,
                filter,
                timingsFile,
                reportDir,
                shard,
            });
        } else {
            exitCode = await runIsolatedSuite(sandboxRoot, [REPO_ROOT], excludedPaths, {
                failFast,
                filter,
                timingsFile,
                reportDir,
                shard,
            });
        }
    } finally {
        if (exitCode !== 0) {
            const hosted = process.env.GITHUB_ACTIONS === "true";
            const localEvidence = hosted ? undefined : `${sandboxRoot}-evidence`;
            const shareableEvidence = join(reportDir, "failure-evidence");
            await retainTestEvidence(sandboxRoot, localEvidence, shareableEvidence);
            console.error("Retained test evidence:", localEvidence ?? shareableEvidence);
        }
        await fsRm(sandboxRoot, { recursive: true }).catch(() => {});
    }
    return exitCode;
}

if (import.meta.main) process.exit(await main());
