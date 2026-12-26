import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, test } from "bun:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPlanPrototypeTool } from "./plan-prototype.ts";

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
    const block = result.content[0];
    if (block?.type !== "text" || typeof block.text !== "string") throw new Error("Expected text content");
    return block.text;
}

test("plan_prototype tool submits contained HTML, lists, reads, retires, and rejects path escapes", async () => {
    const tempRoot = await mkdtemp(join(getHomeDir(), "plan-prototype-tool-"));
    const repoDir = join(tempRoot, "repo");
    const outsideFile = join(tempRoot, "secret.html");
    try {
        await Bun.$`mkdir -p ${repoDir}`.quiet();
        await Bun.$`git init ${repoDir}`.quiet();
        await writeFile(outsideFile, "<html><body>secret</body></html>", "utf8");
        await writeFile(
            join(repoDir, "checkout.html"),
            "<!doctype html><html><body><h1>Checkout</h1></body></html>",
            "utf8",
        );
        await symlink(outsideFile, join(repoDir, "escape.html"));

        const project = await projects.open(repoDir);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "checkout-plan", body: "Checkout Plan" });

        const tool = createPlanPrototypeTool(repoDir);
        const exec = (callId: string, params: Parameters<typeof tool.execute>[1]) =>
            tool.execute(callId, params, undefined, undefined, {} as ExtensionToolContext);

        await expect(
            exec("call-1", {
                action: "submit",
                planId: plan.id,
                prototypeId: "checkout",
                filePath: "../secret.html",
                title: "Escape",
                screens: [],
                states: [],
            }),
        ).rejects.toThrow();

        await expect(
            exec("call-2", {
                action: "submit",
                planId: plan.id,
                prototypeId: "checkout",
                filePath: "escape.html",
                title: "Symlink Escape",
                screens: [],
                states: [],
            }),
        ).rejects.toThrow();

        const submitted = await exec("call-3", {
            action: "submit",
            planId: plan.id,
            prototypeId: "checkout",
            filePath: "checkout.html",
            title: "Checkout",
            screens: [{ id: "cart", label: "Cart" }],
            states: [{ id: "ready", label: "Ready" }],
        });
        expect(firstText(submitted)).toContain("rev-1");

        const listed = await exec("call-4", {
            action: "list",
            planId: plan.id,
        });
        expect(firstText(listed)).toContain("checkout (Checkout)");

        const read = await exec("call-5", {
            action: "read",
            planId: plan.id,
            prototypeId: "checkout",
        });
        expect(firstText(read)).toContain("<h1>Checkout</h1>");

        await exec("call-6", {
            action: "retire",
            planId: plan.id,
            prototypeId: "checkout",
        });
        const listedAfterRetire = await exec("call-7", {
            action: "list",
            planId: plan.id,
        });
        expect(firstText(listedAfterRetire)).toBe("No prototypes found.");
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});
