import {
    calculateCost,
    lazyStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEvent,
    type Context,
    type Model,
    type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parse } from "@runwield/parsing/jsonc";
import { Buffer } from "node:buffer";

export const openAISpeeds = ["standard", "fast", "ultrafast"] as const;
export type OpenAISpeed = (typeof openAISpeeds)[number];

export const openAISpeedLabels = { standard: "Standard", fast: "Fast", ultrafast: "Ultrafast" };

export function parseOpenAISpeed<Value>(value: Value): OpenAISpeed | undefined {
    return openAISpeeds.find((speed) => speed === value);
}

interface OpenAISpeedFallback {
    chosen: OpenAISpeed;
    used: OpenAISpeed;
}

interface SpeedAdjustedReply extends AssistantMessage {
    openAISpeedFallback?: OpenAISpeedFallback;
}

function slower(used: OpenAISpeed, chosen: OpenAISpeed): boolean {
    return openAISpeeds.indexOf(used) < openAISpeeds.indexOf(chosen);
}

/** Validate and copy only the diagnostic fields permitted over SSH. */
export function readOpenAISpeedFallback(message: AssistantMessage): OpenAISpeedFallback | undefined {
    if (!("openAISpeedFallback" in message)) return;
    const value = message.openAISpeedFallback;
    if (!value || typeof value !== "object" || !("chosen" in value) || !("used" in value)) return;
    const chosen = parseOpenAISpeed(value.chosen);
    const used = parseOpenAISpeed(value.used);
    if (chosen && used && slower(used, chosen)) return { chosen, used };
}

const requestTiers = { standard: undefined, fast: "priority", ultrafast: "ultrafast" } as const;
type FasterSpeed = Exclude<OpenAISpeed, "standard">;

// Model support and the Codex catalog request format: pi-openai-codex-fast 0.0.36.
const ultrafastModels = new Set(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol"]);
const fastModels = new Set([
    ...ultrafastModels,
    "gpt-6.3-astra",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-5.6-luna",
    "gpt-5.6-terra",
    "gpt-5.6-sol",
]);

const hourMs = 60 * 60_000;
const catalogTimeoutMs = 5_000;
const failedLoadRetryMs = 30_000;
const gpt62UltrafastListPriceFrom = Date.parse("2027-03-01T00:00:00-08:00");
const rejectedSpeeds = new Map<string, Set<OpenAISpeed>>();
type Catalog = Map<string, Set<FasterSpeed>>;
interface CatalogLoad {
    result: Promise<Catalog | undefined>;
    expires: number;
}
const catalogLoads = new Map<string, CatalogLoad>();

function codexAccountId(token: string): string | undefined {
    const claims = token.split(".")[1];
    if (!claims) return;
    try {
        const payload = parse(Buffer.from(claims, "base64url").toString());
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const auth = payload["https://api.openai.com/auth"];
        if (!auth || typeof auth !== "object" || Array.isArray(auth)) return;
        return typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Pi will report a malformed credential when it submits the request.
        return undefined;
    }
}

async function fetchCodexCatalog(url: URL, token: string, accountId: string): Promise<Catalog> {
    const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId, originator: "pi" },
        redirect: "error",
        signal: AbortSignal.timeout(catalogTimeoutMs),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Codex model list returned HTTP ${response.status}`);
    }
    const payload = parse(await response.text());
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.models)) {
        throw new Error("Invalid Codex model list");
    }
    const catalog: Catalog = new Map();
    for (const model of payload.models) {
        if (!model || typeof model !== "object" || Array.isArray(model) || typeof model.slug !== "string") continue;
        const speeds = new Set<FasterSpeed>();
        if (Array.isArray(model.service_tiers)) {
            for (const tier of model.service_tiers) {
                if (!tier || typeof tier !== "object" || Array.isArray(tier)) continue;
                if (tier.id === requestTiers.fast) speeds.add("fast");
                if (tier.id === requestTiers.ultrafast) speeds.add("ultrafast");
            }
        }
        catalog.set(model.slug, speeds);
    }
    return catalog;
}

async function codexModelSpeeds(
    runtime: ModelRuntime,
    model: Model<Api>,
    options: ModelsSimpleStreamOptions,
): Promise<Set<FasterSpeed> | undefined> {
    const resolved = await runtime.getAuth(model, { apiKey: options.apiKey, env: options.env, signal: options.signal });
    const token = resolved?.auth.apiKey;
    const accountId = token && codexAccountId(token);
    if (!token || !accountId) return;
    const base = (resolved.auth.baseUrl || model.baseUrl || "https://chatgpt.com/backend-api")
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/codex(?:\/responses)?$/, "");
    const url = new URL(`${base}/codex/models`);
    url.searchParams.set("client_version", "0.177.3");
    const key = JSON.stringify([url.href, accountId]);
    const cached = catalogLoads.get(key);
    if (cached && cached.expires > Date.now()) return (await cached.result)?.get(model.id);

    function settleLoad(catalog: Catalog | undefined, lifetime: number) {
        load.expires = Date.now() + lifetime;
        setTimeout(() => {
            if (catalogLoads.get(key) === load) catalogLoads.delete(key);
        }, lifetime).unref();
        return catalog;
    }
    const load: CatalogLoad = {
        // Concurrent requests for this account share the pending load.
        expires: Number.POSITIVE_INFINITY,
        result: fetchCodexCatalog(url, token, accountId).then(
            (catalog) => settleLoad(catalog, hourMs),
            // Until the list is available, only the static Fast list can authorize a faster request.
            () => settleLoad(undefined, failedLoadRetryMs),
        ),
    };
    catalogLoads.set(key, load);
    return (await load.result)?.get(model.id);
}

function responseTier<Value>(event: Value): string | undefined {
    if (!event || typeof event !== "object" || !("type" in event) || !("response" in event)) return;
    if (event.type !== "response.completed" && event.type !== "response.incomplete") return;
    const response = event.response;
    if (!response || typeof response !== "object" || !("service_tier" in response)) return;
    return typeof response.service_tier === "string" ? response.service_tier : undefined;
}

function speedRejected<Detail>(detail: Detail, speed: FasterSpeed): boolean {
    if (!detail || typeof detail !== "object") return false;
    if ("param" in detail && detail.param != null) return detail.param === "service_tier";
    if (!("message" in detail) || typeof detail.message !== "string") return false;
    // Some errors omit param. Require the message to identify the rejected field or tier directly.
    if (
        /^(?:unsupported|invalid|unrecognized)(?: (?:value|parameter) for\s+| parameter:\s*|\s+)['"`]?service_tier['"`]?(?=[:\s]|\.$|$)/i.test(
            detail.message,
        )
    ) {
        return true;
    }
    const tier =
        /^(?:the )?['"`]?(priority|ultrafast)['"`]? service tier is (?:unsupported|not supported|not available|not allowed|not enabled)\b/i.exec(
            detail.message,
        );
    return tier?.[1].toLowerCase() === requestTiers[speed];
}

async function responseRejectsSpeed(response: Response, speed: FasterSpeed): Promise<boolean> {
    if (response.status !== 400 && response.status !== 403 && response.status !== 422) return false;
    try {
        const body = parse(await response.clone().text());
        return !!body && typeof body === "object" && !Array.isArray(body) && speedRejected(body.error, speed);
    } catch {
        // Without a readable provider diagnostic, let Pi report the original error.
        return false;
    }
}

function recordSpeed(reply: SpeedAdjustedReply, model: Model<Api>, chosen: OpenAISpeed, used: OpenAISpeed) {
    if (slower(used, chosen)) reply.openAISpeedFallback = { chosen, used };
    // Pi already prices a reported API Fast tier. Codex reports default regardless of the tier used.
    let multiplier: number;
    if (used === "ultrafast") {
        multiplier = model.id.startsWith("gpt-6.2-") && reply.timestamp < gpt62UltrafastListPriceFrom ? 3 : 6;
    } else if (model.provider === "openai-codex" && used === "fast") {
        multiplier = 2;
    } else {
        return;
    }
    const cost = calculateCost(model, reply.usage);
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[key] *= multiplier;
}

async function* speedStream(
    runtime: ModelRuntime,
    stream: ModelRuntime["streamSimple"],
    model: Model<Api>,
    context: Context,
    options: ModelsSimpleStreamOptions,
    chosen: OpenAISpeed,
): AsyncGenerator<AssistantMessageEvent> {
    const codex = model.provider === "openai-codex";
    const listed = codex && chosen !== "standard" ? await codexModelSpeeds(runtime, model, options) : undefined;
    for (const speed of openAISpeeds.slice(0, openAISpeeds.indexOf(chosen) + 1).reverse()) {
        options.signal?.throwIfAborted();
        if (speed !== "standard") {
            const supported = codex
                ? (listed?.has(speed) ?? (speed === "fast" && fastModels.has(model.id)))
                : (speed === "fast" ? fastModels : ultrafastModels).has(model.id) &&
                  !rejectedSpeeds.get(model.id)?.has(speed);
            if (!supported) continue;
        }
        const canRetry = !codex && speed !== "standard";
        let served: string | undefined;
        let providerRejectedSpeed = false;
        const fetch = options.fetch ?? globalThis.fetch;
        const source = stream(model, context, {
            ...options,
            ...(canRetry && {
                fetch: Object.assign(
                    async (...args: Parameters<typeof fetch>) => {
                        const response = await fetch(...args);
                        providerRejectedSpeed = await responseRejectsSpeed(response, speed);
                        return response;
                    },
                    { preconnect: fetch.preconnect },
                ),
            }),
            async onPayload(payload, requestModel) {
                const replacement = await options.onPayload?.(payload, requestModel);
                const body = replacement === undefined ? payload : replacement;
                if (!body || typeof body !== "object" || Array.isArray(body)) return body;
                const tiered = { ...body, service_tier: requestTiers[speed] };
                if (speed === "standard") delete tiered.service_tier;
                return tiered;
            },
            ...(codex
                ? {}
                : {
                      async onProviderStreamEvent(event, requestModel) {
                          served = responseTier(event) ?? served;
                          if (canRetry && event && typeof event === "object" && "type" in event) {
                              if (event.type === "error") providerRejectedSpeed = speedRejected(event, speed);
                              if (event.type === "response.failed" && "response" in event) {
                                  const response = event.response;
                                  if (response && typeof response === "object" && "error" in response) {
                                      providerRejectedSpeed = speedRejected(response.error, speed);
                                  }
                              }
                          }
                          await options.onProviderStreamEvent?.(event, requestModel);
                      },
                  }),
        });
        let start: AssistantMessageEvent | undefined;
        let emittedContent = false;
        let retry = false;
        for await (const event of source) {
            if (event.type === "start") {
                // Hold the start only when a rejected attempt can be replaced.
                if (canRetry) start = event;
                else yield event;
                continue;
            }
            if (
                canRetry &&
                !emittedContent &&
                !options.signal?.aborted &&
                event.type === "error" &&
                event.reason === "error" &&
                !event.error.content.length &&
                !event.error.usage.totalTokens &&
                providerRejectedSpeed
            ) {
                const rejected = rejectedSpeeds.get(model.id) ?? new Set();
                rejected.add(speed);
                rejectedSpeeds.set(model.id, rejected);
                retry = true;
                break;
            }
            if (start) {
                yield start;
                start = undefined;
            }
            const reply = event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
            if (reply && (event.type === "done" || reply.usage.totalTokens > 0)) {
                const reported = served === "priority" ? "fast" : (parseOpenAISpeed(served) ?? "standard");
                recordSpeed(reply, model, chosen, codex ? speed : reported);
            }
            if (!reply) emittedContent = true;
            yield event;
        }
        if (!retry) return;
    }
}

/** Apply RunWield speed at the last runtime before Pi sends the provider request. */
export function installOpenAISpeed(runtime: ModelRuntime): void {
    const stream = runtime.streamSimple.bind(runtime);
    runtime.streamSimple = (model, context, options) => {
        const chosen = options && "serviceTier" in options ? parseOpenAISpeed(options.serviceTier) : undefined;
        if (
            !chosen ||
            !options ||
            !(
                (model.provider === "openai" && model.api === "openai-responses") ||
                (model.provider === "openai-codex" && model.api === "openai-codex-responses")
            )
        )
            return stream(model, context, options);
        return lazyStream(
            model,
            () => Promise.resolve(speedStream(runtime, stream, model, context, options, chosen)),
            undefined,
            options.signal,
        );
    };
}
