import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";

export interface IndexedFixtureDocument {
    id: number;
    tags: string[];
    content: string;
}

export interface WorkRecordMnemotecaFixture extends WorkRecordMnemotecaPort {
    snapshot(): IndexedFixtureDocument[];
    commands(): string[][];
}

export function createWorkRecordMnemotecaFixture(): WorkRecordMnemotecaFixture {
    let documents: IndexedFixtureDocument[] = [];
    const commands: string[][] = [];
    let nextId = 1;
    const encode = (text: string) => new TextEncoder().encode(text);
    const result = (stdout = "", code = 0) => ({
        success: code === 0,
        code,
        stdout: encode(stdout),
        stderr: new Uint8Array(),
    });
    const optionValues = (args: string[], name: string): string[] => {
        const values: string[] = [];
        for (let index = 0; index < args.length - 1; index += 1) {
            if (args[index] === name) values.push(args[index + 1]);
        }
        return values;
    };
    return {
        snapshot() {
            return structuredClone(documents);
        },
        commands() {
            return structuredClone(commands);
        },
        async run(args) {
            commands.push([...args]);
            const command = args[0] || "";
            if (command === "--help") {
                return result("Usage: mnemoteca <command>");
            }
            if (command === "--version") {
                return result("mnemoteca fixture");
            }
            if (command === "setup") {
                return result();
            }
            if (command === "update" && args[1] === "--help") {
                return result("Usage: mnemoteca update <id> --replace-tags");
            }
            if (command === "forget") {
                documents = [];
                return result();
            }
            if (command === "init") return result();
            if (command === "add") {
                documents.push({ id: nextId++, tags: optionValues(args, "--tag"), content: args.at(-1) || "" });
                return result();
            }
            if (command === "update") {
                const id = Number(args[1]);
                const document = documents.find((candidate) => candidate.id === id);
                if (!document) return result("", 1);
                document.tags = optionValues(args, "--tag");
                document.content = args.at(-1) || "";
                return result();
            }
            if (command === "delete") {
                documents = documents.filter((document) => document.id !== Number(args[1]));
                return result();
            }
            if (command === "tags") {
                const tags = [...new Set(documents.flatMap((document) => document.tags))];
                return result(tags.map((tag) => `- ${tag}`).join("\n"));
            }
            if (command === "list") {
                const locator = optionValues(args, "--tag")[0];
                const matches = locator ? documents.filter((document) => document.tags.includes(locator)) : documents;
                return result(matches.map((document) => `[${document.id}] fixture`).join("\n"));
            }
            if (command === "search") {
                const query = (args.at(-1) || "").toLowerCase();
                const matches = documents.filter((document) => document.content.toLowerCase().includes(query));
                return result(
                    JSON.stringify({
                        results: matches.map((document) => ({ metadata: { tags: document.tags } })),
                    }),
                );
            }
            if (command === "export") {
                const outputPath = optionValues(args, "--output")[0];
                if (!outputPath) return result("Missing --output path", 1);
                const collection = args.includes("--global") ? "global" : optionValues(args, "--name")[0] || "default";
                const header = JSON.stringify({
                    version: 1,
                    collection,
                    embedding_dim: 0,
                    doc_count: documents.length,
                });
                const lines = [
                    header,
                    ...documents.map((document) =>
                        JSON.stringify({
                            original_document_id: document.id,
                            content: document.content,
                            metadata: JSON.stringify({ tags: document.tags }),
                        }),
                    ),
                ];
                await mkdir(dirname(outputPath), { recursive: true });
                await writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
                return result(`Exported ${documents.length} documents`);
            }
            return result(`Unsupported fixture command: ${command}`, 1);
        },
    };
}
