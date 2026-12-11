import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * 端到端：假的 OpenAI 兼容服务一步步让模型读很多大文件，上下文预算调得很小，所以历史会被折叠。
 * 服务端记下每一步"模型实际收到的 messages"——这是事实；调试日志里的"[折叠@步骤 N]"必须与之吻合：
 * N 就是模型第一次收到折叠后内容的那一步，之前一步收到的还是原文。
 */

const seen: any[][] = [];
const script: Array<{ content?: string; tool?: { name: string; args: unknown } }> = [];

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
    if (step.tool) {
      res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] }, null));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: step.content }, null));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
});

let root = "";
let Session: typeof import("../src/session.js").Session;
let uiContext: typeof import("../src/trace.js").uiContext;

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  // config / llm 在 import 时读环境变量：必须先设好再动态 import（每个测试文件是独立进程）
  process.env.AGENT_BACKEND = "native";
  // 本文件测的是 native ReAct 循环里的折叠（watchFold 只在 native 链路上），
  // 而 AGENT_ENGINE 可能被外部环境设成 workflow（图引擎不做折叠）：显式钉住，避免测试随环境漂移
  process.env.AGENT_ENGINE = "native";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = "test";
  process.env.AGENT_MODEL = "qwen-plus";
  process.env.AGENT_CONTEXT_CHARS = "8000"; // 很小的预算：几个大文件就会触发折叠
  process.env.AGENT_FOLD_LOG = "1";          // 折叠日志默认关闭

  root = fs.mkdtempSync(path.join(os.tmpdir(), "foldlog-e2e-"));
  for (let i = 0; i < 11; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), `export const v${i} = ${i};\n`.repeat(100)); // 每个约 2.5k 字符
  ({ Session } = await import("../src/session.js"));
  ({ uiContext } = await import("../src/trace.js"));
});

after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

test("agent loop: the fold log line names the step where the model first receives the folded history", async () => {
  const ses = new Session(root, "qwen-plus", null);
  const lines: string[] = [];
  const events: unknown[] = [];
  try {
    seen.length = 0;
    for (let i = 0; i < 11; i++) script.push({ tool: { name: "read_file", args: { path: `f${i}.ts` } } });
    script.push({ content: "读完了" });
    const res = await uiContext.run(
      { say: () => {}, trace: (e) => events.push(e), debug: (t) => lines.push(t) },
      () => ses.fix("依次读 f0..f10", { autoRetry: true }),
    );
    assert.equal(res.answer?.includes("读完了"), true);
    assert.equal(seen.length, 12, "11 tool rounds + the final answer");

    const folds = lines.filter((l) => l.startsWith("[折叠@步骤"));
    assert.ok(folds.length >= 1, `expected fold log lines, got: ${JSON.stringify(lines)}`);
    const first = folds[0];
    const n = Number(/^\[折叠@步骤 (\d+)\]/.exec(first)![1]);
    assert.match(first, /\n  tool call_1 read_file\(f0\.ts\) \d+→\d+ 「/, "names the call and the file");
    assert.match(first, /上下文 \d+→\d+ 字符（预算 8000）/);

    // 事实核对：第 n 步（第 n 次请求）里 f0 的那条工具输出已经是折叠后的；第 n-1 步里还是原文
    const resultOf = (reqIdx: number) => seen[reqIdx].filter((m) => m.role === "tool")[0].content as string;
    assert.ok(resultOf(n - 2).length > 2000, "one step earlier the model still saw the original");
    assert.ok(resultOf(n - 1).length < 1000, "at step n it sees the folded stub");
    assert.match(resultOf(n - 1), /^\[(文件上下文回执|较早的工具输出已折叠|已合并至上方)/);

    // 调试行不是 ReAct 事件：不会出现在 trace 通道里（界面看到的就是这个通道）
    assert.doesNotMatch(JSON.stringify(events), /折叠@/);
  } finally { ses.dispose(); }
});

test("agent loop: with AGENT_FOLD_LOG off (the default) history is folded the same way but nothing is logged", async () => {
  const ses = new Session(root, "qwen-plus", null);
  const lines: string[] = [];
  const saved = process.env.AGENT_FOLD_LOG;
  delete process.env.AGENT_FOLD_LOG;
  try {
    seen.length = 0;
    for (let i = 0; i < 11; i++) script.push({ tool: { name: "read_file", args: { path: `f${i}.ts` } } });
    script.push({ content: "读完了" });
    await uiContext.run(
      { say: () => {}, trace: () => {}, debug: (t) => lines.push(t) },
      () => ses.fix("依次读 f0..f10", { autoRetry: true }),
    );
    assert.equal(seen.length, 12);
    const firstTool = seen[11].filter((m) => m.role === "tool")[0].content as string;
    assert.ok(firstTool.length < 1000, "the history was still folded");
    assert.deepEqual(lines, [], "but no fold log was written");
  } finally {
    if (saved === undefined) delete process.env.AGENT_FOLD_LOG; else process.env.AGENT_FOLD_LOG = saved;
    ses.dispose();
  }
});
