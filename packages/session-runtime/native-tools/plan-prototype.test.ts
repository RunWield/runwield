import { expect, test } from "bun:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPlanPrototypeTool } from "./plan-prototype.ts";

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

        await expect(
            tool.execute("call-1", {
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
            tool.execute("call-2", {
                action: "submit",
                planId: plan.id,
                prototypeId: "checkout",
                filePath: "escape.html",
                title: "Symlink Escape",
                screens: [],
                states: [],
            }),
        ).rejects.toThrow();

        const submitted = await tool.execute("call-3", {
            action: "submit",
            planId: plan.id,
            prototypeId: "checkout",
            filePath: "checkout.html",
            title: "Checkout",
            screens: [{ id: "cart", label: "Cart" }],
            states: [{ id: "ready", label: "Ready" }],
        });
        expect(submitted.content[0].text).toContain("rev-1");

        const listed = await tool.execute("call-4", {
            action: "list",
            planId: plan.id,
        });
        expect(listed.content[0].text).toContain("checkout (Checkout)");

        const read = await tool.execute("call-5", {
            action: "read",
            planId: plan.id,
            prototypeId: "checkout",
        });
        expect(read.content[0].text).toContain("<h1>Checkout</h1>");

        await tool.execute("call-6", {
            action: "retire",
            planId: plan.id,
            prototypeId: "checkout",
        });
        const listedAfterRetire = await tool.execute("call-7", {
            action: "list",
            planId: plan.id,
        });
        expect(listedAfterRetire.content[0].text).toBe("No prototypes found.");
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});
