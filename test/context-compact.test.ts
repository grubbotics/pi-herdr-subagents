import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  maybeCompactSessionBeforeResume,
  percentUsed,
  shouldCompactContext,
} from "../pi-extension/subagents/context-compact.ts";

test("percentUsed and the 60% remaining threshold", () => {
  assert.equal(percentUsed(null), null);
  assert.equal(percentUsed({ tokens: 1, contextWindow: 0 }), null);
  assert.equal(percentUsed({ tokens: 500, contextWindow: 1000 }), 50);
  // less than 60% remaining means more than 40% used
  assert.equal(shouldCompactContext({ tokens: 410, contextWindow: 1000 }), true);
  assert.equal(shouldCompactContext({ tokens: 400, contextWindow: 1000 }), false);
  assert.equal(shouldCompactContext({ tokens: 100, contextWindow: 1000 }), false);
  assert.equal(shouldCompactContext(null), false);
});

function fakePi(root: string, stats: object | null, compact: object | null): string {
  const path = join(root, "pi");
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const log = process.env.FAKE_RPC_LOG;
fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let index;
  while ((index = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, index);
    buf = buf.slice(index + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    fs.appendFileSync(log, JSON.stringify(command) + "\\n");
    if (command.type === "get_session_stats") {
      const data = ${JSON.stringify(stats)};
      process.stdout.write(JSON.stringify(data === null
        ? { type: "response", command: "get_session_stats", success: true, data: {} }
        : { type: "response", command: "get_session_stats", success: true, data: { contextUsage: data } }) + "\\n");
    } else if (command.type === "compact") {
      const data = ${JSON.stringify(compact)};
      process.stdout.write(JSON.stringify(data === null
        ? { type: "response", command: "compact", success: false, error: "compaction off" }
        : { type: "response", command: "compact", success: true, data }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o700 },
  );
  return path;
}

async function runCase(
  stats: object | null,
  compact: object | null,
  options: { threshold?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-context-compact-"));
  const log = join(root, "rpc.log");
  const session = join(root, "session.jsonl");
  writeFileSync(session, '{"type":"session","version":3,"id":"fixture"}\n');
  const pi = fakePi(root, stats, compact);
  try {
    const result = await maybeCompactSessionBeforeResume(session, {
      piCommand: pi,
      env: { ...process.env, FAKE_RPC_LOG: log },
      statsTimeoutMs: 5000,
      compactTimeoutMs: 5000,
      ...(options.threshold !== undefined ? { remainingThresholdPercent: options.threshold } : {}),
    });
    const lines = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return { result, argv: lines[0], commands: lines.slice(1).map((c) => c.type) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a session below 60% remaining is compacted before resume", async () => {
  const { result, argv, commands } = await runCase(
    { tokens: 800_000, contextWindow: 1_000_000, percent: 80 },
    { tokensBefore: 800_000, estimatedTokensAfter: 25_000 },
  );
  assert.deepEqual(argv.slice(0, 4), ["--mode", "rpc", "--session", argv[3]]);
  assert.equal(argv.includes("--session"), true);
  assert.equal(argv.includes("--no-mcp"), true);
  assert.deepEqual(commands, ["get_session_stats", "compact"]);
  assert.equal(result.status, "compacted");
  assert.ok(Math.abs((result.percentUsedBefore ?? 0) - 80) < 0.001);
  assert.ok(Math.abs((result.percentUsedAfter ?? 0) - 2.5) < 0.001);
});

test("a session with 60% or more remaining is left alone", async () => {
  const { result, commands } = await runCase(
    { tokens: 390_000, contextWindow: 1_000_000, percent: 39 },
    { estimatedTokensAfter: 10_000 },
  );
  assert.deepEqual(commands, ["get_session_stats"]);
  assert.equal(result.status, "skipped");
});

test("a failed compaction does not block the resume", async () => {
  const { result, commands } = await runCase(
    { tokens: 900_000, contextWindow: 1_000_000, percent: 90 },
    null,
  );
  assert.deepEqual(commands, ["get_session_stats", "compact"]);
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /compaction off/);
});

test("missing context usage skips compaction", async () => {
  const { result, commands } = await runCase(null, null);
  assert.deepEqual(commands, ["get_session_stats"]);
  assert.equal(result.status, "skipped");
});
