import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { extractMarkdownSection, parseMarkdownAnchorTarget, slugifyMarkdownHeading } from "./markdown-section.ts";

test("splits the last hash in Markdown paths and preserves path prefixes", () => {
    deepStrictEqual(parseMarkdownAnchorTarget("@docs#2/guide.MD#setup"), {
        barePath: "@docs#2/guide.MD",
        anchor: "setup",
    });
    deepStrictEqual(parseMarkdownAnchorTarget("~/guide.markdown#install"), {
        barePath: "~/guide.markdown",
        anchor: "install",
    });
    deepStrictEqual(parseMarkdownAnchorTarget("guide.mdx#api"), { barePath: "guide.mdx", anchor: "api" });
    for (const path of ["docs#2/guide.md", "guide.md", "guide.md#", "script.ts#section"]) {
        strictEqual(parseMarkdownAnchorTarget(path), null, path);
    }
});

test("makes slugs from formatted heading text without the link destinations or HTML tags", () => {
    strictEqual(slugifyMarkdownHeading("**Café**: [`API`](docs/api(v2).md) <em>版本 2</em>!"), "café-api-版本-2");
    strictEqual(slugifyMarkdownHeading("Read [Docs][guide]"), "read-docs");
});

test("MDREAD-2: selects headings whose inline code contains tag-like text", () => {
    const markdown = "# Using ``List<T>`x`` <em>now</em>\nSelected.\n# After";
    deepStrictEqual(extractMarkdownSection(markdown, "using-listtx-now")?.lines, [
        "# Using ``List<T>`x`` <em>now</em>",
        "Selected.",
    ]);
});

for (const [heading, slug] of [
    ["[Array[T]](types.md)", "arrayt"],
    ["[Matrix[0][1]](types.md)", "matrix01"],
    ["[Map[Array[T]]](types.md)", "maparrayt"],
    ["[Array[T]][types]", "arrayt"],
    ["[**Map**[Array[`]`T]]](types(v2).md)", "maparrayt"],
]) {
    test(`MDREAD-2: uses the balanced link label in ${heading} for the slug`, () => {
        const markdown = `# ${heading}\nSelected.\n# After`;
        deepStrictEqual(extractMarkdownSection(markdown, slug)?.lines, [`# ${heading}`, "Selected."]);
    });
}

test("MDREAD-2: omits image destinations inside link labels and retains alt text", () => {
    const heading = "# [Build![](badge.svg)](ci.md)";
    const headingWithAlt = "# [Build ![passing](badge.svg)](ci.md)";
    const markdown = `${heading}\nSelected.\n${headingWithAlt}\nAlso selected.\n# After`;
    deepStrictEqual(extractMarkdownSection(markdown, "build")?.lines, [heading, "Selected."]);
    deepStrictEqual(extractMarkdownSection(markdown, "build-passing")?.lines, [headingWithAlt, "Also selected."]);
});

test("extracts the original ATX heading and nested lines until a sibling or parent heading", () => {
    const markdown = [
        "# Before",
        "   ## Setup ###  ",
        "### Details",
        "###### Deep",
        "####### Not a heading",
        "    ## Indented code",
        "##NoSpace",
        "## Keep#",
        "# End",
    ].join("\r\n");
    deepStrictEqual(extractMarkdownSection(markdown, "setup"), {
        headingText: "Setup",
        headingLevel: 2,
        anchor: "setup",
        startLine: 2,
        endLine: 7,
        totalFileLines: 9,
        lines: [
            "   ## Setup ###  ",
            "### Details",
            "###### Deep",
            "####### Not a heading",
            "    ## Indented code",
            "##NoSpace",
        ],
    });
    strictEqual(extractMarkdownSection(markdown, "deep")?.headingLevel, 6);
    strictEqual(extractMarkdownSection(markdown, "keep")?.headingText, "Keep#");
    deepStrictEqual(extractMarkdownSection(markdown, "end")?.lines, ["# End"]);
});

test("ignores headings until the matching fence closes", () => {
    const fencedLines = [
        "   ````bash",
        "# First fake",
        "```",
        "# Short fence",
        "~~~~",
        "# Wrong fence",
        "```` not a closing fence",
        "# Still inside",
        "`````",
        "~~~ example",
        "# Tilde fake",
        "   ~~~  ",
    ];
    const markdown = ["## Setup", ...fencedLines, "## After"].join("\n");
    deepStrictEqual(extractMarkdownSection(markdown, "setup")?.lines, ["## Setup", ...fencedLines]);
    for (const anchor of ["first-fake", "short-fence", "wrong-fence", "still-inside", "tilde-fake"]) {
        strictEqual(extractMarkdownSection(markdown, anchor), null, anchor);
    }
    strictEqual(extractMarkdownSection(markdown, "after")?.headingText, "After");
});

test("assigns unique slugs and prefers them over raw heading text or a slugified anchor", () => {
    const markdown = ["# A", "# A-1", "# A", "# A-2", "# A", "# Plan **Review**?", "# Plan Review!"].join("\n");
    strictEqual(extractMarkdownSection(markdown, "A-1")?.startLine, 2);
    strictEqual(extractMarkdownSection(markdown, "A-2")?.startLine, 3);
    strictEqual(extractMarkdownSection(markdown, "a-2-1")?.startLine, 4);
    strictEqual(extractMarkdownSection(markdown, "a-3")?.startLine, 5);
    strictEqual(extractMarkdownSection(markdown, "Plan Review!")?.startLine, 7);
    strictEqual(extractMarkdownSection(markdown, "PLAN REVIEW")?.startLine, 6);
});

test("decodes percent escapes and still matches raw text containing a percent sign", () => {
    const markdown = "# Café\n\n# 100%-Done";
    strictEqual(extractMarkdownSection(markdown, "Caf%C3%A9")?.headingText, "Café");
    strictEqual(extractMarkdownSection(markdown, "100%-done")?.headingText, "100%-Done");
});
