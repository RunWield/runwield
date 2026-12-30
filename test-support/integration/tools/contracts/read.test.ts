import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    rm as fsRm,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../assertions.ts";
import { basename, join, parse } from "node:path";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../../process-global-lock.ts";
import { Text } from "@earendil-works/pi-tui";
import {
    initTheme,
    type ExtensionToolContext,
    type Theme,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
    createRunWieldReadToolDefinition,
    type DisplayImage,
} from "@runwield/session-runtime/host/native-file-shell-tools";

initTheme();

type ReadTool = ReturnType<typeof createRunWieldReadToolDefinition>;

type ReadToolArgs = Parameters<ReadTool["execute"]>[1];

interface LegacyReadToolArgs extends Omit<ReadToolArgs, "path"> {
    file_path: string;
}

type FixtureReadArgs = ReadToolArgs | LegacyReadToolArgs;

interface ToolContentPart {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
}

interface FixtureReadDetails {
    blocked?: boolean;
    runwieldDisplayImages?: DisplayImage[];
}

interface FixtureReadResult {
    content: ToolContentPart[];
    details?: FixtureReadDetails;
    isError?: boolean;
    structuredContent?: Awaited<ReturnType<ReadTool["execute"]>>["structuredContent"];
}

interface FixtureRenderContext {
    lastComponent: Text;
    args?: FixtureReadArgs;
    showImages?: boolean;
}

type FixtureExecute = (
    id: string,
    params: FixtureReadArgs,
    signal: AbortSignal,
    onUpdate: () => void,
    ctx: Partial<ExtensionToolContext>,
) => Promise<FixtureReadResult>;

type NativeRenderContext = Parameters<NonNullable<ReadTool["renderResult"]>>[3];

type FixtureRender = (
    result: FixtureReadResult,
    options: Pick<ToolRenderResultOptions, "expanded">,
    theme: Partial<Theme>,
    context: NativeRenderContext | FixtureRenderContext,
) => Text;

async function executeRead(tool: ReadTool, params: FixtureReadArgs, signal = new AbortController().signal) {
    const execute = tool.execute as FixtureExecute;
    return await execute("read-call-1", params, signal, () => {}, {});
}

test("read wrapper still returns binary git index content to the model", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        await fsMkdir(join(dir, ".git"), { recursive: true });
        await fsWriteFile(join(dir, ".git", "index"), new Uint8Array([68, 73, 82, 67, 0, 7, 1, 2]));

        const tool = createRunWieldReadToolDefinition(dir);
        const result = await executeRead(tool, { path: ".git/index" });

        assertEquals(result.isError, undefined);
        assertEquals(result.details?.blocked, undefined);
        assertStringIncludes(result.content[0].text || "", "DIRC");
        assertEquals((result.content[0].text || "").includes("\u0007"), true);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("read wrapper renders binary/control-byte results as header-only output", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        for (const content of ["A\u0007B", "A\u0000B", "A\ufffdB"]) {
            await fsWriteFile(join(dir, "blob.bin"), content);

            const tool = createRunWieldReadToolDefinition(dir);
            const result = await executeRead(tool, { path: "blob.bin" });
            const component = (tool.renderResult as FixtureRender)?.(
                result,
                { expanded: true },
                { fg: (_name: string, text: string) => text },
                { lastComponent: new Text("stale", 0, 0) },
            );

            assertEquals(component.render(80), []);
        }
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("read wrapper keeps binary display suppression after result serialization", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        await fsWriteFile(join(dir, "archive.zip"), new Uint8Array([80, 75, 3, 4, 20, 0, 0, 0]));

        const tool = createRunWieldReadToolDefinition(dir);
        const result = await executeRead(tool, { path: "archive.zip" });
        const serializedResult: FixtureReadResult = JSON.parse(JSON.stringify(result));
        const component = (tool.renderResult as FixtureRender)?.(
            serializedResult,
            { expanded: true },
            { fg: (_name: string, text: string) => text },
            { lastComponent: new Text("stale", 0, 0) },
        );

        assertEquals(result.content[0].text?.startsWith("PK"), true);
        assertEquals(component.render(80), []);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("read wrapper attaches display images for at-prefixed image paths", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
        await fsWriteFile(join(dir, "image.png"), imageBytes);

        const tool = createRunWieldReadToolDefinition(dir);
        const result = await executeRead(tool, { path: "@image.png" });

        assertEquals(result.details?.runwieldDisplayImages, [{ base64: "iVBORw0KGgo=", mimeType: "image/png" }]);
        assertEquals(
            result.content.some((part) => part.type === "image"),
            true,
        );
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("read wrapper delegates image rendering to terminal capability handling", () => {
    const tool = createRunWieldReadToolDefinition("/tmp");
    const component = (tool.renderResult as FixtureRender)?.(
        {
            content: [
                { type: "text", text: "Read image file [image/png]" },
                { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            ],
        },
        { expanded: true },
        { fg: (_name: string, text: string) => text },
        {
            lastComponent: new Text("", 0, 0),
            args: { path: "image.png" },
            showImages: false,
        },
    );

    const rendered = component.render(80).join("\n");
    assertStringIncludes(rendered, "Read image file [image/png]");
    assertStringIncludes(rendered, "image/png");
});

test("read wrapper allows normal text files to render normally", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "portable-tool-"));
    try {
        await fsWriteFile(join(dir, "README.md"), "# Hello\n\tSafe text.\r\n");

        const tool = createRunWieldReadToolDefinition(dir);
        const result = await executeRead(tool, { path: "README.md" });
        const component = (tool.renderResult as FixtureRender)?.(
            result,
            { expanded: true },
            { fg: (_name: string, text: string) => text },
            { lastComponent: new Text("", 0, 0), args: { path: "README.md" } },
        );

        assertEquals(result.isError, undefined);
        assertStringIncludes(result.content[0].text || "", "# Hello");
        assertEquals(component.render(80).join("\n").includes("# Hello"), true);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

async function withReadFixture(run: (tool: ReadTool, dir: string) => Promise<void>, parent = tmpdir()) {
    const dir = await fsMkdtemp(join(parent, "markdown-read-"));
    try {
        await run(createRunWieldReadToolDefinition(dir), dir);
    } finally {
        await fsRm(dir, { recursive: true });
    }
}

const guide =
    "# Guide\n\n## Plan review\nReview the draft.\n### Review gates\nCheck approval.\n\n## Execution\nRun the plan.";

test("MDREAD-1: returns only the matched markdown section with a full-file re-run notice", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "guide.md"), guide);

        const result = await executeRead(tool, { path: "guide.md#plan-review" });
        const expected =
            '## Plan review\nReview the draft.\n### Review gates\nCheck approval.\n\n\n[Showing section "Plan review" (lines 3-7 of 9) from guide.md. Re-run read without #plan-review on "guide.md" to read the whole file.]';
        assertEquals(result.content[0].text, expected);
        assertEquals(result.structuredContent, expected);
    });
});

test("MDREAD-2: matches slugs, duplicate suffixes, raw heading text, and ignores fenced code headings", async () => {
    await withReadFixture(async (tool, dir) => {
        const fenced = "```bash\n# fake-heading\n```\n~~~\n# tilde-fake\n~~~";
        const markdown = `# **Overview**\nFirst.\n${fenced}\n# Overview\nSecond.\n# Plan Review\nThird.`;
        await fsWriteFile(join(dir, "guide.md"), markdown);

        const first = await executeRead(tool, { path: "guide.md#overview" });
        assertEquals(first.content[0].text?.split("\n\n[")[0], `# **Overview**\nFirst.\n${fenced}`);
        for (const [anchor, section] of [
            ["overview-1", "# Overview\nSecond."],
            ["Plan%20Review", "# Plan Review\nThird."],
            ["Plan review", "# Plan Review\nThird."],
        ]) {
            const result = await executeRead(tool, { path: `guide.md#${anchor}` });
            assertEquals(result.content[0].text?.split("\n\n[")[0], section);
        }
        for (const anchor of ["fake-heading", "tilde-fake"]) {
            const result = await executeRead(tool, { path: `guide.md#${anchor}` });
            assertStringIncludes(result.content[0].text ?? "", `[Section "#${anchor}" was not found`);
        }
    });
});

test("MDREAD-3: falls back to the whole file with a warning when the heading anchor is missing", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "guide.md"), guide);
        const notice = '[Section "#does-not-exist" was not found in guide.md. Showing the whole file.]';
        const result = await executeRead(tool, { path: "guide.md#does-not-exist" });
        assertEquals(result.isError, undefined);
        assertEquals(result.content[0].text, `${guide}\n\n${notice}`);
        assertEquals(result.structuredContent, result.content[0].text);

        const range = { offset: 4, limit: 2 };
        const plain = await executeRead(tool, { path: "guide.md", ...range });
        const anchored = await executeRead(tool, { file_path: "guide.md#does-not-exist", ...range });
        assertStringIncludes(anchored.content[0].text ?? "", "Review the draft.\n### Review gates");
        assertEquals(anchored.content[0].text, `${plain.content[0].text}\n\n${notice}`);

        // The selected page is safe text, but the bare file still needs binary display suppression.
        await fsWriteFile(join(dir, "guide.md"), "Control: \u0007\nSafe line");
        const binary = await executeRead(tool, { path: "guide.md#does-not-exist", offset: 2 });
        assertStringIncludes(binary.content[0].text ?? "", "Safe line");
        assertEquals(renderRead(tool, binary, { path: "guide.md#does-not-exist" }), "");
    });
});

test("MDREAD-3: keeps the missing-section warning short for an oversized anchor", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "guide.md"), guide);
        const result = await executeRead(tool, { path: `guide.md#${"x".repeat(60000)}` });
        const [text, notice] = (result.content[0].text ?? "").split("\n\n[");
        assertEquals(text, guide);
        assertStringIncludes(notice ?? "", "was not found");
        assertEquals(Buffer.byteLength(notice ?? "") <= 512, true);
        assertEquals(result.structuredContent, result.content[0].text);
    });
});

test("MDREAD-1: treats a file URL fragment as a section unless the literal hash file exists", async () => {
    await withReadFixture(async (tool, dir) => {
        const filename = join(dir, "guide.md");
        const path = `${pathToFileURL(filename).href}#plan-review`;
        await fsWriteFile(filename, guide);
        const section = await executeRead(tool, { path, offset: 2, limit: 1 });
        assertEquals(section.content[0].text?.split("\n\n[")[0], "Review the draft.");
        assertStringIncludes(section.content[0].text ?? "", 'Showing section "Plan review"');

        await fsWriteFile(`${filename}#plan-review`, "Literal filename.");
        assertEquals((await executeRead(tool, { path })).content[0].text, "Literal filename.");
    });
});

test("MDREAD-1: opens the same file with and without an anchor when an absolute path goes above a symlink", async () => {
    await withReadFixture(async (tool, dir) => {
        const child = join(dir, "other", "child");
        await fsMkdir(child, { recursive: true });
        await fsSymlink(child, join(dir, "link"), "junction");
        await fsWriteFile(join(dir, "other", "guide.md"), "# Setup\nWrong file.\n# After");
        await fsWriteFile(join(dir, "guide.md"), "# Setup\nSame file.\n# After");
        const path = `${join(dir, "link")}/../guide.md`;
        const plain = await executeRead(tool, { path });
        const section = await executeRead(tool, { path: `${path}#setup` });
        assertEquals(plain.content[0].text, "# Setup\nSame file.\n# After");
        assertEquals(section.content[0].text?.split("\n\n[")[0], "# Setup\nSame file.");
    });
});

test(
    "MDREAD-1: uses the process drive for rooted Windows paths without a drive",
    { skip: process.platform !== "win32" },
    async () => {
        await withReadFixture(async (_tool, dir) => {
            await fsWriteFile(join(dir, "guide.md"), "# Setup\nProcess drive.\n# After");
            await withProcessGlobalTestLock(async () => {
                const cwd = getCwd();
                process.chdir(dir);
                try {
                    const { root } = parse(getCwd());
                    const otherDrive = root.toUpperCase().startsWith("C:") ? "D:" : "C:";
                    const tool = createRunWieldReadToolDefinition(`${otherDrive}\\work`);
                    const path = join(getCwd(), "guide.md").slice(root.length - 1);
                    const plain = await executeRead(tool, { path });
                    const section = await executeRead(tool, { path: `${path}#setup` });
                    assertEquals(plain.content[0].text, "# Setup\nProcess drive.\n# After");
                    assertEquals(section.content[0].text?.split("\n\n[")[0], "# Setup\nProcess drive.");
                } finally {
                    process.chdir(cwd);
                }
            });
        });
    },
);

test("MDREAD-4: preserves non-markdown hash paths, literal hash markdown filenames, and at-prefixed anchors", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "notes.md#literal"), "Literal filename.");
        await fsWriteFile(join(dir, "notes.md"), "# Literal\nBare filename.");
        await fsWriteFile(join(dir, "script.ts#section"), "Non-Markdown filename.");
        await fsWriteFile(join(dir, "guide.md"), guide);
        assertEquals((await executeRead(tool, { path: "notes.md#literal" })).content[0].text, "Literal filename.");
        assertEquals(
            (await executeRead(tool, { path: "script.ts#section" })).content[0].text,
            "Non-Markdown filename.",
        );

        const atPath = await executeRead(tool, { path: "@guide.md#plan-review" });
        assertEquals(atPath.content[0].text?.startsWith("## Plan review\nReview the draft."), true);
    });
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "guide.md"), guide);
        const homePath = await executeRead(tool, { path: `@~//${basename(dir)}/guide.md#plan-review` });
        assertEquals(homePath.content[0].text?.startsWith("## Plan review\nReview the draft."), true);
    }, getHomeDir());
});

test("MDREAD-4: tries the old filename spelling when the literal spelling is a dangling symlink", async () => {
    await withReadFixture(async (tool, dir) => {
        const target = join(dir, "missing");
        await fsMkdir(target);
        await fsSymlink(target, join(dir, "@notes.md"), "junction");
        await fsRm(target, { recursive: true });
        const notes = "# Setup\nSelected.\n# After";
        await fsWriteFile(join(dir, "notes.md"), notes);

        const plain = await executeRead(tool, { path: "@notes.md" });
        assertEquals(plain.content[0].text, notes);
        const section = await executeRead(tool, { path: "@notes.md#setup" });
        assertEquals(section.content[0].text?.split("\n\n[")[0], "# Setup\nSelected.");
    });
});

test("MDREAD-2: reads raw and URL-encoded anchors longer than a filename", async () => {
    await withReadFixture(async (tool, dir) => {
        const heading = "漢".repeat(100);
        const section = `# ${heading}\nSelected.`;
        await fsWriteFile(join(dir, "guide.md"), `${section}\n# After`);
        for (const anchor of [heading, encodeURIComponent(heading)]) {
            const result = await executeRead(tool, { path: `guide.md#${anchor}` });
            const [text, notice] = (result.content[0].text ?? "").split("\n\n[");
            assertEquals(text, section);
            assertStringIncludes(notice ?? "", `Showing section "${heading.slice(0, 10)}`);
            assertStringIncludes(notice ?? "", "without the anchor");
            assertEquals(Buffer.byteLength(notice ?? "") <= 512, true);
        }
    });
});

test("MDREAD-4: uses Pi's Unicode space normalization for literal filenames and sections", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "my notes.md#backup"), "Literal filename.");
        await fsWriteFile(join(dir, "my notes.md"), "# Backup\nBare filename.\n# Setup\nSelected.\n# After");

        const literal = await executeRead(tool, { path: "my\u00a0notes.md#backup" });
        assertEquals(literal.content[0].text, "Literal filename.");
        const section = await executeRead(tool, { path: "my\u00a0notes.md#setup" });
        assertEquals(section.content[0].text?.split("\n\n[")[0], "# Setup\nSelected.");
    });
});

test("MDREAD-4: prefers Pi's literal curly-apostrophe filename over a section", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "plan’s.md#setup"), "Literal filename.");
        await fsWriteFile(join(dir, "plan's.md"), "# Setup\nWrong file.");
        const literal = await executeRead(tool, { path: "plan's.md#setup" });
        assertEquals(literal.content[0].text, "Literal filename.");
    });
});

test("MDREAD-1: selects a section from the same filename variant as a full read", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "plan’s.md"), "# Setup\nSelected.\n# After");
        const plain = await executeRead(tool, { path: "plan's.md" });
        const section = await executeRead(tool, { path: "plan's.md#setup" });
        assertEquals(plain.content[0].text, "# Setup\nSelected.\n# After");
        assertEquals(section.content[0].text?.split("\n\n[")[0], "# Setup\nSelected.");
    });
});

test("reports the normal read error for a missing bare file", async () => {
    await withReadFixture(async (tool) => {
        const plain = await assertRejects(() => executeRead(tool, { path: "missing.md" }), Error, "ENOENT");
        const anchored = await assertRejects(() => executeRead(tool, { path: "missing.md#section" }));
        assertEquals(anchored.message, plain.message);
    });
});

test("MDREAD-5: applies offset, limit, and truncation within a matched markdown section", async () => {
    await withReadFixture(async (tool, dir) => {
        const lines = Array.from({ length: 2001 }, (_, index) => `Line ${index + 1}`);
        await fsWriteFile(join(dir, "guide.md"), ["# Before", "# Long section", ...lines, "# After"].join("\n"));
        const path = "guide.md#long-section";
        const page = await executeRead(tool, { path, offset: 2, limit: 2 });
        assertEquals(page.content[0].text?.split("\n\n[")[0], "Line 1\nLine 2");
        assertStringIncludes(page.content[0].text ?? "", "Use offset=4 to continue");

        const lineCapped = await executeRead(tool, { path });
        const lineText = lineCapped.content[0].text ?? "";
        assertEquals(lineText.split("\n\n[")[0].split("\n").length, 2000);
        assertStringIncludes(lineText, "Use offset=2001 to continue");
        assertStringIncludes(lineText, '[Showing section "Long section" (lines 2-2003 of 2004)');
        const nextPage = await executeRead(tool, { path, offset: 2001 });
        assertEquals(nextPage.content[0].text?.split("\n\n[")[0], "Line 2000\nLine 2001");

        const wideLine = "é".repeat(13000);
        await fsWriteFile(join(dir, "guide.md"), ["# Long section", wideLine, wideLine, "# After"].join("\n"));
        const byteCapped = await executeRead(tool, { path });
        const byteText = byteCapped.content[0].text ?? "";
        assertEquals(byteText.split("\n\n[")[0], `# Long section\n${wideLine}`);
        assertStringIncludes(byteText, "Use offset=3 to continue");
        assertStringIncludes(byteText, '[Showing section "Long section" (lines 1-3 of 4)');

        await fsWriteFile(join(dir, "guide.md"), ["# Long section", wideLine.repeat(2), "Tail"].join("\n"));
        const oversizedLine = await executeRead(tool, { path, offset: 2 });
        const oversizedText = oversizedLine.content[0].text ?? "";
        assertEquals(oversizedText.includes(wideLine), false);
        assertStringIncludes(oversizedText, "Use offset=3 to continue after this line");
    });
});

test("MDREAD-5: names the section and anchor on a page read from a long path", async () => {
    await withReadFixture(async (tool, dir) => {
        const directory = "d".repeat(240);
        await fsMkdir(join(dir, directory));
        await fsWriteFile(join(dir, directory, "guide.md"), "# Setup\nSelected.\n# After");
        const result = await executeRead(tool, { path: `${directory}/guide.md#setup`, offset: 2 });
        const [text, notice] = (result.content[0].text ?? "").split("\n\n[");
        assertEquals(text, "Selected.");
        assertStringIncludes(notice ?? "", 'Showing section "Setup"');
        assertStringIncludes(notice ?? "", "without #setup");
        assertEquals(Buffer.byteLength(notice ?? "") <= 512, true);
    });
});

test("MDREAD-5: keeps section notices short even for giant headings and near-cap pages", async () => {
    await withReadFixture(async (tool, dir) => {
        const path = "guide.md#setup";
        const byteCap = 50 * 1024;
        const heading = `# Setup${"!".repeat(60000)}`;
        await fsWriteFile(join(dir, "guide.md"), `${heading}\nSelected.\n# After`);
        for (const offset of [1, 2]) {
            const result = await executeRead(tool, { path, offset });
            const text = result.content[0].text ?? "";
            assertEquals(Buffer.byteLength(text) < 1024, true);
            assertStringIncludes(text, '[Showing section "Setup');
            assertStringIncludes(text, "(lines 1-2 of 3)");
            assertStringIncludes(text, "without #setup");
            assertStringIncludes(text, "read the whole file");
            assertStringIncludes(text, offset === 1 ? "Use offset=2 to continue" : "Selected.");
            assertEquals(result.structuredContent, text);
        }

        const nearCap = `# Setup\nFirst.\n${"é".repeat((byteCap - 16) / 2)}`;
        await fsWriteFile(join(dir, "guide.md"), nearCap);
        const result = await executeRead(tool, { path });
        const text = result.content[0].text ?? "";
        assertEquals(Buffer.byteLength(text) <= byteCap, true);
        assertStringIncludes(text, "First.");
        assertStringIncludes(text, "Use offset=3 to continue");
        assertEquals(result.structuredContent, text);
    });
});

test("cancels a Markdown section read after execution starts", async () => {
    await withReadFixture(async (tool, dir) => {
        await fsWriteFile(join(dir, "guide.md"), guide);
        const controller = new AbortController();
        const result = executeRead(tool, { path: "guide.md#plan-review" }, controller.signal);
        controller.abort();
        await assertRejects(() => result, Error, "Operation aborted");
    });
});

function renderRead(tool: ReadTool, result: FixtureReadResult, args: FixtureReadArgs): string {
    const component = (tool.renderResult as FixtureRender)(
        result,
        { expanded: true },
        { fg: (_name: string, text: string) => `plain:${text}` },
        { lastComponent: new Text("stale", 0, 0), args },
    );
    return component.render(120).join("\n");
}

test("MDREAD-6: documents markdown anchor support on tool metadata and renders anchored results safely", async () => {
    await withReadFixture(async (tool, dir) => {
        assertStringIncludes(tool.description, "#heading");
        assertStringIncludes(tool.promptSnippet ?? "", "#heading");
        assertStringIncludes(tool.promptGuidelines?.join("\n") ?? "", "Omit #heading to read the whole file.");

        await fsWriteFile(join(dir, "guide.md"), guide);
        const path = "guide.md#plan-review";
        const result = await executeRead(tool, { path });
        const rendered = renderRead(tool, result, { file_path: path });
        assertStringIncludes(rendered, "Review the draft.");
        // Pi uses the plain theme callback instead of syntax highlighting if the extension is not recognized.
        const plainMarkdown = await executeRead(tool, { path: "guide.md" });
        assertEquals(
            rendered.includes("plain:"),
            renderRead(tool, plainMarkdown, { path: "guide.md" }).includes("plain:"),
        );

        await fsWriteFile(join(dir, "guide.md"), "## Plan review\nUnsafe \u0007 text");
        const unsafe = await executeRead(tool, { path });
        assertStringIncludes(unsafe.content[0].text ?? "", "Unsafe \u0007 text");
        assertEquals(renderRead(tool, unsafe, { path }), "");
    });
});
