interface ReviewPatchEntry {
    path: string;
    sourcePath: string;
    move?: "rename" | "copy";
    start: number;
    end: number;
}

/** Locate Git's patch entries without changing the patch text or re-running rename detection. */
export function reviewPatchEntries(text: string): ReviewPatchEntry[] {
    const headers = [...text.matchAll(/^diff --git ("a\/(?:\\.|[^"\n])*"|a\/.*?) ("b\/(?:\\.|[^"\n])*"|b\/.*)$/gm)];
    return headers.map((header, i) => {
        const start = header.index;
        const end = headers[i + 1]?.index ?? text.length;
        // Only the extended headers can name the two sides of a rename or copy.
        const metadata =
            /^(?:\n(?:old mode|new mode|similarity index|dissimilarity index|index) [^\n]*)*\n(rename|copy) from ([^\n]+)\n\1 to ([^\n]+)/.exec(
                text.slice(start + header[0].length, end),
            );
        if (metadata) {
            const move = metadata[1] === "rename" ? "rename" : "copy";
            return { start, end, move, sourcePath: decodeDiffPath(metadata[2]), path: decodeDiffPath(metadata[3]) };
        }
        // A same-path header can include a literal " b/" in its unquoted filename.
        const samePath = /^diff --git a\/(.+) b\/\1$/.exec(header[0]);
        if (samePath) return { start, end, sourcePath: samePath[1], path: samePath[1] };
        return {
            start,
            end,
            sourcePath: decodeDiffPath(header[1]).slice(2),
            path: decodeDiffPath(header[2]).slice(2),
        };
    });
}

function decodeDiffPath(path: string): string {
    if (!path.startsWith('"')) return path;
    const escapes = new Map([
        ["a", "\x07"],
        ["b", "\b"],
        ["t", "\t"],
        ["n", "\n"],
        ["v", "\v"],
        ["f", "\f"],
        ["r", "\r"],
    ]);
    const bytes = (path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) || []).flatMap((part) => {
        if (/^\\[0-7]{3}$/.test(part)) return [parseInt(part.slice(1), 8)];
        const text = part.startsWith("\\") ? escapes.get(part.slice(1)) || part.slice(1) : part;
        return Array.from(new TextEncoder().encode(text));
    });
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes));
}
