import { captureForegroundProcess, isMissingExecutableError } from "@runwield/resources/process";

export async function executionGit(cwd: string, ...args: string[]) {
    const output = await captureForegroundProcess("git", { cwd, args, env: { LC_ALL: "C" } });
    const decoder = new TextDecoder();
    const stderr = decoder.decode(output.stderr).trim();
    if (!output.success) throw new Error(stderr || `git ${args[0]} exited with code ${output.code}.`);
    return decoder.decode(output.stdout).trimEnd();
}

export async function isGitCheckout(cwd: string) {
    try {
        return (await executionGit(cwd, "rev-parse", "--is-inside-work-tree")) === "true";
    } catch (error) {
        if (
            error instanceof Error &&
            (isMissingExecutableError(error) || error.message.includes("not a git repository"))
        )
            return false;
        throw error;
    }
}
