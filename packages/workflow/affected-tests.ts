import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { parse, type JsonValue } from "@runwield/parsing/jsonc";
import { withWorktreeIndex } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";

const SELECTION_FAILED = "Affected tests could not be selected.";
const UNSAFE_PATH = "A test path cannot be passed to the command.";

interface AffectedTestsOptions {
    cwd: string;
    base: string;
    template: string;
    /** Repository-relative paths to test files carrying claimed scenario IDs. */
    scenarioTests?: string[];
    signal?: AbortSignal;
}

type AffectedTestsSelection =
    { kind: "selected"; command: string; tests: number } | { kind: "fallback"; reason: string } | { kind: "canceled" };

function record(value: JsonValue | undefined) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function fallback(reason: string): AffectedTestsSelection {
    return { kind: "fallback", reason };
}

function isWithin(parent: string, path: string) {
    const name = relative(parent, path);
    return name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

function quoteTestPath(path: string): string | undefined {
    // A filename that starts with a dash must not become a runner option.
    const name = path.startsWith("-") ? `.${sep}${path}` : path;
    if (name.includes("\0")) return undefined;
    if (process.platform === "win32") return /[%"!\r\n]/.test(name) ? undefined : `"${name}"`;
    return `'${name.replaceAll("'", "'\\''")}'`;
}

function hasLiteralTestArguments(template: string): boolean {
    if (template.includes("\0")) return false;
    const windows = process.platform === "win32";
    // Accept only simple commands. A placeholder must be a whole argument, not part of shell syntax.
    const args = /[ \t]+(\{tests\}|[\w./:=,+@-]+|"[^"$`\\%!\r\n]*"|'[^'\r\n]*')(?=[ \t]|$)/gy;
    let found = false;
    for (const part of template.split(windows ? /&&/ : /&&|;/)) {
        const segment = part.trim();
        const assignments = windows
            ? undefined
            : /^(?:[a-zA-Z_]\w*=(?:[\w./:=,+@-]*|"[^"$`\\%!\r\n]*"|'[^'\r\n]*')[ \t]+)+/.exec(segment)?.[0];
        if (assignments?.includes("{tests}")) return false;
        const command = segment.slice(assignments?.length ?? 0);
        const name = /^[\w./+-]+(?=[ \t]|$)/.exec(command);
        if (!name) return false;
        args.lastIndex = name[0].length;
        while (args.lastIndex < command.length) {
            const argument = args.exec(command)?.[1];
            if (!argument || (windows && argument.startsWith("'"))) return false;
            if (argument === "{tests}") found = true;
            else if (argument.includes("{tests}")) return false;
        }
    }
    return found;
}

export async function selectAffectedTests({
    cwd,
    base,
    template,
    scenarioTests = [],
    signal,
}: AffectedTestsOptions): Promise<AffectedTestsSelection> {
    if (signal?.aborted) return { kind: "canceled" };
    if (!hasLiteralTestArguments(template))
        return fallback("The affected_tests_command setting is missing or invalid.");
    try {
        return await withWorktreeIndex(
            cwd,
            async (root, env) => {
                const result = await captureForegroundProcess("cymbal", {
                    cwd: root,
                    args: ["--no-federate", "affected-tests", "--base", base, "--json", "--limit", "100000"],
                    env,
                    signal,
                });
                if (!result.success) return fallback(SELECTION_FAILED);
                const json = record(record(parse(new TextDecoder().decode(result.stdout)))?.results);
                if (
                    json?.schema_version !== 1 ||
                    (json.status !== "partial" && json.status !== "complete") ||
                    !Array.isArray(json.tests) ||
                    !Array.isArray(json.limitations)
                )
                    return fallback(SELECTION_FAILED);
                const limitations = json.limitations.map((entry) => record(entry)?.code);
                if (limitations.some((code) => typeof code !== "string")) return fallback(SELECTION_FAILED);
                if (limitations.includes("seed_limit")) return fallback("The change is too large to analyze.");

                const paths = json.tests.map((entry) => record(entry)?.path);
                if (!paths.every((path): path is string => typeof path === "string" && path.length > 0))
                    return fallback(SELECTION_FAILED);
                // The temporary index includes new Project files, but not files owned by submodules.
                const index = await captureForegroundProcess("git", {
                    cwd: root,
                    args: ["ls-files", "-z"],
                    env,
                    signal,
                });
                if (!index.success) return fallback(SELECTION_FAILED);
                const projectFiles = new Set(new TextDecoder().decode(index.stdout).split("\0"));
                const checkout = await realpath(cwd);
                const args = new Set<string>();
                for (const path of new Set([...paths, ...scenarioTests])) {
                    signal?.throwIfAborted();
                    const file = resolve(root, path);
                    if (isAbsolute(path) || !isWithin(checkout, file)) return fallback(UNSAFE_PATH);
                    if (!/(?:\.(?:test|spec)\.|_test\.).+$|^test_.*\.py$/.test(basename(file))) continue;
                    const quoted = quoteTestPath(relative(checkout, file));
                    if (!quoted) return fallback(UNSAFE_PATH);
                    try {
                        if (!isWithin(checkout, await realpath(file))) return fallback(UNSAFE_PATH);
                        if (!(await stat(file)).isFile()) continue;
                    } catch (error) {
                        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
                        throw error;
                    }
                    if (projectFiles.has(relative(root, file).split(sep).join("/"))) args.add(quoted);
                }
                if (!args.size) return fallback("No affected tests were found.");
                const fileArguments = [...args].join(" ");
                const command = template.replaceAll("{tests}", () => fileArguments);
                if (process.platform === "win32" ? command.length > 8_000 : Buffer.byteLength(command) > 100_000) {
                    return fallback("Too many tests were selected.");
                }
                return { kind: "selected", command, tests: args.size };
            },
            signal,
        );
    } catch {
        return signal?.aborted ? { kind: "canceled" } : fallback(SELECTION_FAILED);
    }
}
