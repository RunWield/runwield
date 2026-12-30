export function wrappedRequirementMatches(body: string, quote: string) {
    // Accept wrapped prose, but preserve the saved span and do not match across blank lines.
    const space = /(?:[\t ]*\r?\n[\t ]*|[\t ]+)/;
    const words = quote.split(space);
    if (words.includes("")) return;
    const pattern = words.map(RegExp.escape).join(space.source);
    return body.matchAll(new RegExp(`(?=(${pattern}))`, "g"));
}

export function findRequirement(body: string, quote: string) {
    if (!quote) return;
    const position = body.indexOf(quote);
    if (position !== -1) {
        if (body.indexOf(quote, position + 1) === -1) return { position, text: quote };
        return;
    }

    const matches = wrappedRequirementMatches(body, quote);
    if (!matches) return;
    const first = matches.next();
    if (!first.done && matches.next().done) return { position: first.value.index, text: first.value[1] };
}
