import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { deployedFactoryProject, projectBindingName, registerFactoryProject } from "./project.ts";

let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(getHomeDir(), "factory-checkout-"));
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

test("Factory provisioning reuses the registered Project and refuses an inactive registration", async () => {
    const owner = openOwnerCoordinationStore();
    try {
        const { projectId } = owner.projects.register({ root });
        expect(registerFactoryProject(root)).toBe(projectId);
        owner.projects.setStatus(projectId, "inactive");
        expect(() => registerFactoryProject(root)).toThrow(/inactive/);
        await expect(deployedFactoryProject("tenant", root)).rejects.toThrow(/inactive/);
        expect(owner.projects.get(projectId)?.status).toBe("inactive");
    } finally {
        owner.close();
    }
});

test("the read-only Factory lookup requires a registered checkout", async () => {
    const { id } = projects.openSync(root);
    await expect(deployedFactoryProject("tenant", root)).rejects.toThrow(/Project not found/);
    expect(registerFactoryProject(root)).toBe(id);
});

test("Factory preserves opaque Project IDs in their registered checkout", async () => {
    const id = "Team_Project-7";
    await mkdir(join(root, ".wld"));
    await writeFile(join(root, ".wld", "project.json"), JSON.stringify({ id }));
    expect(registerFactoryProject(root)).toBe(id);
    expect(projects.identify(root).id).toBe(id);
});

test("Factory keeps UUID binding names and encodes case-sensitive opaque IDs", () => {
    // These binding names must agree with the controller tests.
    expect(projectBindingName("12ca2ff6-6c4d-4af2-b073-c96e4947dac0")).toBe(
        "factory-project-12ca2ff6-6c4d-4af2-b073-c96e4947dac0",
    );
    expect(projectBindingName("Team_Project-7")).toBe("factory-project-445cb98adebd807605e666e400ade18cf6f5d5a2");
    expect(projectBindingName("team_project-7")).toBe("factory-project-9b0934513c6cc661aad6e557ac74d5c2a35e3c28");
});
