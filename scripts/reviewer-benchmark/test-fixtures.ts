import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { parseDiffFiles } from "@runwield/workflow/review";
import { cp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineGitFixture } from "../../test-support/git-test-fixture.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { materializeFixture } from "./materialize.ts";
import type { SelectedCase } from "./run.ts";

export const corpusPath = fileURLToPath(new URL("../../evals/reviewer/", import.meta.url));
export const corpusIds: string[] = [];
for (const entry of await readdir(corpusPath, { withFileTypes: true })) {
    if (entry.isDirectory() && (await readdir(join(corpusPath, entry.name))).includes("scenario.yaml"))
        corpusIds.push(entry.name);
}
corpusIds.sort();
const copies = defineGitFixture(async (cwd) => {
    await cp(corpusPath, join(cwd, "fixtures"), { recursive: true });
});

export async function withFixtureCopy(id: string, action: (packageDir: string) => Promise<void>): Promise<void> {
    const cwd = await copies.checkout();
    try {
        await action(join(cwd, "fixtures", id));
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}

export async function rawGit(cwd: string, args: string[], stdinText?: string): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args, stdinText });
    if (result.code !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout);
}

/** Read the complete public tree, including dotfiles, without Git's metadata. */
export async function publicTree(cwd: string, prefix = ""): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const entry of await readdir(join(cwd, prefix), { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) Object.assign(result, await publicTree(cwd, path));
        else result[path] = await readFile(join(cwd, path), "utf8");
    }
    return result;
}

export function inspectionSteps(diffText: string): FauxResponseFactory[] {
    return [
        () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list", scope: "full" })),
        ...parseDiffFiles(diffText).flatMap((file) => {
            const steps: FauxResponseFactory[] = [];
            for (let offsetBytes = 0; offsetBytes < file.byteLength; offsetBytes += 1024) {
                steps.push(() =>
                    fauxAssistantMessage(
                        fauxToolCall("review_diff", {
                            command: "show",
                            scope: "full",
                            path: file.path,
                            offsetBytes,
                            maxBytes: 1024,
                        }),
                    ),
                );
            }
            return steps;
        }),
    ];
}

export const benchmarkFinding = {
    title: "Cache escapes its project",
    requirement: "Project isolation",
    evidence: "src/browser.ts: shared key omits project scope",
    resolved: false,
    status: "new" as const,
    rejectionReason: "",
};
export const benchmarkAdvisory = {
    title: "Cache lifetime",
    detail: "State its lifetime in the public contract.",
};

/** Build faux review inspection and completion turns for a benchmark case. */
export async function benchmarkResponses(entry: SelectedCase): Promise<FauxResponseFactory[]> {
    const project = await materializeFixture(entry.fixture, entry.variant);
    try {
        return [
            ...inspectionSteps(project.diffText),
            () =>
                fauxAssistantMessage(
                    fauxToolCall("review_complete", {
                        approved: entry.variant === "B",
                        feedback: "",
                        findings: entry.variant === "A" ? [benchmarkFinding] : [],
                        advisories: [benchmarkAdvisory],
                    }),
                ),
        ];
    } finally {
        await project.cleanup();
    }
}
