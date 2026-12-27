export const timestamp = "2026-01-01T00:00:00.000Z";

export function customEntry(id = "effect-1", parentId: string | null = null): string {
    // Whitespace is deliberate: acknowledgements must not normalize saved bytes.
    return `${JSON.stringify(
        { type: "custom", id, parentId, timestamp, customType: "runwield.test", data: { effect: "finished" } },
        null,
        0,
    )} \n`;
}

export function deferred() {
    let resolve = () => {};
    const promise = new Promise<void>((accept) => {
        resolve = accept;
    });
    return { promise, resolve };
}

export async function within<T>(promise: Promise<T>, timeoutMs = 30_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Test boundary did not complete")), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
