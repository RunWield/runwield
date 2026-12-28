import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { extractYaml } from "@runwield/parsing/front-matter";
import manifest from "../../../../../plugins/antigravity/plugin.json" with { type: "json" };
import mcp from "../../../../../plugins/antigravity/mcp_config.json" with { type: "json" };
import adapter from "../../../../../plugins/antigravity/runwield-adapter.json" with { type: "json" };
import { attachedHost } from "@runwield/connect/hosts";

const PLUGIN = fileURLToPath(new URL("../../../../../plugins/antigravity/", import.meta.url));

interface AgyValidateFinding {
    severity: string;
    message: string;
}

interface AgyValidateReport {
    findings: AgyValidateFinding[];
}

async function readText(relPath: string): Promise<string> {
    return (await readFile(join(PLUGIN, relPath), "utf8")).replace(/\s+/g, " ");
}

function includesAll(text: string, expected: string[]): void {
    for (const item of expected) assert(text.includes(item), `Missing contract text: ${item}`);
}

async function markdownFilesUnder(root: string, prefix = ""): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
        const rel = join(prefix, entry.name);
        if (entry.isDirectory()) found.push(...(await markdownFilesUnder(root, rel)));
        else if (entry.isFile() && entry.name.endsWith(".md")) found.push(rel);
    }
    return found.sort();
}

test("Antigravity plugin manifest, MCP config, assets, and adapter metadata stay synchronized", async () => {
    assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
    assert.equal(manifest.name, "runwield");
    assert.equal(manifest.displayName, "RunWield Connect");
    assert.equal(manifest.logo, "assets/logo.svg");
    assert.equal(manifest.suggestedPrompts.length, 3);
    assert((await stat(join(PLUGIN, "assets/logo.svg"))).isFile());
    assert((await stat(join(PLUGIN, "README.md"))).isFile());
    for (const omitted of ["hooks.json", "rules"]) {
        await assert.rejects(stat(join(PLUGIN, omitted)), { code: "ENOENT" });
    }
    const server = mcp.mcpServers.connect;
    assert.equal(server.command, "wld");
    assert.equal(server.timeoutSeconds, 3600);
    assert.deepEqual(server.args, [
        "attached",
        "mcp",
        "antigravity",
        "--adapter-version",
        manifest.version,
        "--adapter-contract",
        String(adapter.adapterContract),
    ]);
    assert.deepEqual(
        Object.entries(server.tools)
            .filter(([, cfg]) => cfg.eager)
            .map(([name]) => name)
            .sort(),
        ["activate", "get_instructions", "get_role_instructions", "status"],
    );
});

test("Antigravity skills, references, and markdown links stay valid and carry matching workflow contracts", async () => {
    const host = attachedHost("antigravity");
    assert(host);
    for (const name of ["wld", "wld-ideator", "wld-guide"] as const) {
        const file = join(PLUGIN, "skills", name, "SKILL.md");
        const raw = await readFile(file, "utf8");
        const frontmatter = extractYaml(raw).attrs;
        assert.equal(frontmatter.name, name);
        assert.equal(typeof frontmatter.description, "string");
        assert.equal(frontmatter["disable-model-invocation"], true);
    }
    for (const rel of await markdownFilesUnder(PLUGIN)) {
        const file = join(PLUGIN, rel);
        const raw = await readFile(file, "utf8");
        for (const match of raw.matchAll(/\]\(([^)]+)\)/g)) {
            const link = match[1];
            if (/^(?:https?:|#)/.test(link)) continue;
            const target = join(dirname(file), link.split("#")[0]);
            assert(!relative(PLUGIN, target).startsWith(".."), `Link escapes plugin in ${rel}: ${link}`);
            assert((await stat(target)).isFile(), `Missing linked file in ${rel}: ${link}`);
        }
    }
    includesAll(await readText("skills/wld/SKILL.md"), [
        "`workflow.nextAction.dispatch`",
        '`status: "invalid"`',
        '`Workspace: "inherit"`',
        "`wld-worker`",
        "`wld-reviewer`",
        "`wld-recorder`",
        "`inspectOnly: true`",
        "`workflow.originHost`",
        "do not silently ignore, downgrade, substitute, or activate another workflow",
    ]);
    includesAll(await readText("skills/wld/references/planning.md"), [
        "start_planning",
        "`wld-worker`",
        '`Workspace: "inherit"`',
        host.implementEntrypoint,
        host.reviewEntrypoint,
    ]);
    includesAll(await readText("skills/wld/references/implementation.md"), [
        "`wld-worker`",
        '`Workspace: "inherit"`',
        "`workflowId`",
        "`actionId`",
        "`get_instructions`",
        "`task_completed`",
    ]);
    includesAll(await readText("skills/wld/references/validation.md"), [
        "`wld-reviewer`",
        "`wld-worker`",
        "`wld-recorder`",
        '`Workspace: "inherit"`',
        "`review_diff`",
        "`review_complete`",
        "`work_record_completed`",
        "`timeoutSeconds: 3600`",
    ]);
    includesAll(await readText("skills/wld/references/review-chat.md"), [
        "`get_pending_chat`",
        "`review_reply`",
        "`wld-worker`",
    ]);
    includesAll(await readText("skills/wld/references/conversation.md"), [
        "get_role_instructions",
        "runwield.attached.conversation/1",
        "wld-conversation",
        "send_message",
        'Workspace: "inherit"',
        host.ideatorEntrypoint,
        host.guideEntrypoint,
    ]);
});

test("Antigravity bundled subagents keep thin shells and exact read-only allowlists", async () => {
    for (const [name, readOnly, instructionTool] of [
        ["wld-worker", false, "get_instructions"],
        ["wld-reviewer", true, "get_instructions"],
        ["wld-recorder", true, "get_instructions"],
        ["wld-conversation", false, "get_role_instructions"],
    ] as const) {
        const raw = await readFile(join(PLUGIN, "agents", `${name}.md`), "utf8");
        const parsed = extractYaml(raw);
        const frontmatter = parsed.attrs;
        assert.equal(frontmatter.name, name);
        assert.equal(frontmatter.mainAgent, false);
        assert.equal(frontmatter.subagent, true);
        assert.equal(frontmatter.model, "inherit");
        assert.equal(frontmatter.inheritMcp, true);
        assert(parsed.body.includes(instructionTool), `${name} must fetch ${instructionTool}`);
        if (readOnly) {
            assert.deepEqual(frontmatter.tools, ["read_file", "send_message"]);
        }
    }
});

test("agy plugin validate --strict passes on plugins/antigravity when agy is installed", (context) => {
    const check = spawnSync("agy", ["--version"], { encoding: "utf8", timeout: 5000 });
    if (check.error || check.status !== 0) {
        context.skip("agy CLI not installed");
        return;
    }
    const result = spawnSync("agy", ["plugin", "validate", "--strict", "--json", PLUGIN], {
        encoding: "utf8",
        timeout: 15000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const parsed: AgyValidateReport = JSON.parse(result.stdout);
    assert.deepEqual(parsed.findings, []);
});
