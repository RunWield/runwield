import { join } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import type { PublicationAttempt, PublicationPhase } from "@runwield/workflow-publication-format";
import { canonicalizeStoredPlanName, parsePlanFrontMatter } from "./format.ts";
import type { PackagePublicationReference } from "./publication-copies.ts";
import { buildActiveWorkRecordSource } from "./work-records/sources.ts";
import type { WorkRecordSource } from "./work-records.ts";

export type DeliverySourceAttempt = Pick<
    PublicationAttempt,
    "phase" | "artifactCommit" | "planName" | "planId" | "planPaths" | "packageInput"
> &
    Partial<Pick<PublicationAttempt, "attemptId">>;

export function publicationReference(attempt: DeliverySourceAttempt): PackagePublicationReference | undefined {
    const reference = attempt.packageInput;
    if (
        reference &&
        (reference.planId !== attempt.planId ||
            (attempt.attemptId !== undefined && reference.attemptId !== attempt.attemptId))
    ) {
        throw new Error("Recording source belongs to another Plan or attempt.");
    }
    return reference;
}

export function confirmedPublication(phase: PublicationPhase): boolean {
    return phase === "publication_verified" || phase === "cleanup_complete";
}

export async function git(root: string, args: string[]): Promise<string> {
    const text = await readGit(root, args);
    if (text === null) throw new Error("The delivered Work Record source could not be read from Git.");
    return text;
}

export async function readSource(root: string, commit: string, name: string): Promise<WorkRecordSource> {
    const canonical = canonicalizeStoredPlanName(name).name;
    if (canonical !== name) throw new Error("The delivered Plan name is not canonical.");
    const relativePath = `docs/plans/${name}.md`;
    const markdown = await git(root, ["show", `${commit}:${relativePath}`]);
    const { attrs, body } = parsePlanFrontMatter(markdown);
    return buildActiveWorkRecordSource(name, { path: join(root, relativePath), markdown, attrs, body });
}

export async function readGit(root: string, args: string[]): Promise<string | null> {
    const result = await captureForegroundProcess("git", { cwd: root, args });
    return result.code === 0 ? new TextDecoder().decode(result.stdout) : null;
}
