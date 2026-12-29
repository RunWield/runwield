import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { getCapabilities, Markdown, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";

import { initRunWieldTheme } from "@runwield/terminal-theme";
initRunWieldTheme();

import { getMarkdownTheme } from "@runwield/terminal-theme";
import { MermaidMarkdown } from "./mermaid-markdown.ts";
import type { MermaidMarkdownOptions } from "./mermaid-markdown.ts";

type MermaidRenderer = NonNullable<MermaidMarkdownOptions["renderMermaid"]>;

function plain(lines: string[]) {
    return lines.map((line) => stripAnsi(line)).join("\n");
}

function renderMermaidMarkdown(text: string, width = 100, renderMermaid?: MermaidRenderer) {
    const md = new MermaidMarkdown(text, 0, 0, getMarkdownTheme(), undefined, undefined, { renderMermaid });
    return md.render(width);
}

function fence(body: string) {
    return `before\n\n\`\`\`mermaid\n${body}\n\`\`\`\n\nafter`;
}

test("MermaidMarkdown matches upstream Markdown outside fenced blocks", () => {
    const text = "# Heading\n\nA paragraph with **strong** text and `code`.\n\n- one\n- two";
    const upstream = new Markdown(text, 0, 0, getMarkdownTheme());
    const mermaid = new MermaidMarkdown(text, 0, 0, getMarkdownTheme());

    assertEquals(mermaid.render(80), upstream.render(80));
});

test("MermaidMarkdown displays completed code blocks without fence markers", () => {
    const text = [
        "```text\nQuick Fix -> merge\n```",
        "```diff\n-old\n+new\n```",
        "  ```typescript\n  const done = true;\n  ```",
        "> ```\n> **literal code**\n> ```",
        "````\n``` inside the block\n````",
    ].join("\n\n");
    const rendered = plain(renderMermaidMarkdown(text));

    for (const content of ["Quick Fix -> merge", "-old", "+new", "const done = true;", "**literal code**"]) {
        assertStringIncludes(rendered, content);
    }
    const backticks = rendered.match(/```[^\n]*/g)?.map((line) => line.trimEnd());
    assertEquals(backticks, ["``` inside the block"], "Keep only the backticks in the code itself");
});

test("MermaidMarkdown keeps ordinary fence markers until the closing fence arrives", () => {
    const markdown = new MermaidMarkdown("```text\nwork in progress\n``", 0, 0, getMarkdownTheme());
    assertStringIncludes(plain(markdown.render(80)), "```text");

    markdown.setText("```text\nwork in progress\n```");
    const rendered = plain(markdown.render(80));
    assertStringIncludes(rendered, "work in progress");
    assert(!rendered.includes("```"));
});

test("MermaidMarkdown renders URLs with BEL-delimited terminal hyperlinks", () => {
    const capabilities = getCapabilities();
    setCapabilities({ ...capabilities, hyperlinks: true });
    try {
        const url = "https://github.com/gandazgul/runwield/pull/80";
        const rendered = renderMermaidMarkdown(`Opened draft PR #80: ${url}.`, 120).join("\n");

        assertStringIncludes(stripAnsi(rendered), `Opened draft PR #80: ${url}.`);
        assertStringIncludes(rendered, `\x1b]8;;${url}\x07`);
        assertStringIncludes(rendered, "\x1b]8;;\x07.");
    } finally {
        setCapabilities(capabilities);
    }
});

test("MermaidMarkdown renders a completed top-level flowchart as Unicode", () => {
    const rendered = plain(renderMermaidMarkdown(fence("graph TD\n  A --> B"), 120));

    assertStringIncludes(rendered, "before");
    assertStringIncludes(rendered, "after");
    assertStringIncludes(rendered, "┌");
    assert(!rendered.includes("```mermaid"));
});

test("MermaidMarkdown keeps source until a closing fence is complete", () => {
    const partial = plain(renderMermaidMarkdown("```mermaid\ngraph TD\n  A --> B\n``", 120));
    assertStringIncludes(partial, "```mermaid");
    assert(!partial.includes("┌"));

    const complete = plain(renderMermaidMarkdown("```mermaid\ngraph TD\n  A --> B\n```", 120));
    assertStringIncludes(complete, "┌");
    assert(!complete.includes("```mermaid"));
});

test("MermaidMarkdown falls back for malformed, empty, unsupported, tilde, extra-info, and nested fences", () => {
    const examples = [
        "```mermaid\nthis is not mermaid\n```",
        "```mermaid\n\n```",
        "```mermaid\npie\n  title Unsupported here\n```",
        "~~~mermaid\ngraph TD\n  A --> B\n~~~",
        "```mermaid title=extra\ngraph TD\n  A --> B\n```",
        "> ```mermaid\n> graph TD\n>   A --> B\n> ```",
    ];

    for (const example of examples) {
        const rendered = plain(renderMermaidMarkdown(example, 120));
        assertStringIncludes(rendered, "mermaid");
    }
});

test("MermaidMarkdown renders supported Mermaid families", () => {
    const examples = [
        "sequenceDiagram\n  participant A\n  participant B\n  A->>B: Hi",
        "stateDiagram-v2\n  [*] --> Idle\n  Idle --> [*]",
        "classDiagram\n  class Animal\n  Animal <|-- Cat",
        "erDiagram\n  USER ||--o{ ORDER : places",
    ];

    for (const source of examples) {
        const rendered = plain(renderMermaidMarkdown(`\`\`\`mermaid\n${source}\n\`\`\``, 160));
        assert(!rendered.includes("```mermaid"), `expected rendered diagram for ${source}`);
        assert(rendered.includes("┌") || rendered.includes("╭") || rendered.includes("●"), rendered);
    }
});

test("MermaidMarkdown falls back instead of wrapping diagrams that do not fit", () => {
    const source = "graph LR\n  AlphaLabel --> BetaLabel --> GammaLabel --> DeltaLabel";
    const narrow = renderMermaidMarkdown(`\`\`\`mermaid\n${source}\n\`\`\``, 20);
    const narrowPlain = plain(narrow);

    assertStringIncludes(narrowPlain, "```mermaid");
    assert(narrow.every((line: string) => visibleWidth(line) <= 20));
});

test("MermaidMarkdown reevaluates cached diagrams when width changes", () => {
    let calls = 0;
    const md = new MermaidMarkdown(
        "```mermaid\ngraph TD\n  A --> B\n```",
        0,
        0,
        getMarkdownTheme(),
        undefined,
        undefined,
        {
            renderMermaid: () => {
                calls++;
                return "┌───┐\n│ A │\n└───┘";
            },
        },
    );

    const wide = plain(md.render(20));
    const narrow = plain(md.render(4));
    const wideAgain = plain(md.render(20));

    assertStringIncludes(wide, "┌───┐");
    assertStringIncludes(narrow, "```");
    assert(!narrow.includes("┌───┐"));
    assertStringIncludes(wideAgain, "┌───┐");
    assertEquals(calls, 1);
});

test("MermaidMarkdown renders multiple fences independently", () => {
    const text = "```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\ngraph TD\n  C --> D\n```";
    const rendered = plain(renderMermaidMarkdown(text, 120));

    assertStringIncludes(rendered, "A");
    assertStringIncludes(rendered, "C");
    assert(!rendered.includes("```mermaid"));
});

test("MermaidMarkdown caches renderer failures by source", () => {
    let calls = 0;
    const md = new MermaidMarkdown(
        "```mermaid\ngraph TD\n  A --> B\n```",
        0,
        0,
        getMarkdownTheme(),
        undefined,
        undefined,
        {
            renderMermaid: () => {
                calls++;
                throw new Error("boom");
            },
        },
    );

    assertStringIncludes(plain(md.render(120)), "```mermaid");
    md.invalidate();
    assertStringIncludes(plain(md.render(120)), "```mermaid");
    assertEquals(calls, 1);
});
