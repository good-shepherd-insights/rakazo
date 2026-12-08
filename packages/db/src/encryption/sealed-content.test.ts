import { describe, expect, expectTypeOf, it } from "vitest";
import * as db from "../index.js";
import { SEALED_FIELD } from "./content-crypto.js";
import { documentSealer } from "./sealed-content.js";

describe("documentSealer", () => {
  it("types what it seals as the sealed copy, not as the document it stands for", async () => {
    // A client without content keys keeps the document readable, in the same shape.
    const column = documentSealer({})("space", "table", "column");
    const sealed = await column.seal("row", "owner", { said: "hi" }, { status: "x" });
    expectTypeOf(sealed).not.toEqualTypeOf<{ said: string }>();
    expect(sealed).toEqual({ status: "x", [SEALED_FIELD]: '{"said":"hi"}' });
    expect(await column.open("row", "owner", sealed)).toEqual({ said: "hi", status: "x" });
  });

  it("is the only part of sealed documents the package exports", () => {
    expect(Object.keys(db)).toContain("documentSealer");
    expect(Object.keys(db)).not.toContain("sealDocument");
    expect(Object.keys(db)).not.toContain("openDocument");
  });
});
