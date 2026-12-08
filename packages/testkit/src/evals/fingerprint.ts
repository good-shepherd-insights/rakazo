import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The run's fingerprint over its cases' fingerprints. A case without one is left out; with none
 * at all, null.
 */
export function runFingerprint(cases: Record<string, string | null>): string | null {
  const entries = Object.entries(cases)
    .filter(([, value]) => value)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return null;
  return sha256(entries.map(([key, value]) => `${key}\n${value}\n`).join(""));
}

export const caseKey = (caseId: string, strategy: string | undefined) =>
  `${caseId}/${strategy ?? "current"}`;

export function workingDiffHash(): string | null {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const options = {
      cwd: root,
      stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    };
    const hash = createHash("sha256").update(execFileSync("git", ["diff", "HEAD"], options));
    const added = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      ...options,
      encoding: "utf8",
    })
      .split("\0")
      .filter((p) => /\.(?:ts|tsx|json)$/.test(p) && /^(?:packages|apps)\//.test(p))
      .sort();
    for (const file of added) hash.update(file).update(readFileSync(path.join(root, file)));
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function codeRevision(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
