/**
 * @module native-pi-hooks/snip
 * Optional Snip command prefix extension for RunWield agent invocations.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { parseLeadingSimpleCommand } from "./leading-simple-command.ts";

const SHELL_BUILTINS = new Set([
    ".",
    "alias",
    "bg",
    "break",
    "cd",
    "command",
    "continue",
    "eval",
    "exec",
    "exit",
    "export",
    "fg",
    "jobs",
    "popd",
    "pushd",
    "read",
    "return",
    "set",
    "shift",
    "source",
    "trap",
    "type",
    "ulimit",
    "umask",
    "unalias",
    "unset",
    "declare",
    "typeset",
    "local",
    "readonly",
    "let",
    "wait",
    "getopts",
    "shopt",
    "hash",
    "builtin",
    "enable",
    "mapfile",
    "readarray",
    "dirs",
    "disown",
    "kill",
    "times",
    "caller",
    "logout",
    "suspend",
    "bind",
    "fc",
    "history",
    "complete",
    "compgen",
    "compopt",
    "help",
    ":",
]);

/** Commands (by prefix) that should never be wrapped with `snip run --`. */
const NO_REWRITE_PREFIXES = [
    "git clone",
    "git submodule",
    "git worktree",
    "npm view",
    "npm info",
    "npm search",
    "yarn info",
    "yarn npm info",
    "yarn search",
    "pnpm view",
    "pnpm info",
    "pnpm search",
    "bun pm view",
];

const SNIP_NO_FILTER_STDERR_PATTERN = '^snip: no filter for ".+", passing through -- you can run ".+" directly$';

/**
 * Wrap a Snip invocation so its optional "no filter" notice is removed without
 * relying on Bash process substitution. Agent subprocess sandboxes can reject the
 * resulting `/dev/fd/*` path even when the same shell supports the syntax.
 *
 * The subshell preserves the Snip invocation's exit status so `&&`, `||`, pipes,
 * and later command segments retain their original behavior.
 *
 */
function withFilteredSnipStderr(command: string): string {
    return (
        `( runwield_snip_stderr="$(mktemp -t runwield-snip-stderr.XXXXXX)" || exit 1; ` +
        `trap 'rm -f "$runwield_snip_stderr"' EXIT; ${command} 2>"$runwield_snip_stderr"; ` +
        `runwield_snip_status=$?; grep -vE '${SNIP_NO_FILTER_STDERR_PATTERN}' "$runwield_snip_stderr" >&2; ` +
        `exit "$runwield_snip_status" )`
    );
}

function baseCommand(word: string): string {
    const cleaned = word.replace(/^['"]|['"]$/g, "");
    return cleaned.split(/[\\/]/).pop() || cleaned;
}

const GIT_OPTIONS_WITH_VALUES = new Set([
    "-C",
    "-c",
    "--config-env",
    "--exec-path",
    "--git-dir",
    "--namespace",
    "--super-prefix",
    "--work-tree",
]);

function isGitDiffCommand(words: string[]): boolean {
    if (words.length < 2 || baseCommand(words[0]) !== "git") return false;

    for (let index = 1; index < words.length; index++) {
        const word = words[index].replace(/^['"]|['"]$/g, "");
        if (word === "diff") return true;
        if (word === "--") return words[index + 1]?.replace(/^['"]|['"]$/g, "") === "diff";
        if (GIT_OPTIONS_WITH_VALUES.has(word)) {
            index++;
            continue;
        }
        if (word.startsWith("-")) continue;
        return false;
    }

    return false;
}

function rewriteCommand(originalCommand: string): string | null {
    const parsed = parseLeadingSimpleCommand(originalCommand);
    if (!parsed) return null;
    if (parsed.commandName === "snip" || SHELL_BUILTINS.has(parsed.commandName)) return null;
    if (parsed.stderrRedirected) return null;
    if (isGitDiffCommand(parsed.words)) return null;
    if (NO_REWRITE_PREFIXES.some((prefix) => parsed.commandText.startsWith(prefix))) return null;

    const snipCommand = `${parsed.envPrefix}snip run -- ${parsed.commandText}`;
    return `${withFilteredSnipStderr(snipCommand)}${parsed.rest}`;
}

/**
 * Register Snip command prefixing for agent bash tool calls.
 *
 */
export default function snipExtension(pi: ExtensionAPI): void {
    pi.on("tool_call", (event, _ctx) => {
        if (event.toolName !== "bash") return;
        const input = event.input;
        if (!input || typeof input.command !== "string") return;

        const originalCommand = input.command;
        if (!originalCommand.trim()) return;

        try {
            const rewritten = rewriteCommand(originalCommand);
            if (!rewritten || rewritten === originalCommand) return;
            input.command = rewritten;
        } catch {
            // Snip is optional and fail-open. If rewriting fails, run the original command.
        }
    });
}
