import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    realpath as fsRealpath,
    rm as fsRm,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { readSessionArtifact } from "@runwield/session-runtime/read-session-artifact";
import type { SessionArtifactReference } from "@runwield/session-runtime/persistence";

const artifact: SessionArtifactReference = {
    artifactId: "artifact-1",
    kind: "prd",
    path: "docs/requirements.md",
    title: "Requirements",
    registeredAt: "2026-09-19T00:00:00.000Z",
    registeredBy: "Ideator",
    sourceSegmentId: "segment-1",
};

test("artifact readers share canonical Markdown loading and reject escaped paths", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    const outside = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await fsMkdir(join(root, `docs`));
        await fsWriteFile(join(root, `${artifact.path}`), "# Requirements\n\nShared reader.\n");
        const document = await readSessionArtifact(root, artifact);
        assertEquals(document.markdown, "# Requirements\n\nShared reader.\n");
        assertEquals(document.imageBaseDir, join(await fsRealpath(root), "docs"));
        assertEquals(document.kind, "prd");
        await fsWriteFile(join(outside, `private.md`), "outside project");
        await fsSymlink(join(outside, `private.md`), join(root, `escape.md`));
        await assertRejects(
            () => readSessionArtifact(root, { ...artifact, path: "escape.md" }),
            Error,
            "outside its Project",
        );
    } finally {
        await fsRm(root, { recursive: true });
        await fsRm(outside, { recursive: true });
    }
});

test("Session Plan and QA references follow stable IDs across renames and reject foreign Projects", async () => {
    const first = await fsMkdtemp(join(tmpdir(), "session-artifact-project-"));
    const second = await fsMkdtemp(join(tmpdir(), "session-artifact-project-"));
    try {
        const project = await projects.open(first);
        const foreign = await projects.open(second);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "epic", body: "# Current Plan\n", type: "epic" });
        const writer = await plans.lock(plan.id, "QA");
        await plans.saveManualQa(writer, "- [ ] Check Epic");
        await plans.unlock(writer);
        await plans.rename(plan.id, "renamed");
        await plans.write({ name: "epic", body: "# Unrelated replacement" });
        const ref = { ...artifact, kind: "plan", path: `plans/${plan.id}` } as const;
        const saved = await readSessionArtifact(first, ref, { projectId: project.id });
        assertEquals(saved.markdown, "# Current Plan\n");
        assertEquals(saved.imageBaseDir, project.root);
        const qa = await readSessionArtifact(first, { ...artifact, kind: "epic-artifact", path: `qa/${plan.id}` });
        assertEquals(qa.markdown, "- [ ] Check Epic");
        await assertRejects(
            () => readSessionArtifact(second, ref, { projectId: project.id }),
            Error,
            "Session Project is unavailable",
        );
        await assertRejects(
            () => readSessionArtifact(first, ref, { projectId: foreign.id }),
            Error,
            "Session Project is unavailable",
        );
    } finally {
        await Promise.all([first, second].map((path) => fsRm(path, { recursive: true, force: true })));
    }
});

test("the Session reader opens a delivery report after the Plan moves to the archive", async (t) => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-artifact-project-"));
    t.after(() => fsRm(root, { recursive: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "docs", body: "Update the guide." });
    const writer = await plans.lock(plan.id, "validation");
    await plans.saveDeliveryReport(
        writer,
        JSON.stringify({
            version: 1,
            planName: plan.name,
            heading: "Code delivered",
            deliveredCommit: "published",
            rows: [{ label: "Mechanical tests / CI", outcome: "Passed", detail: "1 recorded run.", tone: "success" }],
            artifacts: [],
            settings: "codereview = ask",
            workRecordFailed: false,
        }),
    );
    await plans.unlock(writer);
    await plans.archive(plan.id);
    const ref = { ...artifact, kind: "report", path: `delivery/${plan.id}` } as const;
    const document = await readSessionArtifact(root, ref, { projectId: project.id });
    assertEquals(document.kind, "report");
    assertStringIncludes(document.markdown, "Delivered commit: published");
    assertStringIncludes(document.markdown, "Mechanical tests / CI: Passed");
});
