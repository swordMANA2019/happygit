import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * dispatchTool 是可复用的：任何拿到 ToolCtx 的组件都能直接调用，不需要 runAgent。
 * 这里就像"别的组件"那样自己拼一个 ctx 来用。
 */

let dispatchTool: typeof import("../src/tools/dispatch.js").dispatchTool;
let mkCtx: (over?: object) => any;
let root = "";

before(async () => {
  // llm.ts 在 import 时创建 OpenAI 客户端：环境变量必须先设好
  process.env.OPENAI_API_KEY = "test";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-"));
  fs.writeFileSync(path.join(root, "a.txt"), "hello\nworld\n");
  ({ dispatchTool } = await import("../src/tools/dispatch.js"));
  const { Workspace } = await import("../src/workspace.js");
  const { JobManager } = await import("../src/tools/jobs.js");
  const { emptyState } = await import("../src/taskstate.js");
  mkCtx = (over = {}) => ({
    root, sessionId: "t", mode: "agent", extraRoots: new Set(), task: "t", workspace: new Workspace(root),
    approved: new Set(), state: emptyState(), model: "m", jobs: new JobManager(), usedSkills: new Set(),
    pendingImages: [], commandRuns: 0, depth: 0, tools: [], ...over,
  });
});

after(() => { fs.rmSync(root, { recursive: true, force: true }); });

test("dispatchTool works standalone: read / write / edit through a hand-made ctx", async () => {
  const ctx = mkCtx();
  assert.match(await dispatchTool("read_file", { path: "a.txt" }, ctx), /hello/);
  assert.match(await dispatchTool("write_file", { path: "b.txt", content: "one\n" }, ctx), /^已/);
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "one\n");
  assert.match(await dispatchTool("edit_file", { path: "b.txt", old_text: "one", new_text: "two" }, ctx), /^已/);
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "two\n");
});

test("dispatchTool never throws: bad args, unknown tools and fs errors all come back as text", async () => {
  const ctx = mkCtx();
  assert.match(await dispatchTool("read_file", {}, ctx), /^\[参数错误\] read_file：缺少必填参数 path/);
  assert.match(await dispatchTool("read_file", { path: 5 }, ctx), /^\[参数错误\]/);
  assert.match(await dispatchTool("no_such_tool", {}, ctx), /^\[未知工具\] no_such_tool。可用工具：.*read_file/);
  assert.match(await dispatchTool("read_file", { path: "missing.txt" }, ctx), /^\[工具错误\]|不存在|未找到/);
});

test("ask mode: tools that write, run commands or call external tools are refused, and nothing is written", async () => {
  const ctx = mkCtx({ mode: "ask" });
  for (const [name, args] of [["write_file", { path: "c.txt", content: "x" }], ["run_command", { command: "node -v" }], ["delete_file", { path: "a.txt" }]] as const) {
    assert.match(await dispatchTool(name, args, ctx), /^\[已拒绝\] 当前为只读模式/, name);
  }
  assert.equal(fs.existsSync(path.join(root, "c.txt")), false);
  assert.match(await dispatchTool("read_file", { path: "a.txt" }, ctx), /hello/, "reading still works");
});

test("run_command goes through the ctx's job manager and counts the run", async () => {
  const ctx = mkCtx();
  const out = await dispatchTool("run_command", { command: "node -v" }, ctx);
  assert.match(out, /v\d+\./);
  assert.equal(ctx.commandRuns, 1);
});

test("beforeWrite hook: its note is appended to write results only (not to reads)", async () => {
  let calls = 0;
  const ctx = mkCtx({ beforeWrite: async () => { calls++; return "[基线说明]"; } });
  assert.doesNotMatch(await dispatchTool("read_file", { path: "a.txt" }, ctx), /基线说明/);
  assert.equal(calls, 0);
  const w = await dispatchTool("write_file", { path: "d.txt", content: "d" }, ctx);
  assert.match(w, /\n\n\[基线说明\]$/);
  assert.equal(calls, 1);
});

test("delegate: refused for sub-agents, unavailable without ctx.delegate, uses ctx.delegate otherwise", async () => {
  assert.match(await dispatchTool("delegate", { task: "x" }, mkCtx({ depth: 1, delegate: async () => "nope" })), /^\[已拒绝\] 子 Agent 不能再创建子 Agent/);
  assert.match(await dispatchTool("delegate", { task: "x" }, mkCtx()), /^\[工具错误\] 当前环境没有提供子 Agent/);
  let got = "";
  const ctx = mkCtx({ delegate: async (task: string) => { got = task; return `结论:${task}`; } });
  assert.equal(await dispatchTool("delegate", { task: "读 a.txt" }, ctx), "结论:读 a.txt");
  assert.equal(got, "读 a.txt");
});

test("delegate: at most 3 sub-agents run at the same time, even across many calls", async () => {
  let inFlight = 0, max = 0;
  const delegate = async (task: string) => {
    max = Math.max(max, ++inFlight);
    await new Promise((r) => setTimeout(r, 120));
    inFlight--;
    return task;
  };
  const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => dispatchTool("delegate", { task: `t${i}` }, mkCtx({ delegate }))));
  assert.deepEqual(outs, Array.from({ length: 8 }, (_, i) => `t${i}`));
  assert.ok(max <= 3, `max in flight ${max}`);
  assert.ok(max >= 2, `really concurrent (max ${max})`);
});
