import { spawn } from "node:child_process";

/**
 * Before a subagent_resume loads a previous session, compact it when less than
 * this percentage of the context window remains (i.e. more than 40% used).
 */
export const COMPACT_REMAINING_THRESHOLD_PERCENT = 60;

export interface ContextUsage {
  tokens: number;
  contextWindow: number;
  percent?: number | null;
}

export interface CompactionResult {
  status: "compacted" | "skipped" | "failed";
  percentUsedBefore?: number;
  percentUsedAfter?: number;
  detail?: string;
}

export function percentUsed(usage: ContextUsage | null | undefined): number | null {
  if (
    !usage ||
    !Number.isFinite(usage.tokens) ||
    !Number.isFinite(usage.contextWindow) ||
    usage.contextWindow <= 0
  ) {
    return null;
  }
  return (100 * usage.tokens) / usage.contextWindow;
}

export function shouldCompactContext(
  usage: ContextUsage | null | undefined,
  remainingThresholdPercent = COMPACT_REMAINING_THRESHOLD_PERCENT,
): boolean {
  const used = percentUsed(usage);
  if (used === null) return false;
  return 100 - used < remainingThresholdPercent;
}

interface RpcResponse {
  type?: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: any;
}

function rpcEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The compaction child is an ordinary headless Pi, not a subagent: drop
  // inherited subagent identity/activity/policy variables.
  for (const key of Object.keys(env)) {
    if (key.startsWith("PI_SUBAGENT_") || key === "PI_DENY_TOOLS") delete env[key];
  }
  return env;
}

/**
 * Spawn a headless Pi RPC process on the session, read its context usage and
 * (when the remaining context is below the threshold) run Pi's `compact`
 * command, which appends one compaction entry to the same session file.
 *
 * Never throws; a failed or timed-out compaction leaves the session untouched
 * and the caller resumes without it.
 */
export async function maybeCompactSessionBeforeResume(
  sessionPath: string,
  options: {
    piCommand?: string;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    statsTimeoutMs?: number;
    compactTimeoutMs?: number;
    remainingThresholdPercent?: number;
  } = {},
): Promise<CompactionResult> {
  const piCommand = options.piCommand ?? "pi";
  const statsTimeoutMs = options.statsTimeoutMs ?? 20_000;
  const compactTimeoutMs = options.compactTimeoutMs ?? 180_000;
  const threshold = options.remainingThresholdPercent ?? COMPACT_REMAINING_THRESHOLD_PERCENT;

  let child;
  try {
    child = spawn(piCommand, ["--mode", "rpc", "--session", sessionPath, "--no-mcp"], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? rpcEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    return { status: "failed", detail: `could not start pi: ${error instanceof Error ? error.message : String(error)}` };
  }

  let stderrText = "";
  child.stderr?.on("data", (chunk) => {
    if (stderrText.length < 4096) stderrText += String(chunk);
  });
  // A dead child must not crash this extension with an unhandled error event.
  child.on("error", () => {});

  let buffer = "";
  let waiting: { resolve: (line: string | null) => void } | null = null;
  let closed = false;
  const flush = () => {
    if (!waiting) return;
    const w = waiting;
    if (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      waiting = null;
      w.resolve(line);
    } else if (closed) {
      waiting = null;
      w.resolve(null);
    }
  };
  child.stdout?.on("data", (chunk) => {
    buffer += String(chunk);
    flush();
  });
  child.on("exit", () => {
    closed = true;
    flush();
  });

  const nextLine = (timeoutMs: number): Promise<string | null> => {
    if (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      return Promise.resolve(line);
    }
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (waiting?.resolve === done) waiting = null;
        resolve(null);
      }, timeoutMs);
      const done = (line: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(line);
      };
      waiting = { resolve: done };
      flush();
    });
  };

  const send = (command: object) => {
    if (child.stdin && !child.stdin.destroyed) child.stdin.write(JSON.stringify(command) + "\n");
  };

  const waitResponse = async (command: string, timeoutMs: number): Promise<RpcResponse | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = await nextLine(Math.max(0, deadline - Date.now()));
      if (line === null) return null;
      if (!line.trim()) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type === "response" && parsed?.command === command) return parsed as RpcResponse;
    }
    return null;
  };

  const shutdown = async () => {
    try {
      child.stdin?.end();
    } catch {}
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || closed) return resolve();
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        resolve();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  try {
    send({ type: "get_session_stats" });
    const stats = await waitResponse("get_session_stats", statsTimeoutMs);
    if (!stats || stats.success === false) {
      const error = stats?.error ?? (stderrText.trim().slice(0, 160) || "no stats response");
      await shutdown();
      return { status: "failed", detail: `context usage unavailable: ${error}` };
    }
    const usage: ContextUsage | null | undefined = stats.data?.contextUsage;
    const before = percentUsed(usage);
    if (before === null || !shouldCompactContext(usage, threshold)) {
      await shutdown();
      return before === null
        ? { status: "skipped", detail: "context usage unavailable" }
        : { status: "skipped", percentUsedBefore: before };
    }

    send({ type: "compact" });
    const compacted = await waitResponse("compact", compactTimeoutMs);
    if (!compacted || compacted.success === false) {
      const error = compacted?.error ?? (stderrText.trim().slice(0, 160) || "no compact response");
      await shutdown();
      return {
        status: "failed",
        percentUsedBefore: before,
        detail: `compaction failed: ${error}`,
      };
    }

    const afterTokens = Number(compacted.data?.estimatedTokensAfter);
    const after =
      Number.isFinite(afterTokens) && usage?.contextWindow && usage.contextWindow > 0
        ? (100 * afterTokens) / usage.contextWindow
        : undefined;
    await shutdown();
    return {
      status: "compacted",
      percentUsedBefore: before,
      ...(after !== undefined ? { percentUsedAfter: after } : {}),
    };
  } catch (error) {
    try {
      child.kill("SIGTERM");
    } catch {}
    return { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
}
