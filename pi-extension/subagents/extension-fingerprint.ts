import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const FINGERPRINTED_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs", ".json"]);

/**
 * Content fingerprint of the extension sources under `root`. A parent Pi
 * process loads extension modules once at startup; comparing the directory's
 * current fingerprint with the one captured when this module was evaluated
 * tells a tool whether the running code is stale (edited on disk since).
 *
 * Best-effort: unreadable entries are skipped, and a missing directory
 * yields the fingerprint of nothing (so callers never fail a tool call just
 * because the check could not run).
 */
export function extensionFingerprint(root: string): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      let info: ReturnType<typeof statSync>;
      try {
        info = statSync(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        walk(full);
      } else if (info.isFile() && FINGERPRINTED_EXTENSIONS.has(name.slice(name.lastIndexOf(".")))) {
        files.push(full);
      }
    }
  };
  walk(root);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(relative(root, file));
    hash.update("\0");
    try {
      hash.update(readFileSync(file));
    } catch {}
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function isExtensionStale(root: string, loadedFingerprint: string | undefined): boolean {
  if (!loadedFingerprint) return false;
  return extensionFingerprint(root) !== loadedFingerprint;
}
