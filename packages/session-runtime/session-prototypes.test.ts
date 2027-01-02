import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, test } from "bun:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { bundleDir } from "@runwield/session-files";
import { getHomeDir } from "@runwield/resources/home";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectSessionDirectory } from "./persistence/file-session-storage.ts";
import {
    listSessionPrototypes,
    readSessionPrototype,
    retireSessionPrototype,
    submitSessionPrototype,
} from "./session-prototypes.ts";
import { readSessionArtifact } from "./read-session-artifact.ts";
import { createPlanPrototypeTool, type PrototypeToolSession } from "./native-tools/plan-prototype.ts";
import type { SessionArtifactReference } from "./persistence/file-session-store-types.ts";

const htmlV1 = "<!doctype html><html><body><main>Session Proto v1</main></body></html>";
const htmlV2 = "<!doctype html><html><body><main>Session Proto v2</main></body></html>";

async function withTempProject(fn: (root: string, projectId: string) => Promise<void>) {
    const tempRoot = await mkdtemp(join(getHomeDir(), "rw-session-proto-"));
    try {
        const project = await projects.open(tempRoot);
        await fn(tempRoot, project.id);
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
}

test("Session prototypes support submit, dedup, optional screens/states, read, integrity check, and retire", async () => {
    await withTempProject(async (root) => {
        const project = projects.inspect(root)!;
        const sessionId = "sess-proto-1";

        const first = await submitSessionPrototype(project, sessionId, {
            prototypeId: "state-machine",
            title: "State Machine",
            html: htmlV1,
        });
        expect(first.deduplicated).toBe(false);
        expect(first.ref).toEqual({ sessionId, prototypeId: "state-machine", revisionId: "rev-1" });
        expect(first.revision.screens).toEqual([]);
        expect(first.revision.states).toEqual([]);

        const dup = await submitSessionPrototype(project, sessionId, {
            prototypeId: "state-machine",
            title: "State Machine",
            html: htmlV1,
        });
        expect(dup.deduplicated).toBe(true);
        expect(dup.ref.revisionId).toBe("rev-1");

        const second = await submitSessionPrototype(project, sessionId, {
            prototypeId: "state-machine",
            title: "State Machine v2",
            html: htmlV2,
            screens: [{ id: "overview", label: "Overview" }],
            states: [{ id: "idle", label: "Idle" }],
        });
        expect(second.deduplicated).toBe(false);
        expect(second.ref.revisionId).toBe("rev-2");

        const listed = await listSessionPrototypes(project, sessionId);
        expect(listed).toHaveLength(1);
        expect(listed[0]?.latestRevision.revisionId).toBe("rev-2");

        const read = await readSessionPrototype(project, second.ref);
        expect(read.html).toBe(htmlV2);

        await expect(
            submitSessionPrototype(project, sessionId, {
                prototypeId: "../escape",
                title: "Bad",
                html: htmlV1,
            }),
        ).rejects.toThrow(/Invalid prototype ID/);

        await retireSessionPrototype(project, sessionId, "state-machine");
        expect(await listSessionPrototypes(project, sessionId)).toHaveLength(0);
        expect(await listSessionPrototypes(project, sessionId, { includeRetired: true })).toHaveLength(1);

        const htmlPath = join(
            bundleDir(projectSessionDirectory(project), sessionId),
            "prototypes",
            "state-machine",
            "rev-2.html",
        );
        await writeFile(htmlPath, "<html>tampered</html>", "utf8");
        await expect(readSessionPrototype(project, second.ref)).rejects.toThrow(/integrity check/);
    });
});

test("plan_prototype without planId stores Session prototype and registers artifact readable by readSessionArtifact", async () => {
    await withTempProject(async (root, projectId) => {
        const htmlFile = join(root, "explore.html");
        await writeFile(htmlFile, htmlV1, "utf8");
        const registered: SessionArtifactReference[] = [];
        const sessionId = "sess-ideator-1";

        const fakeSession: PrototypeToolSession = {
            getManagedMetadata: () => ({ projectId, runwieldSessionId: sessionId }),
            getManagedOperationCapability: () => ({
                registerArtifact: (options) => {
                    const ref: SessionArtifactReference = {
                        artifactId: "art-1",
                        kind: options.kind,
                        path: options.path,
                        title: options.title,
                        registeredAt: new Date().toISOString(),
                        registeredBy: options.registeredBy,
                        sourceSegmentId: null,
                    };
                    registered.push(ref);
                    return ref;
                },
            }),
        };

        const tool = createPlanPrototypeTool(root, fakeSession, "ideator");
        const submitted = await tool.execute(
            "call-1",
            {
                action: "submit",
                prototypeId: "layout-sketch",
                title: "Layout Sketch",
                filePath: "explore.html",
            },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        expect(submitted.content[0]?.type === "text" && submitted.content[0].text).toContain(
            `session:${sessionId}/layout-sketch@rev-1`,
        );
        expect(registered).toHaveLength(1);
        expect(registered[0]?.kind).toBe("prototype");
        expect(registered[0]?.path).toBe("prototypes/layout-sketch");

        const loaded = await readSessionArtifact(root, registered[0]!, {
            projectId,
            runwieldSessionId: sessionId,
        });
        expect(loaded.prototype?.html).toBe(htmlV1);
        expect(loaded.prototype?.item.prototypeId).toBe("layout-sketch");
        expect(loaded.prototype?.revision.revisionId).toBe("rev-1");

        await expect(readSessionArtifact(root, registered[0]!, { projectId })).rejects.toThrow(/Session ID/);
    });
});

test("plan_prototype defaults to technical scope for planner and architect", async () => {
    await withTempProject(async (root) => {
        const project = projects.inspect(root)!;
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "tech-plan", body: "# Tech Plan" });
        const htmlFile = join(root, "diagram.html");
        await writeFile(htmlFile, htmlV1, "utf8");

        const tool = createPlanPrototypeTool(root, undefined, "planner");
        await tool.execute(
            "call-1",
            {
                action: "submit",
                planId: plan.id,
                prototypeId: "flow",
                title: "Flow Explorer",
                filePath: "diagram.html",
            },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        const listed = await plans.listPrototypes(plan.id);
        expect(listed[0]?.scope).toBe("technical");
        expect(listed[0]?.latestRevision.screens).toEqual([]);
        expect(listed[0]?.latestRevision.states).toEqual([]);
    });
});
