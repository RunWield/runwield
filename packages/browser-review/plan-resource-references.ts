export function displayedPlanImagePaths(markdown: string): string[] {
    return [...new Set([
        ...Array.from(markdown.matchAll(/!\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/g), (match) => match[1]),
        ...Array.from(markdown.matchAll(/<img\s+[^>]*?\bsrc=["']([^"']+)["']/gi), (match) => match[1]),
    ])];
}
