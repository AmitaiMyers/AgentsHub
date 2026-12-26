import Anthropic from "@anthropic-ai/sdk";
import type { ApiConnector } from "../core/registry.ts";
import { errorMessage, failed, type DriverOutcome } from "./outcome.ts";

export interface ApiCall {
  prompt: string;
  /** JSON Schema the answer must follow. */
  schema: Record<string, unknown>;
  secret: string | null;
}

interface ModelReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
}
interface HttpAdapter {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  read: (response: any) => ModelReply;
}

/** Constraints that some providers' structured-output modes reject. The hub still validates them with Zod. */
const UNSUPPORTED_KEYWORDS = new Set(["minLength", "maxLength", "pattern", "minItems", "maxItems", "minimum", "maximum"]);

/** Keeps only the schema keywords every provider accepts. */
export function portableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([keyword]) => !UNSUPPORTED_KEYWORDS.has(keyword))
      .map(([keyword, value]) => {
        if (keyword === "properties")
          return [keyword, Object.fromEntries(Object.entries(value as Record<string, Record<string, unknown>>).map(([name, s]) => [name, portableSchema(s)]))];
        return [keyword, keyword === "items" ? portableSchema(value as Record<string, unknown>) : value];
      }),
  );
}

const REQUEST_TIMEOUT_MS = 15 * 60_000;
/** Conservative (high) estimate, so the daily cap is reserved before the real count is known. */
const CHARS_PER_TOKEN = 3;

export function worstCaseCostUsd(connector: ApiConnector, call: { prompt: string; schema: unknown }): number {
  const inputTokens = (call.prompt.length + JSON.stringify(call.schema).length) / CHARS_PER_TOKEN;
  return priceUsd(connector, inputTokens, connector.max_output_tokens);
}

function priceUsd(connector: ApiConnector, inputTokens: number, outputTokens: number): number {
  if (connector.pricing === undefined) return 0;
  const { input_usd_per_mtok, output_usd_per_mtok } = connector.pricing;
  return (inputTokens * input_usd_per_mtok + outputTokens * output_usd_per_mtok) / 1_000_000;
}

export function runApiModel(connector: ApiConnector, request: ApiCall): Promise<DriverOutcome> {
  const call = { ...request, schema: portableSchema(request.schema) };
  return connector.protocol === "anthropic_messages" ? callAnthropic(connector, call) : callHttp(connector, call);
}

/** `problem` marks an answer that was billed but cannot be used (refused or truncated). */
function settle(connector: ApiConnector, reply: ModelReply, problem: string | null): DriverOutcome {
  const costUsd = priceUsd(connector, reply.inputTokens, reply.outputTokens);
  return problem === null ? { status: "OK", text: reply.text, costUsd } : failed(`${connector.id}: ${problem}`, costUsd);
}

// --- OpenAI Responses, OpenAI-compatible (OpenRouter, Ollama, vLLM) and Google GenAI over HTTPS ---

async function callHttp(connector: ApiConnector, call: ApiCall): Promise<DriverOutcome> {
  const adapter = HTTP_ADAPTERS[connector.protocol as keyof typeof HTTP_ADAPTERS](connector, call);
  const response = await fetch(adapter.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...adapter.headers },
    body: JSON.stringify(adapter.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(errorMessage);
  if (typeof response === "string") return failed(`${connector.id}: ${response}`);
  if (!response.ok) {
    const detail = `${connector.id} answered HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`;
    // An empty balance also answers 429, but waiting does not fix it.
    if (response.status !== 429 || detail.includes("insufficient_quota")) return failed(detail);
    return { status: "RATE_LIMITED", cooldownMinutes: minutesFrom(response.headers.get("retry-after")), detail };
  }
  const reply = adapter.read(await response.json());
  return settle(connector, reply, reply.text === "" ? "returned no text (refused or truncated)" : null);
}

const HTTP_ADAPTERS = {
  openai_responses: (c: ApiConnector, call: ApiCall): HttpAdapter => ({
    url: `${c.base_url ?? "https://api.openai.com/v1"}/responses`,
    headers: bearer(call.secret),
    body: {
      model: c.model,
      input: call.prompt,
      max_output_tokens: c.max_output_tokens,
      text: { format: { type: "json_schema", name: "hub_output", schema: call.schema, strict: true } },
      ...(c.mcp_tunnel_id === undefined
        ? {}
        : { tools: [{ type: "mcp", server_label: "ai_factory_hub", tunnel_id: c.mcp_tunnel_id, require_approval: "never" }] }),
    },
    read: (r) => ({
      text: r.output
        .filter((item: any) => item.type === "message")
        .flatMap((item: any) => item.content)
        .filter((part: any) => part.type === "output_text")
        .map((part: any) => part.text)
        .join(""),
      inputTokens: r.usage.input_tokens,
      outputTokens: r.usage.output_tokens,
    }),
  }),
  openai_compatible: (c: ApiConnector, call: ApiCall): HttpAdapter => ({
    url: `${c.base_url}/chat/completions`,
    headers: bearer(call.secret),
    body: {
      model: c.model,
      messages: [{ role: "user", content: call.prompt }],
      max_tokens: c.max_output_tokens,
      response_format: { type: "json_schema", json_schema: { name: "hub_output", schema: call.schema, strict: true } },
    },
    read: (r) => ({
      text: r.choices[0].message.content ?? "",
      inputTokens: r.usage.prompt_tokens,
      outputTokens: r.usage.completion_tokens,
    }),
  }),
  google_genai: (c: ApiConnector, call: ApiCall): HttpAdapter => ({
    url: `${c.base_url ?? "https://generativelanguage.googleapis.com/v1beta"}/models/${c.model}:generateContent`,
    headers: call.secret === null ? {} : { "x-goog-api-key": call.secret },
    body: {
      contents: [{ role: "user", parts: [{ text: call.prompt }] }],
      generationConfig: {
        maxOutputTokens: c.max_output_tokens,
        responseMimeType: "application/json",
        responseJsonSchema: call.schema,
      },
    },
    read: (r) => ({
      // A blocked prompt has no candidates, and a truncated one has no parts.
      text: (r.candidates?.[0]?.content?.parts ?? []).filter((p: any) => p.thought !== true).map((p: any) => p.text ?? "").join(""),
      inputTokens: r.usageMetadata.promptTokenCount,
      outputTokens: (r.usageMetadata.candidatesTokenCount ?? 0) + (r.usageMetadata.thoughtsTokenCount ?? 0),
    }),
  }),
};

function bearer(secret: string | null): Record<string, string> {
  return secret === null ? {} : { authorization: `Bearer ${secret}` };
}

function minutesFrom(retryAfter: string | null): number | null {
  const seconds = Number(retryAfter);
  return retryAfter === null || Number.isNaN(seconds) ? null : Math.max(1, Math.ceil(seconds / 60));
}

// --- Anthropic Messages through the official SDK --------------------------------------------------

async function callAnthropic(connector: ApiConnector, call: ApiCall): Promise<DriverOutcome> {
  // maxRetries 0: the hub's router decides whether to wait or fail over.
  const client = new Anthropic({ apiKey: call.secret, baseURL: connector.base_url, maxRetries: 0 });
  const message = await client.messages
    .stream({
      model: connector.model,
      max_tokens: connector.max_output_tokens,
      messages: [{ role: "user", content: call.prompt }],
      output_config: { format: { type: "json_schema", schema: call.schema } },
    })
    .finalMessage()
    .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));

  if (message instanceof Anthropic.RateLimitError)
    return {
      status: "RATE_LIMITED",
      cooldownMinutes: minutesFrom(message.headers?.get("retry-after") ?? null),
      detail: message.message,
    };
  if (message instanceof Error) return failed(`${connector.id}: ${errorMessage(message)}`);
  // refusal, max_tokens and schema_enforcement_failed all leave an unusable answer.
  const problem = message.stop_reason === "end_turn" ? null : `stopped with '${message.stop_reason}'`;
  const reply = {
    text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
  };
  return settle(connector, reply, problem);
}
