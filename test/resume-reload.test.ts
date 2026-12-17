import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import register from "../pi-extension/subagents/index.ts";
import { extensionFingerprint, isExtensionStale } from "../pi-extension/subagents/extension-fingerprint.ts";

test("extension fingerprint changes when extension source files change", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-ext-fingerprint-"));
  try {
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "nested", "b.json"), '{"b":2}\n');
    writeFileSync(join(root, "notes.txt"), "ignored\n");
    const loaded = extensionFingerprint(root);
    assert.equal(extensionFingerprint(root), loaded);
    assert.equal(isExtensionStale(root, loaded), false);
    assert.equal(isExtensionStale(root, undefined), false);

    writeFileSync(join(root, "notes.txt"), "still ignored\n");
    assert.equal(isExtensionStale(root, loaded), false);

    writeFileSync(join(root, "a.ts"), "export const a = 3;\n");
    assert.equal(isExtensionStale(root, loaded), true);
    assert.notEqual(extensionFingerprint(root), loaded);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent_resume requests a reload when extension files changed, then resumes after reload", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-resume-reload-"));
  const agentDir = join(root, "agent");
  const observed = join(root, "child-env");
  const previousCwd = process.cwd();
  const fixtureEnv = {
    PI_CODING_AGENT_DIR: agentDir,
    PI_SUBAGENT_BACKEND: "herdr-core",
    PI_DENY_TOOLS: "",
    PI_SUBAGENT_ID: "",
    PI_SUBAGENT_AGENT: "",
    HC_TERMINAL_ID: "fixture-parent",
    HC_SOCKET: join(root, "core.sock"),
    PATH: `${root}:/usr/bin:/bin`,
    POLICY_LOG: observed,
  };
  const previous = Object.keys(fixtureEnv).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, fixtureEnv);
  process.chdir(root);
  const shutdowns: Array<() => void> = [];
  t.after(() => {
    for (const shutdown of shutdowns) shutdown();
    process.chdir(previousCwd);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  writeFileSync(join(root, "hc"), `#!/bin/bash
set -eu
case "$1" in
  run) PI_DENY_TOOLS=fixture_terminal_only bash "\${!#}" > "$POLICY_LOG.run" 2>&1; echo '{"address":"fixture-child","state":"live"}' ;;
  get) echo '{"address":"fixture-child","state":"finished"}' ;;
  --version|ls|rm) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(root, "pi"), `#!/bin/sh
set -eu
if [ "\${1-}" = "--mode" ] && [ "\${2-}" = "rpc" ]; then
  IFS= read -r line || true
  printf '{"type":"response","command":"get_session_stats","success":true,"data":{"contextUsage":{"tokens":1000,"contextWindow":1000000,"percent":0.1}}}\\n'
  exit 0
fi
printf '%s\\n' "\${PI_DENY_TOOLS-}" >> "$POLICY_LOG"
printf '%s\\n' "$PI_SUBAGENT_SESSION" >> "$POLICY_LOG.sessions"
printf '{"type":"done"}' > "$PI_SUBAGENT_SESSION.exit"
`, { mode: 0o700 });

  mkdirSync(agentDir, { recursive: true });
  const sessionPath = join(realpathSync(root), "session.jsonl");
  writeFileSync(sessionPath, '{"type":"session","version":3,"id":"fixture"}\n');
  writeFileSync(`${sessionPath}.tool-policy.json`, JSON.stringify({
    version: 2,
    sessionPath,
    denyTools: ["fixture_read"],
    toolAllowlist: null,
  }));

  const ctx = {
    cwd: root,
    model: { provider: "fixture", id: "fixture" },
    modelRegistry: { find: () => null },
    scopedModels: [],
    sessionManager: { getSessionFile: () => join(root, "parent.jsonl"), getSessionDir: () => root, getSessionId: () => "parent" },
  };

  function makeApi() {
    const tools = new Map<string, any>();
    const handlers = new Map<string, Array<(event: any, context: any) => any>>();
    const commands = new Map<string, any>();
    const sentUserMessages: Array<{ text: string; options: any }> = [];
    const sentMessages: any[] = [];
    const api = {
      registerTool(tool: any) { tools.set(tool.name, tool); },
      on(event: string, handler: (event: any, context: any) => any) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      registerCommand(name: string, command: any) { commands.set(name, command); },
      getThinkingLevel: () => "off",
      registerMessageRenderer() {},
      sendMessage(message: any) { sentMessages.push(message); },
      sendUserMessage(text: string, options?: any) { sentUserMessages.push({ text, options }); },
    };
    const emit = async (event: string, payload: any) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    };
    return { api, tools, handlers, commands, emit, sentUserMessages, sentMessages };
  }

  const first = makeApi();
  register(first.api as any);
  shutdowns.push(() => { void first.emit("session_shutdown", { reason: "quit" }); });

  const runtime = (globalThis as any)[Symbol.for("pi-subagents/runtime")];
  // Pretend the module was loaded from an older extension revision.
  runtime.loadedExtensionFingerprint = "stale-revision";
  const callTool = (tools: Map<string, any>, name: string, params: object) =>
    tools.get(name).execute("fixture", params, undefined, undefined, ctx);

  const pending = await callTool(first.tools, "subagent_resume", { name: "Reloaded", sessionPath });
  assert.equal(pending.details.status, "reloading");
  assert.match(pending.content[0].text, /reloading/i);
  assert.equal(existsSync(observed), false, "must not launch stale resume code");
  assert.equal(first.sentUserMessages.length, 0, "reload waits for the agent to settle");

  await first.emit("agent_settled", {});
  assert.equal(first.sentUserMessages.length, 1);
  assert.equal(first.sentUserMessages[0].text, "/subagents-reload-runtime");
  assert.deepEqual(first.sentUserMessages[0].options, { expandPromptTemplates: true });
  assert.ok(first.commands.has("subagents-reload-runtime"));

  // Simulate Pi's reload: a fresh registration (new module evaluation) picks up
  // the updated code, then session_start(reload) runs the deferred resume.
  const second = makeApi();
  register(second.api as any);
  shutdowns.push(() => { void second.emit("session_shutdown", { reason: "quit" }); });
  await second.emit("session_start", { reason: "reload" });

  const deadline = Date.now() + 5000;
  while (!existsSync(observed) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(existsSync(observed), `resume launched after reload: ${JSON.stringify(second.sentMessages)}`);
  assert.equal(readFileSync(`${observed}.sessions`, "utf8").trim(), sessionPath);

  // With the freshly loaded code (fingerprint current) resume starts directly.
  const direct = await callTool(second.tools, "subagent_resume", { name: "Direct", sessionPath });
  assert.equal(direct.details.status, "started");
  assert.equal(second.sentUserMessages.length, 0);
});
