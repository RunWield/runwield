import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import process from "node:process";

interface FixtureDoc {
    id: number;
    collection: string;
    content: string;
    tags: string[];
}

interface FixtureStore {
    nextId: number;
    collections: string[];
    documents: FixtureDoc[];
}

interface ParsedCliArgs {
    flags: Map<string, string[]>;
    booleans: Set<string>;
    positionals: string[];
}

const args = process.argv.slice(2);
const dbPath =
    process.env["MNEMOTECA_DB_PATH"] || join(dirname(process.argv[1] || process.execPath), "fallback-mnemoteca.json");
const command = args[0] || "";

function loadStore(): FixtureStore {
    if (!existsSync(dbPath)) {
        return { nextId: 1, collections: [], documents: [] };
    }
    const raw = readFileSync(dbPath, "utf8").trim();
    if (!raw) {
        return { nextId: 1, collections: [], documents: [] };
    }
    return JSON.parse(raw) as FixtureStore;
}

function saveStore(store: FixtureStore): void {
    mkdirSync(dirname(dbPath), { recursive: true });
    const tempPath = `${dbPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tempPath, JSON.stringify(store), "utf8");
    renameSync(tempPath, dbPath);
}

function parseArgs(argv: string[]): ParsedCliArgs {
    const flags = new Map<string, string[]>();
    const booleans = new Set<string>();
    const positionals: string[] = [];
    const valueFlags = new Set([
        "--name",
        "-n",
        "--tag",
        "-t",
        "--format",
        "-f",
        "--limit",
        "--output",
        "-o",
        "--rrf-k",
        "--fusion",
        "--rerank-candidates",
        "--file",
    ]);
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        if (arg.startsWith("--") && arg.includes("=")) {
            const eq = arg.indexOf("=");
            const key = arg.slice(0, eq);
            const val = arg.slice(eq + 1);
            flags.set(key, [...(flags.get(key) || []), val]);
            continue;
        }
        if (valueFlags.has(arg) && index + 1 < argv.length) {
            const key =
                arg === "-n"
                    ? "--name"
                    : arg === "-t"
                      ? "--tag"
                      : arg === "-f"
                        ? "--format"
                        : arg === "-o"
                          ? "--output"
                          : arg;
            flags.set(key, [...(flags.get(key) || []), argv[index + 1]!]);
            index += 1;
            continue;
        }
        if (arg.startsWith("-")) {
            booleans.add(arg);
            continue;
        }
        positionals.push(arg);
    }
    return { flags, booleans, positionals };
}

function collectionName(parsed: ParsedCliArgs): string {
    if (parsed.booleans.has("--global") || parsed.booleans.has("-g")) return "global";
    return parsed.flags.get("--name")?.[0] || "default";
}

function missingCollectionError(name: string): never {
    process.stderr.write(
        `Error: collection ${JSON.stringify(name)} does not exist; run 'mnemoteca init --name ${name}' first\n`,
    );
    process.exit(1);
}

if (command === "--help" || command === "-h") {
    process.stdout.write("Usage: mnemoteca <command>\n");
    process.exit(0);
}
if (command === "--version" || command === "version") {
    process.stdout.write("mnemoteca fixture\n");
    process.exit(0);
}
if (command === "setup") {
    process.exit(0);
}
if (command === "update" && args.includes("--help")) {
    process.stdout.write("Usage: mnemoteca update <id> --replace-tags\n");
    process.exit(0);
}

const parsed = parseArgs(args.slice(1));
const col = collectionName(parsed);

if (command === "init") {
    const store = loadStore();
    if (!store.collections.includes(col)) store.collections.push(col);
    saveStore(store);
    process.stdout.write(`Initialized collection ${JSON.stringify(col)}\n`);
    process.exit(0);
}

if (command === "forget") {
    const store = loadStore();
    store.collections = store.collections.filter((candidate) => candidate !== col);
    store.documents = store.documents.filter((doc) => doc.collection !== col);
    saveStore(store);
    process.exit(0);
}

if (command === "add") {
    const store = loadStore();
    if (col === "global" && !store.collections.includes("global")) store.collections.push("global");
    if (!store.collections.includes(col)) missingCollectionError(col);
    const content = parsed.positionals.at(-1) || "";
    const tags = parsed.flags.get("--tag") || [];
    const doc: FixtureDoc = { id: store.nextId++, collection: col, content, tags };
    store.documents.push(doc);
    saveStore(store);
    process.stdout.write(`Added document ${doc.id}\n`);
    process.exit(0);
}

if (command === "update") {
    const id = Number(parsed.positionals[0]);
    const store = loadStore();
    if (!store.collections.includes(col)) missingCollectionError(col);
    const doc = store.documents.find((candidate) => candidate.id === id && candidate.collection === col);
    if (!doc) {
        process.stderr.write(`Error: document ${id} not found\n`);
        process.exit(1);
    }
    const nextTags = parsed.flags.get("--tag") || [];
    doc.tags = parsed.booleans.has("--replace-tags") ? nextTags : [...new Set([...doc.tags, ...nextTags])];
    if (parsed.positionals.length > 1) {
        doc.content = parsed.positionals.at(-1) || doc.content;
    }
    saveStore(store);
    process.stdout.write(`Updated document ${doc.id}\n`);
    process.exit(0);
}

if (command === "delete") {
    const id = Number(parsed.positionals[0]);
    const store = loadStore();
    const before = store.documents.length;
    store.documents = store.documents.filter((candidate) => candidate.id !== id);
    if (store.documents.length === before) {
        process.stderr.write(`Error: document ${id} not found\n`);
        process.exit(1);
    }
    saveStore(store);
    process.stdout.write(`Deleted document ${id}\n`);
    process.exit(0);
}

if (command === "tags") {
    const store = loadStore();
    if (!store.collections.includes(col)) missingCollectionError(col);
    const tags = [...new Set(store.documents.filter((doc) => doc.collection === col).flatMap((doc) => doc.tags))];
    process.stdout.write(tags.map((tag) => `- ${tag}`).join("\n") + (tags.length ? "\n" : ""));
    process.exit(0);
}

if (command === "list") {
    const store = loadStore();
    if (!store.collections.includes(col)) missingCollectionError(col);
    const requiredTags = parsed.flags.get("--tag") || [];
    const limitRaw = Number(parsed.flags.get("--limit")?.[0] || "0");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.POSITIVE_INFINITY;
    const matches = store.documents
        .filter((doc) => doc.collection === col && requiredTags.every((tag) => doc.tags.includes(tag)))
        .reverse()
        .slice(0, limit);
    if (matches.length === 0) {
        process.stdout.write("No documents\n");
    } else {
        process.stdout.write(matches.map((doc) => `[${doc.id}] fixture`).join("\n") + "\n");
    }
    process.exit(0);
}

if (command === "search") {
    const store = loadStore();
    if (!store.collections.includes(col)) missingCollectionError(col);
    const requiredTags = parsed.flags.get("--tag") || [];
    const limitRaw = Number(parsed.flags.get("--limit")?.[0] || "0");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.POSITIVE_INFINITY;
    const query = (parsed.positionals.at(-1) || "").toLowerCase();
    const terms = query.split(/\s+/).filter(Boolean);
    const matches = store.documents
        .filter((doc) => {
            if (doc.collection !== col) return false;
            if (!requiredTags.every((tag) => doc.tags.includes(tag))) return false;
            if (!query) return true;
            const hay = doc.content.toLowerCase();
            return hay.includes(query) || terms.every((term) => hay.includes(term));
        })
        .reverse()
        .slice(0, limit);
    process.stdout.write(
        JSON.stringify({
            query,
            collection: col,
            count: matches.length,
            results: matches.map((doc) => ({
                document_id: doc.id,
                content: doc.content,
                metadata: { tags: doc.tags },
                rrf_score: 1,
                bm25_score: 1,
            })),
        }) + "\n",
    );
    process.exit(0);
}

if (command === "export") {
    const store = loadStore();
    if (!store.collections.includes(col)) missingCollectionError(col);
    const outputPath = parsed.flags.get("--output")?.[0];
    if (!outputPath) {
        process.stderr.write("Missing --output\n");
        process.exit(1);
    }
    const docs = store.documents.filter((doc) => doc.collection === col);
    mkdirSync(dirname(outputPath), { recursive: true });
    const lines = [
        JSON.stringify({ version: 1, collection: col, embedding_dim: 0, doc_count: docs.length }),
        ...docs.map((doc) =>
            JSON.stringify({
                original_document_id: doc.id,
                content: doc.content,
                metadata: JSON.stringify({ tags: doc.tags }),
            }),
        ),
    ];
    writeFileSync(outputPath, lines.join("\n") + "\n", "utf8");
    process.stdout.write(`Exported ${docs.length} documents\n`);
    process.exit(0);
}

process.stderr.write(`Unsupported mnemoteca fixture command: ${args.join(" ")}\n`);
process.exit(1);
