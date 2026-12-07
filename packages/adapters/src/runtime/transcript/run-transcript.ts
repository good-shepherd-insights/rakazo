/**
 * A run's messages as Rakazo stores them in saved turns (checkpoints). The field names are the
 * JSON already stored, so stored data reads without a migration.
 */

export interface TranscriptText {
  type: "text";
  text: string;
  textSignature?: string;
}

export interface TranscriptThinking {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  /** The provider redacted the thinking; its opaque payload is kept in `thinkingSignature`. */
  redacted?: boolean;
}

export interface TranscriptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export interface TranscriptToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
  namespace?: string;
  /** The model's arguments were not a JSON object; `arguments` is then `{}`. */
  argumentsError?: string;
}

interface TranscriptUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning?: number;
  imageOutput?: number;
  totalTokens: number;
}

type TranscriptStopReason =
  | "pending"
  | "stop"
  | "length"
  | "toolUse"
  | "error"
  | "aborted"
  | "deferred";

/** A tool declaration carried in the transcript. */
export interface TranscriptTool {
  name: string;
  description: string;
  parameters: object;
}

/** Instructions and tool changes from this point of the transcript on. */
interface TranscriptSystemMessage {
  role: "system";
  content: string | TranscriptText[];
  sections?: Record<string, string | null>;
  toolsAdded?: TranscriptTool[];
  toolsRemoved?: { name: string }[];
  timestamp: number;
}

export interface TranscriptUserMessage {
  role: "user";
  content: string | (TranscriptText | TranscriptImage)[];
  timestamp: number;
}

export interface TranscriptAssistantMessage {
  role: "assistant";
  content: (TranscriptText | TranscriptThinking | TranscriptToolCall)[];
  api: string;
  provider: string;
  model: string;
  responseModel?: string;
  responseId?: string;
  providerThinkingLevel?: string;
  thinkingLevel?: string;
  usage: TranscriptUsage;
  stopReason: TranscriptStopReason;
  errorMessage?: string;
  rawStopReason?: string;
  endTurn?: boolean;
  timestamp: number;
  durationMs?: number;
}

export interface TranscriptToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TranscriptText | TranscriptImage)[];
  details?: unknown;
  usage?: TranscriptUsage;
  isError: boolean;
  timestamp: number;
  durationMs?: number;
}

export type RunTranscriptMessage =
  | TranscriptSystemMessage
  | TranscriptUserMessage
  | TranscriptAssistantMessage
  | TranscriptToolResultMessage;

/** The instructions, tools and messages of one model request. */
export interface RunTranscriptContext<M extends RunTranscriptMessage = RunTranscriptMessage> {
  systemPrompt?: string;
  messages: M[];
  tools?: TranscriptTool[];
}
