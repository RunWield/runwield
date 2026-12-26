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
