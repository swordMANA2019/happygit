import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * 原地打转：模型换着花样重跑同一条 grep（文件列表顺序/echo 后缀不同，命令字符串不同），
 * 但返回结果逐字节相同。逐字节 key 去重拦不住，结果指纹（resultSeen）应该能触发 stuck。
 */

let requests: any[][] = [];
const server = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    const messages = body.messages ?? [];
    requests.push(messages);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    // 每轮发一个"换花样"的 grep：文件列表顺序不同、echo 后缀不同，但结果相同
    const n = requests.length;
    const files = n % 2 === 0 ? "a.ts b.ts" : "b.ts a.ts";
    const tail = n % 2 === 0 ? '; echo "---"' : '; echo "rc=$?"';
    const cmd = `grep -rn "sessionId" ${files}${tail}`;
    const tool_calls = [{ index: 0, id: `call_${n}`, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: cmd }) } }];
    res.write(chunk({ role: "assistant", tool_calls }, null));
    res.write(chunk({}, "tool_calls"));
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stuck-fp-"));
  fs.writeFileSync(path.join(root, "a.ts"), "const sessionId = 1;\n");
  fs.writeFileSync(path.join(root, "b.ts"), "const sessionId = 2;\n");
  ({ runAgent } = await import("../src/native/agent.js"));
});
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

test("换着花样重跑同一条 grep：结果指纹触发 stuck，不会跑满 maxSteps", async () => {
  requests = [];
  const r = await runAgent("查一下 sessionId", "", { root, sessionId: "t", model: "m", mode: "agent", maxSteps: 10 });
  assert.equal(r.status, "stuck", `期望 stuck，实际 ${r.status}（steps=${r.steps}）`);
  assert.ok(r.steps < 10, `应在 maxSteps 之前终止，实际 steps=${r.steps}`);
});
