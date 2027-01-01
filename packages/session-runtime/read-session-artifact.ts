import { readFile as fsReadFile, realpath as fsRealpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { formatDeliveryReportText, parseDeliveryReport } from "@runwield/workflow/delivery-report";
import type { SessionArtifactReference } from "@runwield/session-runtime/persistence";
import { readSessionPrototypeForArtifact, type SessionPrototypeArtifactData } from "./session-prototypes.ts";

interface RegisteredProject {
    projectId?: string;
    runwieldSessionId?: string;
}

export interface LoadedSessionArtifact extends SessionArtifactReference {
    markdown: string;
    imageBaseDir: string;
    prototype?: SessionPrototypeArtifactData;
}

export async function readProjectArtifact(
    root: string,
    path: string,
    kind: "plan" | "work-record" | "epic-artifact" | "report",
    registration?: RegisteredProject,
) {
    const project = projects.inspect(root);
    if (!project || (registration && registration.projectId !== project.id))
        throw new Error("The Session Project is unavailable.");
    const { plans, workRecords } = openPlanStore(project);
    if (kind === "report") {
        const id = path.slice("delivery/".length);
        const json = await plans.deliveryReport(id);
        if (json === undefined) throw new Error(`No delivery report recorded for ${id}.`);
        const text = formatDeliveryReportText(parseDeliveryReport(json));
        return {
            sessionPath: path,
            relativePath: `${path}.md`,
            markdown:
                text
                    .split("\n")
                    .map((line) => `    ${line}`)
                    .join("\n") + "\n",
            imageBaseDir: project.root,
        };
    }
    const ref = path.replace(/^(?:docs\/plans|docs\/work-records|plans|work-records|qa)\//, "").replace(/\.md$/i, "");
    const document = kind === "work-record" ? await workRecords.get(ref) : await plans.get(ref);
    const markdown = kind === "epic-artifact" ? await plans.manualQa(document.id) : document.body;
    if (!markdown) throw new Error("This artifact has no saved Markdown.");
    const prefix = kind === "plan" ? "plans" : kind === "work-record" ? "work-records" : "qa";
    return {
        sessionPath: prefix + "/" + document.id,
        relativePath: prefix + "/" + document.name + ".md",
        markdown,
        imageBaseDir: project.root,
    };
}

/** Load a registered artifact without following links outside its Project. */
export async function readSessionArtifact(
    root: string,
    artifact: SessionArtifactReference,
    registration?: RegisteredProject,
): Promise<LoadedSessionArtifact> {
    const { kind, path } = artifact;
    if (kind === "prototype" && path.startsWith("prototypes/")) {
        const runwieldSessionId = registration?.runwieldSessionId?.trim();
        if (!runwieldSessionId) {
            throw new Error("Session prototype artifact requires a Session ID.");
        }
        const project = projects.inspect(root);
        if (!project || (registration?.projectId && registration.projectId !== project.id)) {
            throw new Error("The Session Project is unavailable.");
        }
        const prototypeId = path.slice("prototypes/".length);
        const prototype = await readSessionPrototypeForArtifact(project, runwieldSessionId, prototypeId);
        return {
            ...artifact,
            markdown: "",
            imageBaseDir: project.root,
            prototype,
        };
    }
    if (
        kind === "plan" ||
        kind === "work-record" ||
        (kind === "epic-artifact" && path.startsWith("qa/")) ||
        (kind === "report" && path.startsWith("delivery/"))
    ) {
        const { markdown, imageBaseDir } = await readProjectArtifact(
            root,
            path,
            kind,
            registration?.projectId ? { projectId: registration.projectId } : undefined,
        );
        return { ...artifact, markdown, imageBaseDir };
    }
    const canonicalRoot = await fsRealpath(root);
    const absolutePath = await fsRealpath(resolve(canonicalRoot, path));
    const artifactRelativePath = relative(canonicalRoot, absolutePath);
    if (
        !artifactRelativePath ||
        isAbsolute(artifactRelativePath) ||
        artifactRelativePath === ".." ||
        artifactRelativePath.startsWith(`..${sep}`)
    ) {
        throw new Error("Session artifact is outside its Project.");
    }
    return {
        ...artifact,
        markdown: await fsReadFile(absolutePath, "utf8"),
        imageBaseDir: dirname(absolutePath),
    };
}
