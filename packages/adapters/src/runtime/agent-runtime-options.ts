import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { Pool } from "pg";

/** What the app gives the runtime it builds; a runtime ignores what it has no use for. */
export interface AgentRuntimeOptions {
  /** The app's database pool, for a runtime that keeps conversation state in Postgres. */
  pool?: Pool;
  /** Seals what a runtime keeps of a run outside the app's tables, under the run's Space's keys. */
  sealer?: RunSealer;
  /**
   * The Mastra model config to call for a run in place of the one it names, if any. Only tests
   * set it, to point runs at a local fake model server.
   */
  model?: (run: AgentRunModel) => unknown;
}

/**
 * Seals the JSON documents a runtime keeps outside the app's tables, as the app seals its own
 * content: under the Space's keys, each bound to the row it is kept in.
 */
export type RunSealer = (spaceId: string, table: string, column: string) => SealedColumn;

/** A column's sealed documents. */
export interface SealedColumn {
  /**
   * `document` sealed for row `rowId` of `owner`, with `beside` kept readable for the store: what
   * the store keeps in the document's place, which is not the document.
   */
  seal(rowId: string, owner: string, document: unknown, beside: object): Promise<object>;
  /**
   * What `seal` sealed, with what the store changed beside it; anything else as it is. Typed as
   * the store types what it reads, which the sealed copy stood in for.
   */
  open<T>(rowId: string, owner: string, stored: T): Promise<T>;
}
