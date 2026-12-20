import { isAbsolute, resolve } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import { readJUnitResults } from "./junit-results.ts";

export interface ScenarioEvidenceRow {
    id: string;
    result:
        | "test passed"
        | "test failed"
        | "test skipped"
        | "tagged; suite passed"
        | "tagged; not in results"
        | "no tagged test";
    matches: string[];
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
    claimed: readonly string[];
    resultsPath?: string;
    runStartedAt?: number;
}

const declaration = /^ {0,3}(?:[-*+]\s+)?\*\*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\*\*(?=[:\s]|$)/;

export function claimedScenarios(planBody: string): string[] {
    const ids: string[] = [];
    let inVerification = false;
    let inScenarios = false;
    let fence: string | undefined;
    for (const line of planBody.split(/\r?\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
            continue;
        }
        if (marker) {
            fence = marker[1];
            continue;
        }
        const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line);
        if (heading && heading[1].length <= 2) {
            inVerification = heading[1] === "##" && heading[2] === "Verification Plan";
            inScenarios = false;
        } else if (heading?.[1] === "###") {
            inScenarios = inVerification && heading[2] === "Scenarios";
        } else if (inScenarios && /^ {0,3}[-*+]\s/.test(line)) {
            const id = declaration.exec(line)?.[1];
            if (id) ids.push(id);
        }
    }
    return ids;
}

async function searchCommit(cwd: string, commit: string, id: string, matches: RegExp) {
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
            "-I",
            "-e",
            id,
            commit,
            "--",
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
    const tagged = new Set<string>();
    const declared = new Set<string>();
    if (exitCode === 1 && !stdout && !stderr) return { tagged, declared };
    if (exitCode !== 0 || !stdout || stderr) {
        throw new Error(
            `Cannot search commit ${commit} for scenario ${id}: ${stderr.trim() || `git grep exit ${exitCode}`}`,
        );
    }
    // The NUL separator keeps paths with colons or newlines distinct from matching lines.
    for (const [, path, line] of stdout.matchAll(/([^\0]+)\0([^\n]*)\n/g)) {
        const file = path.slice(commit.length + 1);
        if (/\.(?:md|markdown|mdx|mdown|mkd|mkdn|mdwn|rmd)$/i.test(file)) {
            if (declaration.exec(line)?.[1] === id) declared.add(file);
        } else if (matches.test(line)) {
            tagged.add(file);
        }
    }
    return { tagged, declared };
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

export async function collectScenarioEvidence(input: CollectScenarioEvidenceInput): Promise<ScenarioEvidence> {
    const { cwd, commit, claimed } = input;
    const { testCases, errors, filesRead, staleFiles } = await readCurrentResults(input);
    const resultsSource = filesRead ? "junit" : staleFiles ? "stale" : "none";
    const rows: ScenarioEvidenceRow[] = [];
    const duplicateDeclarations: DuplicateDeclaration[] = [];
    for (const id of new Set(claimed)) {
        const literal = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const matches = new RegExp(`(?<![\\p{L}\\p{N}-])${literal}(?![\\p{L}\\p{N}]|-\\p{N})`, "u");
        const cases = testCases.filter((test) => matches.test(test.name) || matches.test(test.className));
        const source = commit && (await searchCommit(cwd, commit, id, matches));
        if (source && source.declared.size > 1) duplicateDeclarations.push({ id, paths: [...source.declared] });
        if (cases.length) {
            const result = cases.some((test) => test.status === "failed")
                ? "test failed"
                : cases.every((test) => test.status === "skipped")
                  ? "test skipped"
                  : "test passed";
            rows.push({
                id,
                result,
                matches: cases.map((test) => (matches.test(test.name) ? test.name : `${test.className}: ${test.name}`)),
            });
        } else if (source && source.tagged.size) {
            const result = resultsSource === "junit" ? "tagged; not in results" : "tagged; suite passed";
            rows.push({ id, result, matches: [...source.tagged] });
        } else {
            rows.push({ id, result: "no tagged test", matches: [] });
        }
    }
    return { rows, duplicateDeclarations, resultsSource, ...(errors.length ? { diagnostics: errors } : {}) };
}
