import { isAbsolute, resolve } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import { readJUnitResults, type JUnitTestCase } from "./junit-results.ts";

export interface ScenarioClaim {
    id: string;
    source: string;
}

export interface ScenarioEvidenceRow {
    id: string;
    /** Reports saved before claim sources were recorded can omit this list. */
    sources?: string[];
    result:
        | "test passed"
        | "test failed"
        | "test skipped"
        | "tagged; suite passed"
        | "tagged; no test result"
        | "tagged; not in results"
        | "no tagged test";
    matches: (string | JUnitTestCase)[];
}

interface DuplicateDeclaration {
    id: string;
    paths: string[];
}

export interface ScenarioEvidence {
    rows: ScenarioEvidenceRow[];
    duplicateDeclarations: DuplicateDeclaration[];
    resultsSource: "junit" | "none" | "stale";
    diagnostics?: string[];
}

interface CollectScenarioEvidenceInput {
    cwd: string;
    /** No commit is available for a non-Git Project. */
    commit?: string;
    claimed: readonly ScenarioClaim[];
    suitePassed: boolean;
    resultsPath?: string;
    runStartedAt?: number;
}

const declaration = /^ {0,3}(?:[-*+]\s+)?\*\*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\*\*/;
const markdownPath = /\.(?:md|markdown|mdx|mdown|mkd|mkdn|mdwn|rmd)$/i;

function* outsideFences(lines: Iterable<string>): Iterable<string> {
    const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/;
    let fence: { marker: string; indent: string } | undefined;
    for (const line of lines) {
        if (fence) {
            const indented = line.replace(/^[ \t]+/, (prefix) => {
                let column = 0;
                for (const char of prefix) column += char === "\t" ? 4 - (column % 4) : 1;
                return " ".repeat(column);
            });
            if (indented.startsWith(fence.indent)) {
                const closer = fenceMarker.exec(indented.slice(fence.indent.length));
                if (closer?.[1].startsWith(fence.marker) && !closer[2].trim()) fence = undefined;
                continue;
            }
        }
        if (!line.trim()) continue;
        // A dedented line ends a list item even if its fence had no closing marker.
        fence = undefined;
        const listPrefix = /^ {0,3}(?:[-*+]|\d{1,9}[.)]) {1,4}(?=[`~])/.exec(line)?.[0] ?? "";
        const opener = fenceMarker.exec(line.slice(listPrefix.length));
        if (opener && !(opener[1].startsWith("`") && opener[2].includes("`"))) {
            fence = { marker: opener[1], indent: " ".repeat(listPrefix.length) };
            continue;
        }
        yield line;
    }
}

export function claimedScenarios(planBody: string, source: string): ScenarioClaim[] {
    const claims: ScenarioClaim[] = [];
    let inVerification = false;
    let inScenarios = false;
    for (const line of outsideFences(planBody.split(/\r?\n/))) {
        const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line);
        if (heading && heading[1].length <= 2) {
            inVerification = heading[1] === "##" && heading[2] === "Verification Plan";
            inScenarios = false;
        } else if (heading?.[1] === "###") {
            inScenarios = inVerification && heading[2] === "Scenarios";
        } else if (inScenarios && /^ {0,3}[-*+]\s/.test(line)) {
            const id = declaration.exec(line)?.[1];
            if (id) claims.push({ id, source });
        }
    }
    return claims;
}

const TOP_LITERAL_PATHSPEC = ":(top,literal)";

async function searchCommit(cwd: string, commit: string, patterns: readonly string[], paths: readonly string[] = []) {
    const git = Bun.spawn(
        [
            "git",
            "grep",
            "--null",
            "--no-line-number",
            "--no-column",
            "--no-heading",
            "--no-color",
            "--fixed-strings",
            "--full-name",
            "--text",
            ...patterns.flatMap((pattern) => ["-e", pattern]),
            commit,
            "--",
            ...paths.map((path) => `${TOP_LITERAL_PATHSPEC}${path}`),
        ],
        {
            cwd,
            stdout: "pipe",
            stderr: "pipe",
        },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(git.stdout).text(),
        new Response(git.stderr).text(),
        git.exited,
    ]);
    const files = new Map<string, string[]>();
    if (exitCode === 1 && !stdout && !stderr) return files;
    if (exitCode !== 0 || !stdout || stderr) {
        throw new Error(
            `Cannot search commit ${commit} for scenarios: ${stderr.trim() || `git grep exit ${exitCode}`}`,
        );
    }
    // The NUL separator keeps paths with colons or newlines distinct from matching lines.
    for (const [, path, line] of stdout.matchAll(/([^\0]+)\0([^\n]*?)\r?\n/g)) {
        const file = path.slice(commit.length + 1);
        const lines = files.get(file);
        if (lines) lines.push(line);
        else files.set(file, [line]);
    }
    return files;
}

async function readMarkdownBlob(cwd: string, commit: string, path: string): Promise<string[]> {
    const git = Bun.spawn(["git", "cat-file", "-z", "--batch=%(objecttype)"], {
        cwd,
        stdin: new TextEncoder().encode(`${commit}:${path}\0`),
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(git.stdout).text(),
        new Response(git.stderr).text(),
        git.exited,
    ]);
    const header = "blob\n";
    const body = stdout.slice(header.length);
    if (exitCode !== 0 || stderr || !stdout.startsWith(header) || !body.endsWith("\n")) {
        throw new Error(
            `Cannot read tracked Markdown from commit ${commit}: ${stderr.trim() || "expected a Git blob"}`,
        );
    }
    return body.slice(0, -1).split(/\r?\n/);
}

async function* readMarkdown(cwd: string, commit: string, paths: Iterable<string>): AsyncGenerator<[string, string[]]> {
    const windows = process.platform === "win32";
    // Leave room for Git's fixed arguments under Windows' 32,767 UTF-16 code unit limit.
    const windowsPathBudget = 30 * 1024;
    // On Unix, leave room for the fixed arguments and environment in the byte budget.
    const pathBudget = windows ? windowsPathBudget : 64 * 1024;
    let batch: string[] = [];
    let used = 0;
    for (const path of paths) {
        const windowsSize = 2 * (TOP_LITERAL_PATHSPEC.length + path.length) + 3; // Allow for escaping, surrounding quotes, and a space.
        const oversized = windowsSize > windowsPathBudget;
        const argumentSize = windows ? windowsSize : TOP_LITERAL_PATHSPEC.length + Buffer.byteLength(path) + 1 + 8; // NUL terminator and argv pointer.
        if ((oversized || used + argumentSize > pathBudget) && batch.length) {
            yield* await searchCommit(cwd, commit, [""], batch);
            batch = [];
            used = 0;
        }
        if (oversized) {
            // A Git tree can hold paths that cannot fit in one argument. Send these through stdin.
            yield [path, await readMarkdownBlob(cwd, commit, path)];
            continue;
        }
        batch.push(path);
        used += argumentSize;
    }
    if (batch.length) yield* await searchCommit(cwd, commit, [""], batch);
}

async function readCurrentResults({ cwd, resultsPath, runStartedAt }: CollectScenarioEvidenceInput) {
    // Commands run through an older host can lack a start time. Do not claim fresh results without one.
    if (!resultsPath || runStartedAt === undefined) return await readJUnitResults([]);
    const path = resolve(cwd, resultsPath);
    try {
        if (isAbsolute(resultsPath)) throw new Error("Expected a relative path.");
        await assertContainedPath(cwd, path);
    } catch (error) {
        return {
            ...(await readJUnitResults([])),
            errors: [
                `test_results_path must name a relative path inside the checkout: ${error instanceof Error ? error.message : String(error)}`,
            ],
        };
    }
    return await readJUnitResults([path], runStartedAt);
}

function scenarioPattern(id: string) {
    const literal = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}-])${literal}(?![\\p{L}\\p{N}]|-[A-Z\\p{N}])`, "u");
}

/** Find repository-relative paths carrying an exact claimed ID at the candidate commit. */
export async function findClaimedScenarioFiles(
    cwd: string,
    commit: string,
    claimed: readonly ScenarioClaim[],
): Promise<string[]> {
    if (!claimed.length) return [];
    const ids = [...new Set(claimed.map(({ id }) => id))];
    const patterns = ids.map(scenarioPattern);
    const files = await searchCommit(cwd, commit, ids);
    return [...files]
        .filter(([, lines]) => lines.some((line) => patterns.some((pattern) => pattern.test(line))))
        .map(([path]) => path);
}

export async function collectScenarioEvidence(input: CollectScenarioEvidenceInput): Promise<ScenarioEvidence> {
    const { cwd, commit, claimed } = input;
    if (!claimed.length) return { rows: [], duplicateDeclarations: [], resultsSource: "none" };
    const { testCases, errors, filesRead, staleFiles } = await readCurrentResults(input);
    const resultsSource = filesRead ? "junit" : staleFiles ? "stale" : "none";
    const sourcesById = new Map<string, Set<string>>();
    for (const { id, source } of claimed) {
        const sources = sourcesById.get(id);
        if (sources) sources.add(source);
        else sourcesById.set(id, new Set([source]));
    }
    const ids = [...sourcesById.keys()];
    const files = commit ? await searchCommit(cwd, commit, ids) : new Map<string, string[]>();
    const markdownPaths = [...files.keys()].filter((file) => markdownPath.test(file));
    // A line without an ID can end a list item's fence, so read every line of these Markdown files.
    const markdown = commit ? readMarkdown(cwd, commit, markdownPaths) : [];
    const declarations = new Map<string, string[]>();
    for await (const [file, lines] of markdown) {
        for (const id of new Set(Array.from(outsideFences(lines), (line) => declaration.exec(line)?.[1]))) {
            if (!id) continue;
            const paths = declarations.get(id) ?? [];
            paths.push(file);
            declarations.set(id, paths);
        }
    }
    const rows: ScenarioEvidenceRow[] = [];
    const duplicateDeclarations: DuplicateDeclaration[] = [];
    for (const [id, claimedBy] of sourcesById) {
        const sources = [...claimedBy];
        const matches = scenarioPattern(id);
        const cases = testCases.filter((test) => matches.test(test.name) || matches.test(test.className));
        const paths = declarations.get(id);
        if (paths && paths.length > 1) duplicateDeclarations.push({ id, paths });
        if (cases.length) {
            const result = cases.some((test) => test.status === "failed")
                ? "test failed"
                : cases.every((test) => test.status === "skipped")
                  ? "test skipped"
                  : "test passed";
            rows.push({ id, result, matches: cases, sources });
            continue;
        }
        const tagged = [...files]
            .filter(([file, lines]) => !markdownPath.test(file) && lines.some((line) => matches.test(line)))
            .map(([file]) => file);
        const result = !tagged.length
            ? "no tagged test"
            : resultsSource === "junit"
              ? "tagged; not in results"
              : input.suitePassed
                ? "tagged; suite passed"
                : "tagged; no test result";
        rows.push({ id, result, matches: tagged, sources });
    }
    return { rows, duplicateDeclarations, resultsSource, ...(errors.length ? { diagnostics: errors } : {}) };
}
