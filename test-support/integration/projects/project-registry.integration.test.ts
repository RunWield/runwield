import { projects, type Project } from "@runwield/projects";
import { deepEqual, equal } from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { captureForegroundProcess } from "@runwield/resources/process";
import { defineCommittedGitFixture } from "../../git-test-fixture.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";

const fixture = defineCommittedGitFixture();

interface WorkspacePackage {
    name: string;
    dependencies?: Record<string, string>;
}

async function installProjectsForWorker(consumerRoot: string) {
    const sourceRoot = fileURLToPath(new URL("../../../packages/", import.meta.url));
    const installed = new Set<string>();
    async function install(name: string) {
        if (installed.has(name)) return;
        installed.add(name);
        const source = join(sourceRoot, basename(name));
        const manifest: WorkspacePackage = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
        equal(manifest.name, name);
        await cp(source, join(consumerRoot, "node_modules", name), {
            recursive: true,
            filter: (file) => basename(file) !== "node_modules",
        });
        for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
            equal(version, "workspace:*", "The fixture installs private workspace dependencies");
            await install(dependency);
        }
    }
    await mkdir(join(consumerRoot, "node_modules", "@runwield"), { recursive: true });
    await install("@runwield/projects");
}

async function readFromWorker(consumerRoot: string, project: Project) {
    const program = `
        import { projects } from "@runwield/projects";
        const project = projects.byIdSync(process.argv[1]);
        console.log(JSON.stringify([project, projects.inspect(project.root)]));`;
    const result = await captureForegroundProcess(process.execPath, {
        args: ["--no-install", "-e", program, project.id],
        cwd: consumerRoot,
    });
    equal(result.code, 0, new TextDecoder().decode(result.stderr));
    deepEqual(JSON.parse(new TextDecoder().decode(result.stdout)), [project, project]);
}

test("Workspace and an independent worker resolve the same zero-Plan project before and after a move", async () => {
    const consumer = await mkdtemp(join(tmpdir(), "projects-worker-"));
    const root = await fixture.checkout();
    const moved = root + "-moved";
    const workspace = openOwnerCoordinationStore();
    try {
        await installProjectsForWorker(consumer);
        const project = await projects.open(root);
        const registration = workspace.projects.register({ root });
        equal(registration.projectId, project.id);
        await readFromWorker(consumer, project);

        await rename(root, moved);
        const relinked = workspace.projects.relink({ projectId: registration.projectId, newRoot: moved });
        equal(relinked.projectId, project.id);
        const current = await projects.open(moved);
        equal(current.id, project.id);
        await readFromWorker(consumer, current);
    } finally {
        workspace.close();
        await Promise.all([root, moved, consumer].map((path) => rm(path, { recursive: true, force: true })));
    }
});
