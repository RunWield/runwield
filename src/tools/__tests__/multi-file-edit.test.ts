import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import type { MultiFileEditParams } from "@runwield/tools";
import { validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import { assertEquals } from "../../testing/assertions.ts";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { match as assertMatch, throws as assertThrows } from "node:assert/strict";
import { join, dirname } from "node:path";
import { createMultiFileEditTool } from "@runwield/session-runtime/host/native-tools/multi-file-edit";

type MultiFileEditTool = ReturnType<typeof createMultiFileEditTool>;

type MultiFileEditContext = Parameters<MultiFileEditTool["execute"]>[4];
type NativeExecutionResult = Awaited<ReturnType<MultiFileEditTool["execute"]>>;

interface MultiFileEditExecutionResult extends NativeExecutionResult {
    isError?: boolean;
}

interface ToolContentProjection {
    type: string;
    text?: string;
}

async function executeMultiFileEdit(
    tool: MultiFileEditTool,
    params: MultiFileEditParams,
): Promise<MultiFileEditExecutionResult> {
    validateToolArguments(tool, {
        type: "toolCall",
        id: "multi-file-edit-call-1",
        name: tool.name,
        arguments: { ...params, edits: params.edits.map((edit) => ({ ...edit })) },
    });
    const execute = tool.execute;
    return await execute(
        "multi-file-edit-call-1",
        params,
        new AbortController().signal,
        () => {},
        {} as MultiFileEditContext,
    );
}

test("multi_file_edit applies replacements across multiple files", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    const firstPath = join(dir, "first.txt");
    const secondPath = join(dir, "second.txt");
    await fsWriteFile(firstPath, "alpha\nbeta\ngamma\n");
    await fsWriteFile(secondPath, "one\ntwo\nthree\n");

    const tool = createMultiFileEditTool(dir);
    const result = await executeMultiFileEdit(tool, {
        edits: [
            { path: "first.txt", oldText: "beta", newText: "BETA" },
            { path: "second.txt", oldText: "two", newText: "TWO" },
        ],
    });

    const text = result.content.map((c: ToolContentProjection) => c.text || "").join("");
    assertMatch(text, /2 replacements across 2 files/i);
    assertEquals(result.isError, undefined);
    assertEquals(await fsReadFile(firstPath, "utf8"), "alpha\nBETA\ngamma\n");
    assertEquals(await fsReadFile(secondPath, "utf8"), "one\nTWO\nthree\n");

    await fsRm(dir, { recursive: true });
});

test("multi_file_edit applies same-file replacements against original content", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    const filePath = join(dir, "same-file.txt");
    await fsWriteFile(filePath, "first\nsecond\nthird\n");

    const tool = createMultiFileEditTool(dir);
    const result = await executeMultiFileEdit(tool, {
        edits: [
            { path: "same-file.txt", oldText: "first", newText: "FIRST" },
            { path: "same-file.txt", oldText: "third", newText: "THIRD" },
        ],
    });

    const text = result.content.map((c: ToolContentProjection) => c.text || "").join("");
    assertMatch(text, /2 replacements across 1 file/i);
    assertEquals(await fsReadFile(filePath, "utf8"), "FIRST\nsecond\nTHIRD\n");

    await fsRm(dir, { recursive: true });
});

test("multi_file_edit applies legacy edits and rejects incomplete edits without changing the file", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        const filePath = join(dir, "legacy.txt");
        await fsWriteFile(filePath, "a\nb\n");
        const tool = createMultiFileEditTool(dir);
        const prepared = tool.prepareArguments?.({
            path: "legacy.txt",
            edits: [
                { oldText: "a", newText: "A" },
                { oldText: "b", newText: "B" },
            ],
        }) as MultiFileEditParams;
        await executeMultiFileEdit(tool, prepared);
        assertEquals(await fsReadFile(filePath, "utf8"), "A\nB\n");
        for (const input of [{ foo: "bar" }, { edits: [] }, { path: "legacy.txt", edits: [{ oldText: "A" }] }]) {
            const args = tool.prepareArguments?.(input) as JsonObject;
            assertThrows(
                () =>
                    validateToolArguments(tool, {
                        type: "toolCall",
                        id: "bad-edit",
                        name: tool.name,
                        arguments: args,
                    }),
                /Validation failed/,
            );
            assertEquals(await fsReadFile(filePath, "utf8"), "A\nB\n");
        }
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

import { packageFixture } from "../../shared/testing/plan-package-fixture.ts";

test("multi_file_edit uses canonical Plan operations and rolls back an earlier edit after a later mismatch", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "first", contextMarkdown: "# First\n\noriginal\n" });
        await authorCheckoutPlan(fixture.root, { planName: "second", contextMarkdown: "# Second\n\noriginal\n" });
        const { recordPlanEvent } = await import("../../shared/testing/plan-state-fixture.ts");
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "first",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "first",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        const first = (await checkoutPlanDocuments.open(fixture.root).load("first"))!;
        const second = (await checkoutPlanDocuments.open(fixture.root).load("second"))!;
        const tool = createMultiFileEditTool(fixture.root);
        const metadata = join(dirname(first.path), "plan.wld.json");
        const record = join(dirname(dirname(dirname(first.path))), "project.wld.json");
        for (const protectedPath of [metadata, record]) {
            const before = await fsReadFile(protectedPath, "utf8");
            const refused = await executeMultiFileEdit(tool, {
                edits: [
                    { path: first.path, oldText: "original", newText: "partial" },
                    { path: protectedPath, oldText: before, newText: "{}" },
                ],
            });
            assertEquals(refused.isError, true);
            assertEquals(await fsReadFile(protectedPath, "utf8"), before);
            assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.markdown, first.markdown);
        }
        const failed = await executeMultiFileEdit(tool, {
            edits: [
                { path: first.path, oldText: "original", newText: "changed" },
                { path: second.path, oldText: "missing", newText: "changed" },
            ],
        });
        assertEquals(failed.isError, true);
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.markdown, first.markdown);
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.attrs.status, "ready_for_work");
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.revision, first.revision);
        const succeeded = await executeMultiFileEdit(tool, {
            edits: [
                { path: first.path, oldText: "original", newText: "changed" },
                { path: second.path, oldText: "original", newText: "changed" },
            ],
        });
        assertEquals(succeeded.isError, undefined);
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.markdown, "# First\n\nchanged\n");
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("second"))!.attrs.status, "draft");
        assertEquals((await checkoutPlanDocuments.open(fixture.root).load("first"))!.attrs.status, "draft");
    } finally {
        await fixture.cleanup();
    }
});
