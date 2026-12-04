/** Repository test fixture for the external Langfuse service and the shipped exporter files. */
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    copyFile as fsCopyFile,
    readdir as fsReaddir,
} from "node:fs/promises";
import { join } from "node:path";
import { deepStrictEqual as assertEquals } from "node:assert/strict";

interface Value {
    stringValue?: string;
    boolValue?: boolean;
    doubleValue?: number;
}
interface CapturedAttribute {
    key: string;
    value: Value;
}
export interface CapturedSpan {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    kind: number;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes: CapturedAttribute[];
}
interface Payload {
    resourceSpans: ResourceSpan[];
}
interface ResourceSpan {
    scopeSpans: ScopeSpan[];
}
interface ScopeSpan {
    spans: CapturedSpan[];
}
type Scalar = string | number | boolean;
export interface Wire {
    url: URL;
    method: string;
    headers: Headers;
    body: string;
}
interface DestinationContext {
    endpoint: string;
    externalProject: string;
    credentials: Record<string, string>;
    deadline: number;
}
interface ServerFixture {
    context: DestinationContext;
    requests: Wire[];
}
export async function withServer(
    run: (fixture: ServerFixture) => Promise<void>,
    handler: (wire: Wire) => Response | Promise<Response> = () => Response.json({}),
): Promise<void> {
    const requests: Wire[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        error: () => new Response(null, { status: 500 }),
        async fetch(request) {
            const wire = {
                url: new URL(request.url),
                method: request.method,
                headers: request.headers,
                body: await request.text(),
            };
            requests.push(wire);
            return await handler(wire);
        },
    });
    try {
        await run({
            context: {
                endpoint: `http://127.0.0.1:${server.port}`,
                externalProject: "fixture-project",
                credentials: { publicKey: "pk-fixture", secretKey: "sk-fixture" },
                deadline: Date.now() + 5000,
            },
            requests,
        });
    } finally {
        await server.stop();
    }
}
export function span(wire: Wire): CapturedSpan {
    const payload: Payload = JSON.parse(wire.body);
    assertEquals(payload.resourceSpans.length, 1);
    assertEquals(payload.resourceSpans[0].scopeSpans.length, 1);
    assertEquals(payload.resourceSpans[0].scopeSpans[0].spans.length, 1);
    return payload.resourceSpans[0].scopeSpans[0].spans[0];
}
export function attributes(s: CapturedSpan): Record<string, Scalar> {
    return Object.fromEntries(
        s.attributes.map(({ key, value }) => [key, value.stringValue ?? value.boolValue ?? value.doubleValue!]),
    );
}
export function metadata(s: CapturedSpan): Record<string, Scalar> {
    const prefix = "langfuse.observation.metadata.";
    return Object.fromEntries(
        Object.entries(attributes(s))
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => [key.slice(prefix.length), value]),
    );
}
export function native(s: CapturedSpan, key: string): Record<string, number> | undefined {
    const value = attributes(s)[`langfuse.observation.${key}`];
    return typeof value === "string" ? JSON.parse(value) : undefined;
}
/** Fixture wire shape for the Langfuse observations v2 field groups we request. */
export interface LangfuseReadback {
    id: string;
    traceId: string;
    projectId: string;
    parentObservationId: string | null;
    type: "GENERATION" | "SPAN";
    name: string;
    startTime: string;
    endTime: string;
    metadata: Record<string, Scalar>;
    usageDetails: Record<string, number>;
    costDetails: Record<string, number>;
    totalUsage: number | null;
    totalCost: number | null;
    model: Scalar | null;
    modelId: string | null;
    inputPrice: null;
    outputPrice: null;
    totalPrice: null;
}

export function readback(s: CapturedSpan): LangfuseReadback {
    const usage = native(s, "usage_details"),
        cost = native(s, "cost_details");
    return {
        id: s.spanId,
        traceId: s.traceId,
        projectId: "fixture-project",
        parentObservationId: s.parentSpanId ?? null,
        type: attributes(s)["langfuse.observation.type"] === "generation" ? "GENERATION" : "SPAN",
        name: s.name,
        startTime: new Date(Number(BigInt(s.startTimeUnixNano) / 1000000n)).toISOString(),
        endTime: new Date(Number(BigInt(s.endTimeUnixNano) / 1000000n)).toISOString(),
        metadata: metadata(s),
        usageDetails: usage ?? {},
        costDetails: cost ?? {},
        totalUsage: usage ? Object.values(usage).reduce((a, b) => a + b, 0) : null,
        totalCost: cost?.total ?? null,
        model: attributes(s)["langfuse.observation.model.name"] ?? null,
        modelId: null,
        inputPrice: null,
        outputPrice: null,
        totalPrice: null,
    };
}
interface Manifest {
    files: string[];
}
export async function copyProduction(path: string): Promise<void> {
    await fsMkdir(path);
    const packageRoot = new URL("../packages/langfuse-exporter/", import.meta.url);
    const manifest: Manifest = JSON.parse(await fsReadFile(new URL("package.json", packageRoot), "utf8"));
    assertEquals(manifest.files, ["exporter.ts", "README.md", "LICENSE"]);
    for (const file of ["package.json", ...manifest.files]) {
        await fsCopyFile(new URL(file, packageRoot), join(path, file));
    }
    assertEquals((await fsReaddir(path)).sort(), ["LICENSE", "README.md", "exporter.ts", "package.json"]);
}
