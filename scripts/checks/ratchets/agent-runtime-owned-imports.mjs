import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentRuntimes, importSpecs, runtimeOwning } from "../agent-runtime-boundary.mjs";

const runtimes = agentRuntimes(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
);

export const message = `An agent runtime's code and packages are imported only inside its own folder (${runtimes
  .map((runtime) => runtime.folder)
  .join(
    ", ",
  )}): move what the importing file needs into a runtime-neutral module instead of reaching into a runtime.`;

export const include = ["{packages,apps}/**/*.{ts,tsx,mts,js,mjs}"];

export const exclude = ["**/node_modules/**", "**/dist/**"];

// Every quoted module path, comments included: a cheap first pass that skips the full parse for
// the many files that import nothing a runtime owns.
const QUOTED_PATH = /(?:from|import)\s*\(?\s*["'`]([^"'`]+)["'`]/g;

/** Each import of a runtime's code or packages from outside that runtime's folder. */
export function count(text, file) {
  const outsideOwner = (spec) => {
    const runtime = runtimeOwning(runtimes, file, spec);
    return runtime && !file.startsWith(runtime.folder) ? runtime : undefined;
  };
  if (![...text.matchAll(QUOTED_PATH)].some((match) => outsideOwner(match[1]))) return [];
  return importSpecs(text).flatMap(({ spec, line }) => {
    const runtime = outsideOwner(spec);
    return runtime ? [{ line, text: `${runtime.id}: ${spec}` }] : [];
  });
}
