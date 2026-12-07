import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  AgentUsage,
  DecisionProvider,
  DecisionProviderOptions,
  DecisionRequest,
  DecisionResult,
} from "@rakazo/adapter-kit";
import { DecisionProviderError } from "@rakazo/adapter-kit";
import { z } from "zod";
import { readBodyCapped } from "../web/web-ssrf.js";

const answerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().min(0).max(1).optional(),
});
const responseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** The hosts that serve the decision protocol. */
export const DECISION_HOSTS = ["openrouter", "typesafe"] as const;
export type DecisionHost = (typeof DECISION_HOSTS)[number];
export const isDecisionHost = (value: string): value is DecisionHost =>
  (DECISION_HOSTS as readonly string[]).includes(value);

/** Two implementations of the same decision protocol; endpoint and auth never come from model output. */
export class HttpDecisionProvider implements DecisionProvider {
  constructor(
    private readonly provider: DecisionHost,
    private readonly options: DecisionProviderOptions,
  ) {
    if (!options.apiKey.trim()) throw new DecisionProviderError("authentication");
    // Only OpenRouter can restrict routing; a host that cannot is never sent the request.
    if (options.zeroDataRetention && provider !== "openrouter")
      throw new DecisionProviderError("invalid");
  }

  async decide(request: DecisionRequest, context: AdapterContext): Promise<DecisionResult> {
    context.signal.throwIfAborted();
    // OpenRouter refuses the call when no endpoint for the model retains nothing.
    const body = JSON.stringify(
      this.options.zeroDataRetention ? { ...request, provider: { zdr: true } } : request,
    );
    const callId = randomUUID();
    let result: Pick<DecisionResult, "model" | "answers">;
    let usage: AgentUsage | null = null;
    let providerRequestId: string | null = null;
    let sent = false;
    try {
      context.signal.throwIfAborted();
      sent = true;
      const response = await (this.options.fetch ?? fetch)(
        this.provider === "openrouter"
          ? "https://openrouter.ai/api/alpha/decisions"
          : "https://api.typesafe.ai/v1/systemone",
        {
          method: "POST",
          redirect: "error",
          signal: context.signal,
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body,
        },
      );
      providerRequestId = response.headers.get("x-request-id")?.trim() || null;
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500)
          usage = { inputTokens: 0, outputTokens: 0, usageSource: "provider-rejected" };
        void response.body?.cancel().catch(() => undefined);
        throw new DecisionProviderError(
          response.status === 401 || response.status === 403
            ? "authentication"
            : response.status === 422
              ? "invalid"
              : response.status === 429 || response.status === 529
                ? "busy"
                : "unavailable",
        );
      }
      const parsed = responseSchema.parse(
        JSON.parse(
          new TextDecoder().decode(await readBodyCapped(response, 64_000, context.signal)),
        ),
      );
      providerRequestId = parsed.id?.trim() || providerRequestId;
      usage = {
        inputTokens: parsed.usage?.input_tokens ?? null,
        outputTokens: parsed.usage?.output_tokens ?? null,
        providerRequestId,
        usageSource: "response",
        operationKind: "setup",
      };
      const answers: DecisionResult["answers"] = {};
      for (const [id, question] of Object.entries(request.questions)) {
        const answer = answerSchema.safeParse(parsed.answers[id]);
        if (!answer.success || !Object.hasOwn(question.criteria, answer.data.choice))
          throw new DecisionProviderError("invalid_response");
        answers[id] = answer.data;
      }
      result = { model: parsed.model ?? request.model, answers };
    } catch (error) {
      if (error instanceof DecisionProviderError) throw error;
      // Transport and validation errors can contain credentials or supplied state.
      throw new DecisionProviderError("unavailable");
    } finally {
      usage ??= sent
        ? {
            inputTokens: null,
            outputTokens: null,
            usageSource: context.signal.aborted ? "aborted" : "unavailable",
          }
        : null;
      if (usage) {
        usage = { ...usage, operationKind: "setup", providerRequestId };
        await this.options.onUsage?.({
          type: "usage",
          ...usage,
          provider: this.provider,
          model: request.model,
          callId,
        });
      }
    }
    return { ...result, usage: usage ?? undefined };
  }
}
