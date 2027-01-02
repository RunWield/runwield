import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { projects } from "@runwield/projects";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { openPlanStore, workRecordSummary, workRecordTitle } from "./index.ts";

async function fixture() {
    const folder = await mkdtemp(join(getHomeDir(), "work-record-fixture-"));
    const checkout = join(folder, "checkout");
    await mkdir(checkout);
    const saved = await projects.open(checkout);
    const project = { ...saved, path: join(folder, "mounted-store") };
    const { workRecords } = openPlanStore(project);
    return { folder, project, workRecords, collection: `${project.id}:work-records` };
}

async function mnemoteca(...args: string[]) {
    const result = await captureForegroundProcess("mnemoteca", { args, cwd: getCwd() });
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout);
}

function withLoggedMnemoteca<T>(folder: string, exercise: (log: string) => Promise<T>, malformed = false) {
    return withProcessGlobalTestLock(async () => {
        const path = process.env.PATH;
        const real = Bun.which("mnemoteca");
        if (!real) throw new Error("Mnemoteca must be installed for Work Record index tests.");
        const bin = join(folder, "bin");
        const log = join(folder, "commands");
        await mkdir(bin);
        const executable = join(bin, "mnemoteca");
        const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
        await writeFile(
            executable,
            `#!/bin/sh\nprintf '%s\\n' "$1" >> ${quote(log)}\n${malformed ? `if [ "$1" = search ] && [ ! -f ${quote(log + ".seen")} ]; then\n  touch ${quote(log + ".seen")}\n  printf 'malformed'\n  exit 0\nfi\n` : ""}exec ${quote(real)} "$@"\n`,
        );
        await chmod(executable, 0o700);
        process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
        try {
            return await exercise(log);
        } finally {
            if (path === undefined) delete process.env.PATH;
            else process.env.PATH = path;
        }
    });
}

interface ExportedRow {
    original_document_id: number;
    metadata: string;
}

async function documentIds(collection: string, file: string) {
    await mnemoteca("export", "--name", collection, "--no-embeddings", "-o", file);
    const rows: ExportedRow[] = (await readFile(file, "utf8"))
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
    return new Map(
        rows.map((row) => {
            const data: { tags: string[] } = JSON.parse(row.metadata);
            return [
                data.tags.find((tag) => tag.startsWith("work-record:"))!.slice("work-record:".length),
                row.original_document_id,
            ];
        }),
    );
}

test("CORE-WR-5: searches separate words in the saved summary and catches changes from disk", async () => {
    const { project, workRecords } = await fixture();
    const first =
        "---\r\nsource: example\r\n---\r\n#  Storage   fix\r\n\r\n## sUmMaRy\r\nA kestrel follows a mountain route.\r\n\r\nMore detail.\r\n## Notes\r\nSeparate notes.";
    const saved = await workRecords.write({ name: "storage-fix", body: first });
    const query = "kestrel route";
    expect((await workRecords.search(query)).map(({ id }) => id)).toEqual([saved.id]);
    expect(workRecordTitle(first, saved.name)).toBe("Storage fix");
    expect(workRecordSummary(first)).toBe("A kestrel follows a mountain route.\r\n\r\nMore detail.");
    expect(workRecordSummary("# A\n\n## Result\nLegacy text\n## Notes\nOther")).toBe("Legacy text");
    expect(workRecordSummary("# A\n\nBare text")).toBe("Bare text");
    const edited = "# Storage fix\n\n## Summary\nOcelots cross the plateau.";
    await writeFile(join(project.path, "work-records", saved.name, "body.md"), edited);
    const hits = await workRecords.search("ocelots plateau");
    expect(hits.map(({ id, body }) => ({ id, summary: workRecordSummary(body) }))).toEqual([
        { id: saved.id, summary: "Ocelots cross the plateau." },
    ]);
    expect(await workRecords.search(query)).toEqual([]);
    await expect(workRecords.search("   ")).rejects.toThrow("Enter a Work Record search query");
});

test("CORE-WR-5: synchronizes changes in place and preserves current result slots", async () => {
    const { project, workRecords, folder, collection } = await fixture();
    const strong = "Orchard orchard orchard orchard";
    const archived = await workRecords.write({ name: "archive", body: strong });
    await workRecords.archive(archived.id);
    const old = await workRecords.write({ name: "previous", body: strong });
    const successor = await workRecords.write({
        name: "successor",
        body: "Unrelated",
        proposals: [{ recordId: old.id, reason: "Replaced" }],
    });
    await workRecords.decide(successor.id, old.id, "confirm");
    const laterOld = await workRecords.write({ name: "second-predecessor", body: "Spare" });
    const laterSuccessor = await workRecords.write({
        name: "second-successor",
        body: "Replacement",
        proposals: [{ recordId: laterOld.id, reason: "Replaced" }],
    });
    const otherArchived = await workRecords.write({ name: "retained", body: "Young orchard", planIds: [] });
    for (let i = 0; i < 11; i++)
        await workRecords.write({
            name: `sample-${i}`,
            body: "The orchard grows a different variety of fruit every year.",
        });
    await withLoggedMnemoteca(folder, async (log) => {
        const current = await workRecords.search("orchard");
        expect(current).toHaveLength(10);
        expect(current.every((record) => !record.archived && !record.supersededBy)).toBe(true);
        const history = await workRecords.search("orchard", true);
        expect(history.find(({ id }) => id === archived.id)?.archived).toBe(true);
        expect(history.find(({ id }) => id === old.id)?.supersededBy).toBe(successor.id);
        expect((await readFile(log, "utf8")).match(/^import$/gm)).toHaveLength(1);
        const before = await documentIds(collection, join(folder, "before.jsonl"));
        const added = await workRecords.write({ name: "added", body: "Kumquat" });
        expect((await workRecords.search("kumquat")).map(({ id }) => id)).toEqual([added.id]);
        await workRecords.write({ id: added.id, body: "Clementine" });
        expect((await workRecords.search("clementine")).map(({ id }) => id)).toEqual([added.id]);
        await workRecords.archive(otherArchived.id);
        expect(await workRecords.search("young")).toEqual([]);
        await workRecords.restore(otherArchived.id);
        expect((await workRecords.search("young")).map(({ id }) => id)).toEqual([otherArchived.id]);
        await workRecords.decide(laterSuccessor.id, laterOld.id, "confirm");
        expect(await workRecords.search("spare")).toEqual([]);
        expect((await workRecords.search("spare", true))[0]?.supersededBy).toBe(laterSuccessor.id);
        const pruned = await workRecords.prune(0, { expected: await workRecords.previewPrune(0, 0), keepLast: 0 });
        expect(pruned).toEqual([archived.id]);
        expect((await workRecords.search("orchard", true)).some(({ id }) => id === archived.id)).toBe(false);
        const after = await documentIds(collection, join(folder, "after.jsonl"));
        expect(after.has(archived.id)).toBe(false);
        for (const [id, documentId] of before) if (id !== archived.id) expect(after.get(id)).toBe(documentId);
        const commands = (await readFile(log, "utf8")).trim().split("\n");
        expect(commands).not.toContain("forget");
        expect(commands.filter((command) => command === "import")).toHaveLength(2);
        expect(commands.filter((command) => command === "update")).toHaveLength(4);
        expect(commands.filter((command) => command === "delete")).toHaveLength(1);
    });
    // The mounted store holds saved documents, never the search database or its native lock.
    const names = await readdir(project.path, { recursive: true });
    expect(
        names.some(
            (name) =>
                name.endsWith(".db") ||
                (name.endsWith(".lock") && !name.startsWith(join(".plan-store", "locks") + "/")),
        ),
    ).toBe(false);
    expect(
        (await readdir(join(getHomeDir(), ".cache", "runwield", "work-record-index"))).some((name) =>
            name.endsWith(".lock"),
        ),
    ).toBe(true);
});

test("CORE-WR-5: concurrent initial searches index each record once", async () => {
    const { workRecords, collection, folder } = await fixture();
    const one = await workRecords.write({ name: "first", body: "Juniper berries" });
    const two = await workRecords.write({ name: "second", body: "Cedar shingles" });
    const [left, right] = await Promise.all([workRecords.search("juniper"), workRecords.search("cedar")]);
    expect(left.map(({ id }) => id)).toEqual([one.id]);
    expect(right.map(({ id }) => id)).toEqual([two.id]);
    const exported = join(folder, "export.jsonl");
    await mnemoteca("export", "--name", collection, "--no-embeddings", "-o", exported);
    expect((await readFile(exported, "utf8")).trimEnd().split("\n")).toHaveLength(3);
});

test("CORE-WR-5: repairs duplicate hits and malformed results without changing memories", async () => {
    const { workRecords, collection, project, folder } = await fixture();
    await mnemoteca("init", "--name", project.id);
    await mnemoteca("add", "--name", project.id, "--tag", "core", "Personal project instruction");
    const memory = await mnemoteca("list", "--name", project.id, "--tag", "core", "--format", "plain");
    const record = await workRecords.write({ name: "garden", body: "Tarragon thrives here." });
    expect((await workRecords.search("tarragon")).map(({ id }) => id)).toEqual([record.id]);
    await mnemoteca(
        "add",
        "--name",
        collection,
        "--tag",
        `work-record:${record.id},visibility:current`,
        "Tarragon duplicate",
    );
    expect((await workRecords.search("tarragon")).map(({ id }) => id)).toEqual([record.id]);
    const indexed = await mnemoteca(
        "list",
        "--name",
        collection,
        "--tag",
        `work-record:${record.id}`,
        "--format",
        "plain",
    );
    expect(indexed.match(/^\[\d+\] /gm)).toHaveLength(1);
    expect(await mnemoteca("list", "--name", project.id, "--tag", "core", "--format", "plain")).toBe(memory);
    await withLoggedMnemoteca(
        folder,
        async (log) => {
            expect((await workRecords.search("tarragon")).map(({ id }) => id)).toEqual([record.id]);
            expect((await readFile(log, "utf8")).trim().split("\n")).toEqual([
                "tags",
                "search",
                "forget",
                "import",
                "search",
            ]);
        },
        true,
    );
    expect(await mnemoteca("list", "--name", project.id, "--tag", "core", "--format", "plain")).toBe(memory);
    const unrelated: { results: string[] } = JSON.parse(
        await mnemoteca("search", "--name", project.id, "--format", "json", "--", "tarragon"),
    );
    expect(unrelated.results).toEqual([]);
});

test("CORE-WR-5: saving still works when the search executable is missing", async () => {
    const { folder, workRecords } = await fixture();
    await withProcessGlobalTestLock(async () => {
        const path = process.env.PATH;
        process.env.PATH = folder;
        try {
            expect(await workRecords.search("saffron")).toEqual([]);
            const record = await workRecords.write({ name: "spice", body: "Saffron" });
            expect((await workRecords.get(record.id)).body).toBe("Saffron");
            await expect(workRecords.search("saffron")).rejects.toThrow("requires mnemoteca");
        } finally {
            if (path === undefined) delete process.env.PATH;
            else process.env.PATH = path;
        }
    });
});
