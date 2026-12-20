import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@runwield/resources/canonical-json";
import { getCwd } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { requireRuntimeBinary } from "@runwield/resources/runtime-binaries";

interface MemoryHeader {
    version: number;
    collection: string;
    doc_count: number;
}

interface Memory {
    original_document_id: number;
    content: string;
    metadata?: string;
    vector?: number[];
}

async function mnemoteca(args: string[]) {
    const result = await captureForegroundProcess("mnemoteca", { args, cwd: getCwd() });
    if (!result.success) return new TextDecoder().decode(result.stderr).trim() || "Mnemoteca failed.";
}

async function snapshot(name: string, file: string, includeVectors = false) {
    const args = ["export", "--name", name, "--output", file];
    if (!includeVectors) args.push("--no-embeddings");
    const error = await mnemoteca(args);
    if (error?.includes(`collection ${JSON.stringify(name)} does not exist`)) return;
    if (error) throw new Error(error);
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const header: MemoryHeader = JSON.parse(lines.shift()!);
    if (header.version !== 1 || header.collection !== name || header.doc_count !== lines.length)
        throw new Error(`Incomplete or unsupported Mnemoteca export for ${name}.`);
    const entries = new Map<string, Memory>();
    for (const line of lines) {
        const item: Memory = JSON.parse(line);
        if (typeof item.content !== "string" || !Number.isSafeInteger(item.original_document_id))
            throw new Error(`Invalid Mnemoteca entry in ${name}.`);
        const metadata: { tags?: string[] } = JSON.parse(item.metadata || "{}");
        if (Array.isArray(metadata?.tags)) metadata.tags.sort();
        entries.set(canonicalJson(JSON.stringify([item.content, metadata])), item);
    }
    return { header, entries };
}

// Keep the source intact. Mnemoteca appends, so a retry must omit every entry already copied.
export async function prepareMemories(source: string, destination: string | undefined, explicit: boolean) {
    if (source === destination) return;
    if (!source || source === "global" || source.endsWith(":work-records"))
        throw new Error("Choose a project memory collection with --memory-source or use --skip-memories.");
    await requireRuntimeBinary("mnemoteca");
    const dir = await mkdtemp(join(tmpdir(), "wld-import-"));
    try {
        const from = await snapshot(source, join(dir, "source.jsonl"), true);
        if (!from) {
            if (explicit) throw new Error(`Memory collection ${source} does not exist. Check mnemoteca collections.`);
            return;
        }
        const target = destination ? await snapshot(destination, join(dir, "target.jsonl")) : undefined;
        const missing = [...from.entries].filter(([key]) => !target?.entries.has(key));
        return {
            count: missing.length,
            async copy(projectId: string) {
                if (!missing.length || source === projectId) return;
                await appendMemories(projectId, from.header, missing);
            },
        };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

async function appendMemories(projectId: string, header: MemoryHeader, missing: [string, Memory][]) {
    const output = await mkdtemp(join(tmpdir(), "wld-import-"));
    try {
        const file = join(output, "missing.jsonl");
        const lines = [
            { ...header, collection: projectId, doc_count: missing.length },
            ...missing.map(([, memory]) => memory),
        ];
        await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
        const error = await mnemoteca(["import", file, "--name", projectId]);
        if (error) throw new Error(error);
        const saved = await snapshot(projectId, join(output, "saved.jsonl"));
        if (!saved || missing.some(([key]) => !saved.entries.has(key)))
            throw new Error("Could not verify all imported memories. Run wld import again to retry.");
    } finally {
        await rm(output, { recursive: true, force: true });
    }
}
