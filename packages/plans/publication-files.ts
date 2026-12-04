import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertPublicationMetadataFields, PlanPackageError } from "@runwield/plan-storage-format";
import { decodePackageMarkdown } from "./format.ts";
import type { DeliveryCopy } from "./publication-copies.ts";

function invalidCopy(kind: PlanPackageError["kind"], message: string): never {
    throw new PlanPackageError(kind, message);
}

export function assertDeliveryCopies(copies: DeliveryCopy[]): void {
    if (!Array.isArray(copies)) invalidCopy("malformed_metadata", "Invalid delivery copies.");
    const paths = new Set<string>();
    for (const copy of copies) {
        assertPublicationMetadataFields(JSON.parse(JSON.stringify(copy)), ["kind", "path", "text"]);
        if (
            typeof copy.text !== "string" ||
            typeof copy.path !== "string" ||
            !["plan", "work-record"].includes(copy.kind) ||
            !copy.path.startsWith(copy.kind === "plan" ? "docs/plans/" : "docs/work-records/") ||
            !copy.path.endsWith(".md") ||
            copy.path.includes("\\") ||
            copy.path
                .split("/")
                .some(
                    (part) =>
                        !part ||
                        part === "." ||
                        part === ".." ||
                        [...part].some((character) => character.charCodeAt(0) < 32),
                ) ||
            paths.has(copy.path)
        )
            invalidCopy("unsafe_path", "Unsafe or duplicate delivery copy destination.");
        if (decodePackageMarkdown(new TextEncoder().encode(copy.text)) !== copy.text)
            invalidCopy("malformed_metadata", "Delivery copy is not valid UTF-8 Markdown.");
        paths.add(copy.path);
    }
}

/** The caller verifies any previous delivered copy before allowing replacement. */
export async function materializeDeliveryCopy(cwd: string, copy: DeliveryCopy, base: string | null): Promise<void> {
    assertDeliveryCopies([copy]);
    const path = join(cwd, copy.path);
    // Never follow an execution-checkout symlink while materializing a copy.
    let cursor = cwd;
    for (const segment of copy.path.split("/")) {
        cursor = join(cursor, segment);
        const stat = await fs.lstat(cursor).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
        });
        if (stat?.isSymbolicLink()) throw new Error("Delivery copy destination contains a symbolic link.");
    }
    const current = await fs.readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
    });
    if (current !== null && current !== copy.text && current !== base)
        throw new Error(`Delivery copy collides with editor content: ${copy.path}`);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, copy.text);
}
