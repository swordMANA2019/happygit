import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * 步数上限：最后一步要求模型不再调用工具、直接写最终回答；步数用完的提示要写明是哪个阶段（编码 / 行为验证）。
 * 假模型：obey = true 时，看到"最后一步"的系统提示就交报告；否则一直调用 list_files。
 */

const LAST_STEP = "[系统] 这是最后一步";
let obey = true;
let answerAt = Infinity;
const requests: any[][] = [];

const server = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    const messages = body.messages ?? [];
    requests.push(messages);
    const lastIsNote = String(messages.at(-1)?.content ?? "").startsWith(LAST_STEP);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    if ((obey && lastIsNote) || requests.length >= answerAt) {
      res.write(chunk({ role: "assistant", content: "## 验证\n检查跑到一半\nSELFTEST: SKIPPED（步数用完）" }, null));
      res.write(chunk({}, "stop"));
    } else {
      const tool_calls = [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: `d${requests.length}` }) } }];
      res.write(chunk({ role: "assistant", tool_calls }, null));
      res.write(chunk({}, "tool_calls"));
    }
    res.end("data: [DONE]\n\n");
  });
});

let root = "";
let runAgent: typeof import("../src/native/agent.js").runAgent;

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  process.env.AGENT_BACKEND = "native";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.OPENAI_API_KEY = "test";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "step-limit-"));
  ({ runAgent } = await import("../src/native/agent.js"));
});
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function run(stage: string, opts: { obey?: boolean; answerAt?: number } = {}) {
  obey = opts.obey ?? true;
  answerAt = opts.answerAt ?? Infinity;
  requests.length = 0;
  return runAgent("验证一下", "", { root, sessionId: "t", model: "m", mode: "agent", maxSteps: 3, stage });
}

const hasNote = (messages: any[]) => messages.some((m) => String(m.content ?? "").startsWith(LAST_STEP));

test("最后一步只要求写最终回答：模型交了报告，结果带报告和阶段名，状态仍是 max_steps", async () => {
  const r = await run("行为验证阶段");
  assert.equal(r.status, "max_steps");
  assert.equal(requests.length, 3);
  assert.ok(!hasNote(requests[0]) && !hasNote(requests[1]), "前面的步骤照常工作");
  assert.ok(hasNote(requests[2]), "最后一步带提示");
  assert.match(r.text, /SELFTEST: SKIPPED（步数用完）/, "引擎能从结果里读到结论行");
  assert.match(r.text, /（行为验证阶段：已达到最大步数 3，以上是步数用完时的总结）$/);
});

test("模型无视提示继续调用工具：照常结束，提示里写明阶段", async () => {
  const r = await run("编码阶段", { obey: false });
  assert.equal(r.status, "max_steps");
  assert.equal(requests.length, 3);
  assert.equal(r.text, "编码阶段：已达到最大步数 3，任务未完成，请拆分后重试。");
});

test("步数没用完就答完：不发最后一步提示，状态是 done", async () => {
  const r = await run("编码阶段", { answerAt: 2 });
  assert.equal(r.status, "done");
  assert.equal(requests.length, 2);
  assert.ok(!requests.some(hasNote));
});
