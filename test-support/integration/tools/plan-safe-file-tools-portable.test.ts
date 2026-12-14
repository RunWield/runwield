import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { plans } from "@runwield/plans";
import { splitPlanMarkdownBody } from "@runwield/plans/format";
import { equal, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSingleEditToolDefinition } from "@runwield/session-runtime/host/native-file-shell-tools";
import { wrapPlanSafeFileTool } from "./plan-safe-file-tools.ts";

test("portable Plan tools create once and preserve bytes after rejected edits", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "portable-plan-tool-"));
    const path = "docs/plans/nested/tool.md";
    const initial = "# Tool Plan\n\nUnique original text.\n";
    try {
        await withRetainedPlanFixture(cwd, async () => {
            const write = wrapPlanSafeFileTool(createWriteToolDefinition(cwd), { cwd, mode: "write" });
            const edit = wrapPlanSafeFileTool(createSingleEditToolDefinition(cwd), { cwd, mode: "edit" });
            const created = await write.execute(
                "create",
                { path, content: initial },
                undefined,
                undefined,
                undefined as never,
            );
            ok(!created.isError);
            const original = await readFile(join(cwd, path), "utf8");
            const { planId, status, origin } = plans.documents.parse(original).attrs;
            ok(plans.identity.isValid(planId));
            equal(status, "draft");
            equal(origin, "internal");
            equal(splitPlanMarkdownBody(original).body, `\n${initial}`);
            const refused = await write.execute(
                "overwrite",
                { path, content: "lost bytes" },
                undefined,
                undefined,
                undefined as never,
            );
            equal(refused.isError, true);
            equal(await readFile(join(cwd, path), "utf8"), original);
            const changed = await edit.execute(
                "edit",
                { path, oldText: "Unique original text.", newText: "Reviewed text." },
                undefined,
                undefined,
                undefined as never,
            );
            ok(!changed.isError);
            const saved = await readFile(join(cwd, path), "utf8");
            equal(saved, original.replace("Unique original text.", "Reviewed text."));
            equal(plans.documents.parse(saved).attrs.planId, planId);
            const stale = await edit.execute(
                "stale",
                { path, oldText: "Unique original text.", newText: "stale overwrite" },
                undefined,
                undefined,
                undefined as never,
            );
            equal(stale.isError, true);
            equal(await readFile(join(cwd, path), "utf8"), saved);
            const changedIdentity = await edit.execute(
                "change-identity",
                { path, oldText: planId, newText: "different-plan" },
                undefined,
                undefined,
                undefined as never,
            );
            equal(changedIdentity.isError, true);
            equal(await readFile(join(cwd, path), "utf8"), saved);
        });
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("the single edit tool saves a canonical Plan document through its Project", async () => {
    const { packageFixture, create, read } = await import("../plans/testing/plan-package-fixture.ts");
    const fixture = await packageFixture();
    try {
        const plan = await create(fixture.identity, {
            documents: { "context.md": "# Plan\n", "validation.md": "Original validation.\n" },
        });
        const edit = wrapPlanSafeFileTool(createSingleEditToolDefinition(fixture.root), {
            cwd: fixture.root,
            mode: "edit",
        });
        const result = await edit.execute(
            "edit",
            {
                path: join(plan.path, "validation.md"),
                oldText: "Original validation.",
                newText: "Updated validation.",
            },
            undefined,
            undefined,
            undefined as never,
        );
        ok(!result.isError);
        const saved = await read(fixture.identity);
        const documents = saved.documents.map(({ name, bytes }) => [name, new TextDecoder().decode(bytes)] as const);
        const content = Object.fromEntries(documents);
        equal(content["context.md"], "# Plan\n");
        equal(content["validation.md"], "Updated validation.\n");
    } finally {
        await fixture.cleanup();
    }
});

test("Pi and the Plan Store protect metadata through home, URL, parent and symbolic paths", async () => {
    const { packageFixture, create } = await import("../plans/testing/plan-package-fixture.ts");
    const { relative } = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const { getHomeDir } = await import("@runwield/resources/home");
    const f = await packageFixture();
    try {
        const plan = await create(f.identity);
        const metadata = join(plan.path, "plan.wld.json");
        const before = await readFile(metadata);
        const tool = wrapPlanSafeFileTool(createWriteToolDefinition(f.root), { cwd: f.root, mode: "write" });
        const write = (path: string) =>
            tool.execute("write", { path, content: "source" }, undefined, undefined, undefined as never);
        await symlink(plan.path, join(f.root, "alias"), "dir");
        for (const path of [
            "~/" + relative(getHomeDir(), metadata),
            "@~/" + relative(getHomeDir(), metadata),
            pathToFileURL(metadata).href,
            join("alias", "plan.wld.json"),
            relative(f.root, metadata),
        ]) {
            ok((await write(path)).isError, path);
            equal((await readFile(metadata)).equals(before), true);
        }
        const foreign = join(getHomeDir(), ".wld", "projects", "foreign", "plan.wld.json");
        ok((await write(foreign)).isError);
        ok(!(await write("ordinary.txt")).isError);
        equal(await readFile(join(f.root, "ordinary.txt"), "utf8"), "source");
    } finally {
        await f.cleanup();
    }
});
