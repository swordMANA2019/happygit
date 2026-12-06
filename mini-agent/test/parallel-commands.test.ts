import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * 端到端：假模型在【同一轮】发出多条 run_command，检查它们是否真的并发执行。
 * 每条命令是 `node t.js <名字> <毫秒> <退出码>`：开始和结束时往 log.txt 追加一行（s<名字> / e<名字>），
 * 靠"事件顺序"判断是否重叠，而不是靠总耗时，所以不怕机器忙。
 */

type Step = { content?: string; tools?: Array<{ name: string; args: unknown }> };
const script: Step[] = [];
const seen: any[][] = [];

const server = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    seen.push(JSON.parse(JSON.stringify(body.messages ?? [])));
    const step = script.shift() ?? { content: "ok" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    if (step.tools) {
      const tool_calls = step.tools.map((t, i) => ({ index: i, id: `call_${i}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
      res.write(chunk({ role: "assistant", tool_calls }, null));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: step.content }, null));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
});

let root = "";
let runAgent: typeof import("../src/native/agent.js").runAgent;

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENT_BACKEND = "native";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = "test";
  process.env.AGENT_MODEL = "qwen-plus";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-cmd-"));
  fs.writeFileSync(path.join(root, "t.js"),
    "const fs = require('fs');\n" +
    "const [, , id, ms, code] = process.argv;\n" +
    "fs.appendFileSync('log.txt', 's' + id + '\\n');\n" +
    "setTimeout(() => { fs.appendFileSync('log.txt', 'e' + id + '\\n'); console.log('out-' + id); process.exit(Number(code || 0)); }, Number(ms));\n");
  ({ runAgent } = await import("../src/native/agent.js"));
});

after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

const cmd = (id: string, ms: number, code = 0, extra: object = {}) => ({ name: "run_command", args: { command: `node t.js ${id} ${ms} ${code}`, ...extra } });

async function run(tools: Step["tools"]) {
  fs.rmSync(path.join(root, "log.txt"), { force: true });
  seen.length = 0;
  script.length = 0;
  script.push({ tools }, { content: "完成" });
  const r = await runAgent("跑这些命令", "", { root, sessionId: "t", model: "qwen-plus", mode: "agent", maxSteps: 4 });
  const log = fs.existsSync(path.join(root, "log.txt")) ? fs.readFileSync(path.join(root, "log.txt"), "utf8").trim().split(/\r?\n/) : [];
  return { r, log };
}

test("independent run_commands in one turn run concurrently; results come back in CALL order, not finish order", async () => {
  const { r, log } = await run([cmd("A", 1500), cmd("B", 600)]);
  assert.equal(r.status, "done");
  assert.deepEqual(log.slice(0, 2).map((l) => l[0]), ["s", "s"], `both started before either finished: ${log}`);
  assert.deepEqual(log.slice(2), ["eB", "eA"], "B (shorter) finished first");
  const toolMsgs = seen[1].filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["call_0", "call_1"]);
  assert.match(toolMsgs[0].content, /out-A/);
  assert.match(toolMsgs[1].content, /out-B/);
});

test("at most 4 commands run at the same time", async () => {
  const { r, log } = await run(Array.from({ length: 6 }, (_, i) => cmd(`C${i}`, 1000)));
  assert.equal(r.status, "done");
  assert.equal(log.length, 12);
  let cur = 0, max = 0;
  for (const l of log) { cur += l[0] === "s" ? 1 : -1; max = Math.max(max, cur); }
  assert.ok(max <= 4, `max concurrency ${max}`);
  assert.ok(max >= 3, `really concurrent (max ${max})`);
});

test("a turn with a background command stays sequential (start the server, then use it)", async () => {
  const { log } = await run([cmd("A", 600), cmd("B", 300, 0, { background: true })]);
  assert.ok(log.indexOf("eA") !== -1 && log.indexOf("sB") !== -1);
  assert.ok(log.indexOf("eA") < log.indexOf("sB"), `B started only after A finished: ${log}`);
});

test("a mixed turn (write_file + commands) is not a command batch: everything runs in order", async () => {
  const { log } = await run([{ name: "write_file", args: { path: "x.txt", content: "1" } }, cmd("A", 300), cmd("B", 300)]);
  assert.deepEqual(log, ["sA", "eA", "sB", "eB"]);
});

test("a single command is unchanged", async () => {
  const { r, log } = await run([cmd("A", 100)]);
  assert.deepEqual(log, ["sA", "eA"]);
  assert.deepEqual([r.evidence.runs, r.evidence.lastOk], [1, true]);
});

test("verification evidence of a concurrent batch is order-independent: any failure wins", async () => {
  const ok = await run([cmd("A", 100), cmd("B", 100)]);
  assert.deepEqual([ok.r.evidence.runs, ok.r.evidence.lastOk], [2, true]);
  assert.match(ok.r.evidence.lastCmd, /t\.js B/, "all ok: last in call order");

  const failFirst = await run([cmd("A", 800, 1), cmd("B", 100)]);     // A 失败但最晚结束，B 成功最早结束
  assert.deepEqual([failFirst.r.evidence.runs, failFirst.r.evidence.lastOk], [2, false]);
  assert.match(failFirst.r.evidence.lastCmd, /t\.js A/);

  const failLast = await run([cmd("A", 100), cmd("B", 800, 1)]);
  assert.deepEqual([failLast.r.evidence.runs, failLast.r.evidence.lastOk], [2, false]);
  assert.match(failLast.r.evidence.lastCmd, /t\.js B/);
});

test("delegate through runAgent still works after dispatch moved to tools/dispatch.ts: a read-only sub-agent runs and only its conclusion comes back", async () => {
  seen.length = 0;
  script.length = 0;
  script.push(
    { tools: [{ name: "delegate", args: { task: "读 t.js 并总结" } }] },   // 主 Agent 请求
    { content: "子结论：t.js 写日志" },                                       // 子 Agent 请求（顺序到达）
    { content: "已汇总" },                                                    // 主 Agent 的最终回答
  );
  const r = await runAgent("让子 Agent 去看 t.js", "", { root, sessionId: "t", model: "qwen-plus", mode: "agent", maxSteps: 4 });
  assert.equal(r.status, "done");
  assert.equal(seen.length, 3, "main, sub-agent, main");
  assert.ok(!seen[1].some((m) => m.role === "user" && String(m.content).includes("让子 Agent 去看 t.js")), "the sub-agent does not see the main conversation");
  const toolMsg = seen[2].filter((m) => m.role === "tool").at(-1);
  assert.equal(toolMsg.content, "子结论：t.js 写日志");
});
