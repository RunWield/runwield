export interface MarkdownAnchorTarget {
    barePath: string;
    anchor: string;
}

interface MarkdownHeading {
    text: string;
    level: number;
    lineIndex: number;
}

export interface MarkdownSection {
    headingText: string;
    headingLevel: number;
    anchor: string;
    startLine: number;
    endLine: number;
    totalFileLines: number;
    lines: string[];
}

export function parseMarkdownAnchorTarget(rawPath: string): MarkdownAnchorTarget | null {
    const hash = rawPath.lastIndexOf("#");
    if (hash === -1 || hash === rawPath.length - 1) return null;

    const barePath = rawPath.slice(0, hash);
    if (!/\.(?:md|markdown|mdx)$/i.test(barePath)) return null;
    return { barePath, anchor: rawPath.slice(hash + 1) };
}

export function slugifyMarkdownHeading(headingText: string): string {
    return headingText
        .trim()
        .replace(/!?\[([^\]]*)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, "$1")
        .replace(/<\/?[a-z][a-z\d-]*(?:\s[^<>]*?)?\s*\/?>/gi, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s/g, "-");
}

function scanHeadings(lines: string[]): MarkdownHeading[] {
    const headings: MarkdownHeading[] = [];
    let fence: string | undefined;
    for (const [lineIndex, line] of lines.entries()) {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (fenceMatch?.[1].startsWith(fence) && /^[\t ]*$/.test(fenceMatch[2])) fence = undefined;
            continue;
        }
        if (fenceMatch && (fenceMatch[1].startsWith("~") || !fenceMatch[2].includes("`"))) {
            fence = fenceMatch[1];
            continue;
        }

        const heading = /^ {0,3}(#{1,6})(?:[\t ]+(.*)|$)/.exec(line);
        if (!heading) continue;
        const text = (heading[2] ?? "").replace(/(?:^|[\t ])#+[\t ]*$/, "").trim();
        headings.push({ text, level: heading[1].length, lineIndex });
    }
    return headings;
}

function decodeAnchor(anchor: string): string {
    try {
        return decodeURIComponent(anchor);
    } catch {
        // A literal percent sign is valid in a raw heading.
        return anchor;
    }
}

export function extractMarkdownSection(markdown: string, anchor: string): MarkdownSection | null {
    const lines = markdown.split(/\r?\n/);
    const headings = scanHeadings(lines);
    const slugIndexes = new Map<string, number>();
    const nextSuffixes = new Map<string, number>();
    for (const [index, heading] of headings.entries()) {
        const base = slugifyMarkdownHeading(heading.text);
        let slug = base;
        if (slugIndexes.has(slug)) {
            let suffix = nextSuffixes.get(base) ?? 1;
            do {
                slug = `${base}-${suffix++}`;
            } while (slugIndexes.has(slug));
            nextSuffixes.set(base, suffix);
        }
        slugIndexes.set(slug, index);
    }

    const decoded = decodeAnchor(anchor);
    const lower = decoded.toLowerCase();
    let index = slugIndexes.get(lower);
    if (index === undefined) {
        const rawIndex = headings.findIndex((heading) => heading.text.toLowerCase() === lower);
        index = rawIndex === -1 ? slugIndexes.get(slugifyMarkdownHeading(decoded)) : rawIndex;
    }
    if (index === undefined) return null;

    const heading = headings[index];
    const boundary = headings.find((next, nextIndex) => nextIndex > index && next.level <= heading.level);
    const endLine = boundary?.lineIndex ?? lines.length;
    return {
        headingText: heading.text,
        headingLevel: heading.level,
        anchor,
        startLine: heading.lineIndex + 1,
        endLine,
        totalFileLines: lines.length,
        lines: lines.slice(heading.lineIndex, endLine),
    };
}
