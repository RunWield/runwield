import { deepEqual, equal, match } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import { getHomeDir } from "@runwield/resources/home";

const command = fileURLToPath(new URL("./import-workflow-metrics.ts", import.meta.url));
const retired = "99999999-1234-4abc-abcd-123456789abc";
const ts = "2026-01-02T12:00:00Z";
const oldRoot = "/saved/old/root";
const cwdHash = createHash("sha256").update(oldRoot).digest("hex");
const log = (...rows: JsonRecord[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const metric = (eventId: string) => ({ v: 2, event: "model_usage", eventId, ts, inputTokens: 50 });

function fixture(id: string, content: string) {
    const home = getHomeDir();
    const save = (relative: string, text: string) => {
        const path = join(home, ".wld", relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        return path;
    };
    const root = join(home, id);
    mkdirSync(root);
    save(`projects/${id}/project.json`, JSON.stringify({ id, root }));
    const target = save(`workflow-metrics/${id}/metrics.jsonl`, content);
    save(
        `workflow-metrics/${id}/state.json`,
        JSON.stringify({
            v: 1,
            collectionEpoch: { id: "enabled", enabled: true },
            historyEpoch: "current",
            journalBytes: Buffer.byteLength(content),
        }),
    );
    return {
        read: () => readFileSync(target, "utf8"),
        source: (bucket: string, rows: string) => save(`workflow-metrics/${bucket}/metrics.jsonl`, rows),
        run: (...args: string[]) =>
            spawnSync(process.execPath, [command, "--project", id, ...args], { encoding: "utf8" }),
        save,
    };
}

test("preview and repeatable apply merge both source formats without importing foreign or duplicate rows", () => {
    const existing = log({ ...metric("already-saved"), historyEpoch: "current" });
    const f = fixture("merge-project", existing);
    const legacy = { v: 1, event: "model_usage", ts, cwdHash };
    const folder = log(
        { ...metric("already-saved"), cwdHash, historyEpoch: "older" },
        { ...metric("folder-only"), cwdHash, historyEpoch: "older" },
        { ...metric("foreign"), cwdHash: "different-root" },
        legacy,
        legacy,
    );
    const oldId = log({ ...metric("folder-only"), historyEpoch: "retired" }, metric("id-only"), legacy);
    const a = f.source("--old-folder--", folder);
    const b = f.source(retired, oldId);
    const args = ["--source=--old-folder--", "--source", retired, "--legacy-root", oldRoot];
    const preview = f.run(...args);
    equal(preview.status, 0, preview.stderr);
    match(preview.stdout, /Would import 4 metric rows/);
    equal(f.read(), existing);
    const applied = f.run(...args, "--apply");
    equal(applied.status, 0, applied.stderr);
    match(applied.stdout, /Imported 4 metric rows/);
    const merged = f.read();
    equal(merged.slice(0, existing.length), existing);
    deepEqual(
        merged
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        [
            { ...metric("already-saved"), historyEpoch: "current" },
            { ...metric("folder-only"), cwdHash, historyEpoch: "current" },
            { ...legacy, historyEpoch: "current" },
            { ...legacy, historyEpoch: "current" },
            { ...metric("id-only"), historyEpoch: "current" },
        ],
    );
    const repeated = f.run(...args, "--apply");
    equal(repeated.status, 0, repeated.stderr);
    match(repeated.stdout, /Imported 0 metric rows/);
    equal(f.read(), merged);
    equal(readFileSync(a, "utf8"), folder);
    equal(readFileSync(b, "utf8"), oldId);
});

test("conflicting event content aborts the entire apply", () => {
    const original = log(metric("conflict"));
    const f = fixture("conflict-project", original);
    f.source(retired, log(metric("new"), { ...metric("conflict"), inputTokens: 999 }));
    const result = f.run("--source", retired, "--apply");
    equal(result.status, 1);
    match(result.stderr, /Conflicting event IDs/);
    equal(f.read(), original);
});

test("an existing export approval blocks apply without changing either journal", () => {
    const original = log(metric("existing"));
    const f = fixture("export-project", original);
    const data = log(metric("not-approved-for-export"));
    const source = f.source(retired, data);
    f.save(
        "settings.json",
        JSON.stringify({ metricsExport: { destinations: [{ projects: [{ projectId: "export-project" }] }] } }),
    );
    const result = f.run("--source", retired, "--apply");
    equal(result.status, 1);
    match(result.stderr, /metrics export approvals/);
    equal(f.read(), original);
    equal(readFileSync(source, "utf8"), data);
});

test("apply does not restore metrics from before a destination history clear", () => {
    const original = log({ v: 1, event: "history_epoch", ts: "2026-02-01T00:00:00Z", historyEpoch: "current" });
    const f = fixture("cleared-project", original);
    f.source(retired, log(metric("cleared"), { ...metric("newer"), ts: "2026-02-02T00:00:00Z" }));
    const result = f.run("--source", retired, "--apply");
    equal(result.status, 0, result.stderr);
    equal(f.read(), original + log({ ...metric("newer"), ts: "2026-02-02T00:00:00Z", historyEpoch: "current" }));
});
