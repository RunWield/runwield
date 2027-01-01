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

test("plan_prototype promote copies any Session prototype onto a Plan across agents and Sessions", async () => {
    await withTempProject(async (root, projectId) => {
        const project = projects.inspect(root)!;
        const { plans } = openPlanStore(project);
        const techPlan = await plans.write({ name: "tech-promote-plan", body: "# Tech Promote" });
        const productPlan = await plans.write({ name: "product-promote-plan", body: "# Product Promote" });

        const sourceSessionId = "sess-ideator-src";
        await submitSessionPrototype(project, sourceSessionId, {
            prototypeId: "checkout-explore",
            title: "Checkout Exploration",
            html: htmlV2,
            screens: [{ id: "cart", label: "Cart" }],
            states: [{ id: "empty", label: "Empty" }],
            initHook: "setPrototypeState",
        });

        // Cross-session list works without active managed capability.
        const plannerOtherSession: PrototypeToolSession = {
            getManagedMetadata: () => ({ projectId, runwieldSessionId: "sess-planner-other" }),
        };
        const plannerTool = createPlanPrototypeTool(root, plannerOtherSession, "planner");
        const listed = await plannerTool.execute(
            "call-list",
            { action: "list", sourceSessionId },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        expect(listed.content[0]?.type === "text" && listed.content[0].text).toContain("checkout-explore");

        // Planner promotes an Ideator-created prototype with default technical scope.
        const promotedTech = await plannerTool.execute(
            "call-promote-tech",
            {
                action: "promote",
                planId: techPlan.id,
                sourceSessionId,
                prototypeId: "checkout-explore",
            },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        expect(promotedTech.content[0]?.type === "text" && promotedTech.content[0].text).toContain(
            `session:${sourceSessionId}/checkout-explore@rev-1 -> ${techPlan.id}/checkout-explore@rev-1`,
        );
        const techList = await plans.listPrototypes(techPlan.id);
        expect(techList[0]?.scope).toBe("technical");
        expect(techList[0]?.latestRevision.screens).toEqual([{ id: "cart", label: "Cart" }]);
        expect(techList[0]?.latestRevision.states).toEqual([{ id: "empty", label: "Empty" }]);
        expect(techList[0]?.latestRevision.initHook).toBe("setPrototypeState");
        const techRead = await plans.readPrototype(
            { planId: techPlan.id, prototypeId: "checkout-explore", revisionId: "rev-1" },
            { requestingPlanId: techPlan.id },
        );
        expect(techRead.html).toBe(htmlV2);

        // Product Planner promotes from active Session with targetPrototypeId and title overrides.
        const productSession: PrototypeToolSession = {
            getManagedMetadata: () => ({ projectId, runwieldSessionId: sourceSessionId }),
        };
        const productTool = createPlanPrototypeTool(root, productSession, "product-planner");
        await productTool.execute(
            "call-promote-product",
            {
                action: "promote",
                planId: productPlan.id,
                prototypeId: "checkout-explore",
                targetPrototypeId: "checkout-ux",
                title: "Checkout UX",
            },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        const productList = await plans.listPrototypes(productPlan.id);
        expect(productList[0]?.prototypeId).toBe("checkout-ux");
        expect(productList[0]?.title).toBe("Checkout UX");
        expect(productList[0]?.scope).toBeUndefined();

        // Missing required arguments and tampered source HTML fail.
        await expect(
            plannerTool.execute(
                "call-no-plan",
                { action: "promote", sourceSessionId, prototypeId: "checkout-explore" },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            ),
        ).rejects.toThrow(/requires planId/);
        await expect(
            plannerTool.execute(
                "call-no-proto",
                { action: "promote", planId: techPlan.id, sourceSessionId },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            ),
        ).rejects.toThrow(/requires prototypeId/);
        const unhostedTool = createPlanPrototypeTool(root, undefined, "planner");
        await expect(
            unhostedTool.execute(
                "call-no-session",
                { action: "promote", planId: techPlan.id, prototypeId: "checkout-explore" },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            ),
        ).rejects.toThrow(/active managed Session or sourceSessionId/);

        // Cross-session write (submit/retire) is still rejected.
        await expect(
            createPlanPrototypeTool(
                root,
                {
                    getManagedMetadata: () => ({ projectId, runwieldSessionId: "sess-other" }),
                    getManagedOperationCapability: () => ({
                        registerArtifact: () => {
                            throw new Error("should not register");
                        },
                    }),
                },
                "planner",
            ).execute(
                "call-cross-retire",
                { action: "retire", sourceSessionId, prototypeId: "checkout-explore" },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            ),
        ).rejects.toThrow(/active Session/);

        const htmlPath = join(
            bundleDir(projectSessionDirectory(project), sourceSessionId),
            "prototypes",
            "checkout-explore",
            "rev-1.html",
        );
        await writeFile(htmlPath, "<html>tampered</html>", "utf8");
        await expect(
            plannerTool.execute(
                "call-tampered",
                {
                    action: "promote",
                    planId: techPlan.id,
                    sourceSessionId,
                    prototypeId: "checkout-explore",
                },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            ),
        ).rejects.toThrow(/integrity check/);
    });
});
