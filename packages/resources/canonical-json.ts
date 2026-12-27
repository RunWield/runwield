type JsonValue = string | number | boolean | null | JsonValue[] | JsonFields;
interface JsonFields {
    [key: string]: JsonValue;
}

function sortJsonKeys(value: JsonValue): JsonValue {
    if (Array.isArray(value)) return value.map(sortJsonKeys);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, sortJsonKeys(value[key]!)]),
        );
    }
    return value;
}

/** Canonicalize JSON object keys while preserving the order of array elements. */
export function canonicalJson(value: string): string {
    return JSON.stringify(sortJsonKeys(JSON.parse(value)));
}
