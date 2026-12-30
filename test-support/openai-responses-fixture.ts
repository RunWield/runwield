import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Buffer } from "node:buffer";
import { zstdDecompressSync } from "node:zlib";

export interface RequestBody {
    model: string;
    service_tier?: string;
    temperature?: number;
    metadata?: Record<string, string>;
}

export async function readOpenAIRequest(request: Request): Promise<RequestBody> {
    if (request.headers.get("content-encoding") === "zstd") {
        return JSON.parse(zstdDecompressSync(Buffer.from(await request.arrayBuffer())).toString());
    }
    return request.json();
}

const fixtureModelCost = { input: 5, output: 20, cacheRead: 1, cacheWrite: 0 };

/** A Responses API reply with a Standard cost of 0.0061. */
export function openAIResponse(
    tier: string,
    tail?: { type: "error"; code: string; message: string } | { type: "response.incomplete"; reason: string },
): Response {
    const item = {
        type: "message",
        id: "msg_fixture",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "hello", annotations: [] }],
    };
    const events = [
        { type: "response.created", response: { id: "resp_fixture" } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" },
        tail?.type === "error"
            ? tail
            : {
                  type: tail?.type ?? "response.completed",
                  response: {
                      id: "resp_fixture",
                      status: tail ? "incomplete" : "completed",
                      ...(tail ? { incomplete_details: { reason: tail.reason } } : {}),
                      service_tier: tier,
                      output: [item],
                      usage: {
                          input_tokens: 1100,
                          input_tokens_details: { cached_tokens: 100 },
                          output_tokens: 50,
                          total_tokens: 1150,
                      },
                  },
              },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    });
}

export function configureOpenAIFixture(
    runtime: ModelRuntime,
    provider: "openai" | "openai-codex" | "opencode",
    id: string,
    origin: string,
    account = "fixture-account",
) {
    const apiKey =
        provider === "openai-codex"
            ? `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.fixture`
            : "api-fixture-key";
    runtime.registerProvider(provider, {
        api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
        baseUrl: provider === "openai-codex" ? `${origin}/backend-api` : `${origin}/v1`,
        apiKey,
        models: [
            {
                id,
                name: id === "gpt-6-luna" ? "GPT-6 Luna" : id,
                reasoning: false,
                input: ["text"],
                cost: fixtureModelCost,
                contextWindow: 10000,
                maxTokens: 100,
            },
        ],
    });
    const model = runtime.getModel(provider, id);
    if (!model) throw new Error(`Fixture model unavailable: ${provider}/${id}`);
    return model;
}
