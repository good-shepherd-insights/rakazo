import { isRecord } from "@rakazo/core";
import type { ContentLocation } from "./content-crypto.js";
import { ciphertextKeyId, decryptText, encryptText, SEALED_FIELD } from "./content-crypto.js";
import { contentEncryptionOf } from "./content-encryption.js";

/**
 * `text` sealed under the Space's newest content key, bound to `location`, while encryption
 * writes are on; as it is otherwise. For content the app keeps outside the columns its client
 * seals, such as a run's saved turn.
 */
export async function sealContent(
  prisma: unknown,
  spaceId: string,
  location: ContentLocation,
  text: string,
): Promise<string> {
  const ring = contentEncryptionOf(prisma)?.ring;
  return ring?.encryptWrites ? encryptText(await ring.current(spaceId), location, text) : text;
}

/** What `sealContent` sealed for the Space; plaintext, written while encryption was off, as it is. */
export async function openContent(
  prisma: unknown,
  spaceId: string,
  location: ContentLocation,
  value: string,
): Promise<string> {
  const keyId = ciphertextKeyId(value);
  if (!keyId) return value;
  const ring = contentEncryptionOf(prisma)?.ring;
  if (!ring) throw new Error("Content encryption is unavailable");
  const key = await ring.byId(keyId);
  if (key.spaceId !== spaceId) throw new Error("Sealed content belongs to another Space");
  return decryptText(key, location, value);
}

/**
 * A JSON document sealed whole (`sealContent`) for a store outside the app's columns, with
 * `readable` beside it for the store's own queries, as the app's JSON columns keep queryable
 * scalars beside their sealed copy.
 */
async function sealDocument(
  prisma: unknown,
  spaceId: string,
  location: ContentLocation,
  document: unknown,
  readable: Record<string, unknown> = {},
) {
  const sealed = await sealContent(prisma, spaceId, location, JSON.stringify(document));
  return { ...readable, [SEALED_FIELD]: sealed };
}

/**
 * The document `sealDocument` sealed. What the store keeps beside it wins, since a store may
 * change a scalar in place (a status) or add a field; a readable copy of a part of an object the
 * document holds does not. A document never sealed reads as it is.
 */
async function openDocument(
  prisma: unknown,
  spaceId: string,
  location: ContentLocation,
  stored: unknown,
): Promise<unknown> {
  if (!isRecord(stored) || typeof stored[SEALED_FIELD] !== "string") return stored;
  const { [SEALED_FIELD]: sealed, ...beside } = stored;
  const document = JSON.parse(await openContent(prisma, spaceId, location, sealed)) as object;
  const kept = Object.entries(beside).filter(
    ([key, value]) => !isRecord(value) || !(key in document),
  );
  return { ...document, ...Object.fromEntries(kept) };
}

/**
 * Seals the JSON documents a store outside the app's tables keeps in `table.column`, with the
 * client's content keys for the Space, each bound to its row.
 */
export function documentSealer(prisma: unknown) {
  return (spaceId: string, table: string, column: string) => {
    const at = (rowId: string, owner: string) => ({ table, column, rowId, owner });
    return {
      seal: (rowId: string, owner: string, document: unknown, beside: object) =>
        sealDocument(prisma, spaceId, at(rowId, owner), document, { ...beside }),
      open: async <T>(rowId: string, owner: string, stored: T) =>
        (await openDocument(prisma, spaceId, at(rowId, owner), stored)) as T,
    };
  };
}
