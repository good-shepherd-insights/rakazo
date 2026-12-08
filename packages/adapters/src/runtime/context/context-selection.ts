import { shortenedTextLength, textBoundary, truncatePlainText } from "@rakazo/core";
import {
  OMITTED_AFTER_USE,
  OMITTED_BEFORE_USE,
  OMITTED_TEXT_BEFORE_USE,
} from "./tool-result-cut.prompt.js";
import { shortenToolResultPage } from "./tool-result-recovery.js";
import { RECOVERABLE_TEXT_OMITTED } from "./tool-result-recovery.prompt.js";
import { READ_TOOL_RESULT } from "./tool-result-recovery.tool-definition.js";

/**
 * Provider-neutral token estimate for text, without a tokenizer. The weights were calibrated
 * against cl100k, o200k, Llama 3, Qwen 2.5 and Mistral's original tokenizer, landing at or a
 * little above the least efficient of them for prose, code, JSON, IDs and non-Latin scripts:
 * about 3.3 ASCII characters per token (English prose is nearer 4.5), one token per digit and
 * per camelCase or letter-digit boundary (IDs, hashes, base64), 0.6 per accented Latin, Greek
 * or Cyrillic letter, and 1.25 per UTF-16 unit of other scripts and emoji. Byte-level
 * tokenizers never exceed one token per UTF-8 byte, so that bounds the estimate.
 */
export function estimateTextTokens(text: string): number {
  let total = 0;
  let previous = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    // 1 lowercase, 2 uppercase, 3 digit, 0 anything else.
    const kind =
      code >= 97 && code <= 122
        ? 1
        : code >= 65 && code <= 90
          ? 2
          : code >= 48 && code <= 57
            ? 3
            : 0;
    if (code >= 128) total += code < 0x0590 ? 0.6 : 1.25;
    else if (kind === 3) total += 1;
    else if (kind === 0 && code > 32 && code < 127) total += 0.4;
    else total += 0.3;
    if (
      (previous === 1 && kind === 2) ||
      (previous === 3 && (kind === 1 || kind === 2)) ||
      ((previous === 1 || previous === 2) && kind === 3)
    )
      total += 1;
    previous = kind;
  }
  return Math.min(Math.ceil(total), Buffer.byteLength(text, "utf8"));
}
interface HistoryTextReference {
  text: string;
  textOffset: number;
  nextTextOffset: number | null;
  truncated: boolean;
}
function shortenHistoryResult(
  content: unknown,
  size: number,
  tool: { name?: string; arguments?: unknown },
): string | undefined {
  if (tool.name !== "read_history" && tool.name !== "search_history") return;
  const source =
    typeof content === "string"
      ? content
      : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
        ? content[0].text
        : undefined;
  if (typeof source !== "string") return;
  let payload: {
    untrusted?: boolean;
    messages: HistoryTextReference[];
    runs?: Array<{ outcomes?: HistoryTextReference[] }>;
    snapshots?: Array<{ topic?: string; outcome?: string }>;
    contextTruncated?: boolean;
  };
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (payload?.untrusted !== true || !Array.isArray(payload.messages)) return;
  const refs: HistoryTextReference[] = [
    ...payload.messages,
    ...(Array.isArray(payload.runs)
      ? payload.runs.flatMap((run) => (Array.isArray(run?.outcomes) ? run.outcomes : []))
      : []),
  ].filter((ref) => typeof ref?.text === "string" && Number.isInteger(ref.textOffset));
  // Snapshot text is only navigation; original reference offsets retain exact evidence.
  for (const snapshot of Array.isArray(payload.snapshots) ? payload.snapshots : []) {
    if (!snapshot || typeof snapshot !== "object") continue;
    if (typeof snapshot.topic === "string") snapshot.topic = truncatePlainText(snapshot.topic, 80);
    if (typeof snapshot.outcome === "string")
      snapshot.outcome = truncatePlainText(snapshot.outcome, 80);
  }
  payload.contextTruncated = true;
  let encoded = JSON.stringify(payload);
  while (encoded.length > size) {
    const longest = refs.reduce<HistoryTextReference | undefined>(
      (best, ref) =>
        shortenedTextLength(ref.text) > 0 && (!best || ref.text.length > best.text.length)
          ? ref
          : best,
      undefined,
    );
    if (!longest) {
      return JSON.stringify({
        untrusted: true,
        contextTruncated: true,
        needsRetry: true,
        error:
          "History metadata does not fit. Retry the same request with limit 1; no evidence or paging cursor was consumed.",
        retry: {
          ...(tool.arguments && typeof tool.arguments === "object" ? tool.arguments : {}),
          limit: 1,
        },
      });
    }
    longest.text = longest.text.slice(0, shortenedTextLength(longest.text));
    longest.nextTextOffset = longest.textOffset + longest.text.length;
    longest.truncated = true;
    encoded = JSON.stringify(payload);
  }
  return encoded;
}

/** Base64, base64url or hex with no whitespace: encoded bytes, not text a model can read. */
const ENCODED_DATA = /^[A-Za-z0-9+/_-]{129,}={0,2}$/;
/** Strings this short are never cut, and a cut string keeps at least this many characters. */
const SHORT_LEAF = 128;
const KEPT_WHEN_CUT = 64;

interface Leaf {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  depth: number;
  original: string;
}

/**
 * Keep control fields and JSON shape while marking omitted long evidence strings. Encoded data
 * goes first, then the most deeply nested strings (raw structure such as headers and parts), so
 * the readable fields a result leads with are cut last, and only by as much as the size needs.
 */
function shortenStructuredResult(
  source: string,
  size: number,
  marker = OMITTED_BEFORE_USE,
): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  const holder: Record<string, unknown> = { payload };
  const leaves: Leaf[] = [];
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      // IDs, cursors and routing/action metadata must remain usable exactly as returned.
      if (
        typeof child === "string" &&
        !/(?:id|cursor|token|url|path|name|status|type|query)$/i.test(key)
      ) {
        if (child.length > SHORT_LEAF)
          leaves.push({ parent: value as Record<string, unknown>, key, depth, original: child });
      } else if (child && typeof child === "object") visit(child, depth + 1);
    }
  };
  if (typeof payload === "string") {
    if (payload.length > SHORT_LEAF)
      leaves.push({ parent: holder, key: "payload", depth: 0, original: payload });
  } else visit(payload, 1);
  if (payload && typeof payload === "object" && !Array.isArray(payload))
    (payload as Record<string, unknown>).contextTruncated = true;
  // Track the encoded length by difference: re-encoding the whole payload per cut blocked the
  // event loop for tens of seconds on large connector results.
  let encodedLength = JSON.stringify(holder.payload).length;
  const write = (leaf: Leaf, text: string) => {
    const parent = leaf.parent as Record<string, unknown>;
    const current = parent[leaf.key] as string;
    if (text === current) return;
    encodedLength += JSON.stringify(text).length - JSON.stringify(current).length;
    parent[leaf.key] = text;
  };
  const encoded = new Set(leaves.filter((leaf) => ENCODED_DATA.test(leaf.original)));
  for (const leaf of [...encoded].sort((a, b) => b.original.length - a.original.length)) {
    if (encodedLength <= size) break;
    write(leaf, marker);
  }
  const readable = leaves.filter((leaf) => !encoded.has(leaf));
  const depths = [...new Set(readable.map((leaf) => leaf.depth))].sort((a, b) => b - a);
  for (const depth of depths) {
    if (encodedLength <= size) break;
    const tier = readable
      .filter((leaf) => leaf.depth === depth)
      .sort((a, b) => b.original.length - a.original.length);
    let previousKeep: number | undefined;
    // Escaping makes the encoded saving differ a little from the character count, so re-measure.
    for (let attempt = 0; attempt < 8 && encodedLength > size; attempt++) {
      const saved = tier.reduce(
        (total, leaf) =>
          total +
          leaf.original.length -
          ((leaf.parent as Record<string, unknown>)[leaf.key] as string).length,
        0,
      );
      const keep = evenKeep(
        tier.map((leaf) => leaf.original.length),
        saved + encodedLength - size,
        marker.length + 2,
      );
      if (keep === previousKeep) break;
      previousKeep = keep;
      for (const leaf of tier) write(leaf, cutMiddle(leaf.original, keep, marker) ?? leaf.original);
    }
  }
  return JSON.stringify(holder.payload);
}

/**
 * The most characters each string can keep when the longest ones are cut to the same length and
 * together save `needed`. `lengths` is sorted longest first; a cut costs `markerCost` characters.
 */
function evenKeep(lengths: readonly number[], needed: number, markerCost: number): number {
  let total = 0;
  for (let count = 1; count <= lengths.length; count++) {
    total += lengths[count - 1]!;
    const keep = Math.floor((total - needed) / count) - markerCost;
    const next = lengths[count];
    if (next === undefined || keep >= next - markerCost)
      return Math.max(KEPT_WHEN_CUT, Math.min(keep, lengths[0]!));
  }
  return KEPT_WHEN_CUT;
}

/** The start and end of `text` around the marker, or undefined when that would not shrink it. */
function cutMiddle(text: string, keep: number, marker: string): string | undefined {
  if (text.length <= keep + marker.length + 2) return;
  const head = textBoundary(text, Math.ceil(keep / 2));
  const tail = textBoundary(text, text.length - Math.floor(keep / 2));
  return `${text.slice(0, head)}\n${marker}\n${text.slice(tail)}`;
}

/**
 * MCP results put JSON in a text content part (sometimes beside other parts). Treating that inner
 * JSON as one prose leaf cuts IDs and cursors out of it, so shorten JSON text parts with their own
 * control-preserving rules, shrink sibling parts and outer metadata the same way, and re-wrap.
 * Non-JSON envelopes fall through to the generic path.
 */
function isJsonTextPart(part: { type?: string; text?: unknown } | undefined): part is {
  type: "text";
  text: string;
} {
  if (part?.type !== "text" || typeof part.text !== "string") return false;
  const trimmed = part.text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(part.text);
    return true;
  } catch {
    return false;
  }
}

function shortenMcpEnvelope(source: string, size: number, marker: string): string | undefined {
  let payload: { content?: Array<{ type?: string; text?: unknown }> } & Record<string, unknown>;
  try {
    payload = JSON.parse(source);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const originalParts = payload.content;
  if (!Array.isArray(originalParts) || !originalParts.some(isJsonTextPart)) return;

  const wrap = (nextParts: typeof originalParts) =>
    JSON.stringify({ ...payload, content: nextParts });

  // Shrink outer metadata first so the inner budget is not crushed by a large _meta blob.
  const outer = { ...payload };
  delete outer.content;
  delete outer.structuredContent;
  let outerSource = JSON.stringify(outer);
  if (outerSource.length > Math.max(64, Math.floor(size / 4))) {
    const shortenedOuter = shortenStructuredResult(
      outerSource,
      Math.max(64, Math.floor(size / 4)),
      marker,
    );
    if (shortenedOuter !== undefined) {
      Object.assign(payload, JSON.parse(shortenedOuter));
      if (shortenedOuter !== outerSource) payload.contextTruncated = true;
      outerSource = shortenedOuter;
    }
  }

  const structuredSource =
    payload.structuredContent === undefined ? undefined : JSON.stringify(payload.structuredContent);
  // Compute the shell without structuredContent or large shrinkable parts so a large
  // structuredContent (or sibling prose block) does not make `size - shell` negative and
  // collapse the initial budget to 128 characters.
  const emptyShell = JSON.stringify({
    ...payload,
    content: originalParts.map((part) =>
      isJsonTextPart(part) ? { ...part, text: "" } : JSON.stringify(part).length > 128 ? {} : part,
    ),
    ...(structuredSource !== undefined ? { structuredContent: null } : {}),
  });
  const bodyLengths = [
    ...originalParts.filter(isJsonTextPart).map((part) => JSON.stringify(part.text).length),
    ...(structuredSource !== undefined ? [structuredSource.length] : []),
  ];
  const available = Math.max(128, size - emptyShell.length);
  const equalShare = Math.floor(available / Math.max(1, bodyLengths.length));
  const smallTotal = bodyLengths.reduce((sum, len) => (len <= equalShare ? sum + len : sum), 0);
  const largeCount = bodyLengths.filter((len) => len > equalShare).length;
  let budget = Math.max(
    128,
    largeCount > 0 ? Math.floor((available - smallTotal) / largeCount) : available,
  );
  let encoded = wrap(originalParts);

  for (let attempt = 0; attempt < 6 && encoded.length > size; attempt++) {
    let changed = false;
    const nextParts = originalParts.map((part) => {
      if (isJsonTextPart(part)) {
        const shortened = shortenStructuredResult(part.text, budget, marker);
        if (shortened === undefined || shortened === part.text) return { ...part };
        changed = true;
        return { ...part, text: shortened };
      }
      const serialized = JSON.stringify(part);
      if (serialized.length <= 128) return { ...part };
      const shortened = shortenStructuredResult(
        serialized,
        Math.min(budget, Math.max(128, Math.floor(size / 4))),
        marker,
      );
      if (shortened === undefined || shortened === serialized) return { ...part };
      try {
        const parsed = JSON.parse(shortened) as typeof part;
        if (!parsed || typeof parsed !== "object") return { ...part };
        changed = true;
        return parsed;
      } catch {
        return { ...part };
      }
    });
    if (structuredSource !== undefined) {
      const shortenedStructured = shortenStructuredResult(structuredSource, budget, marker);
      try {
        payload.structuredContent = JSON.parse(shortenedStructured ?? "");
        if (shortenedStructured !== structuredSource) changed = true;
      } catch {
        delete payload.structuredContent;
        changed = true;
      }
    }
    if (changed) payload.contextTruncated = true;
    const nextEncoded = wrap(nextParts);
    if (nextEncoded.length <= size) {
      encoded = nextEncoded;
      break;
    }
    if (!changed || nextEncoded === encoded) {
      encoded = nextEncoded;
      break;
    }
    encoded = nextEncoded;
    budget = Math.max(128, Math.floor(budget * (size / encoded.length)) - 1);
  }
  // Soft target may still be exceeded by protected ids. Keep the envelope on this path even when
  // nothing could shrink: the generic shortener would cut the JSON text and drop its ids.
  return encoded;
}

/**
 * Shorten evidence cheaply while keeping structured controls and original-history offsets.
 * Pass afterUse when the model already read the result on an earlier step.
 */
export function shortenToolResultText(
  source: string,
  size: number,
  tool: { name?: string; arguments?: unknown } = {},
  options: { afterUse?: boolean; recoveryNotice?: string; requireFit?: boolean } = {},
): string {
  if (tool.name === READ_TOOL_RESULT) {
    const page = shortenToolResultPage(source, size);
    if (page) return page;
  }
  const { recoveryNotice } = options;
  const lead = recoveryNotice ? `${recoveryNotice}\n` : "";
  const budget = recoveryNotice ? Math.max(128, size - lead.length) : size;
  const evidence = lead && source.startsWith(lead) ? source.slice(lead.length) : source;
  const afterUse = options.afterUse || source.includes(OMITTED_AFTER_USE);
  const marker = recoveryNotice
    ? RECOVERABLE_TEXT_OMITTED
    : afterUse
      ? OMITTED_AFTER_USE
      : OMITTED_BEFORE_USE;
  const preview =
    shortenHistoryResult(evidence, budget, tool) ??
    shortenMcpEnvelope(evidence, budget, marker) ??
    shortenStructuredResult(evidence, budget, marker) ??
    shortenPlainText(
      evidence,
      budget,
      recoveryNotice || afterUse ? marker : OMITTED_TEXT_BEFORE_USE,
    );
  return recoveryNotice && options.requireFit && lead.length + preview.length > size
    ? recoveryNotice
    : lead + preview;
}

/** Keep the head and tail halves of plain text around an omission marker. */
export function shortenPlainText(
  source: string,
  size: number,
  marker = OMITTED_TEXT_BEFORE_USE,
): string {
  const half = Math.floor(size / 2);
  const tail = textBoundary(source, source.length - half);
  return `${truncatePlainText(source, half)}\n${marker}\n${source.slice(tail)}`;
}
