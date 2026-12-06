import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * 端到端（假的 OpenAI 兼容服务，记下每个请求）：
 *   1. 思考研究：请求参数里强制开启思考（GLM 默认是 thinking=disabled）+ 系统提示里有研究方式；关闭后一切照旧
 *   2. 基线验证：任务描述带故障信号 → 模型开始前就跑验证、真实报错进第一轮 prompt；纯问答不跑；
 *      两种情况下没改文件的回合都是 no_change（不会因为带了“报错”就被当成要修的任务去重试）
 */

type Req = { body: any };
const requests: Req[] = [];
const script: Array<{ content: string }> = [];

const server = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    requests.push({ body: JSON.parse(JSON.stringify(body)) });
    const step = script.shift() ?? { content: "ok" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.write(chunk({ role: "assistant", content: step.content }, null));
    res.write(chunk({}, "stop"));
    res.end("data: [DONE]\n\n");
  });
});

let root = "";
let mark = "";
let Session: typeof import("../src/session.js").Session;
let RESEARCH_PROMPT: string;

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENT_BACKEND = "native";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = "test";
  process.env.AGENT_MODEL = "glm-4-flash";
  delete process.env.AGENT_THINKING;
  delete process.env.AGENT_EXTRA_BODY;

  root = fs.mkdtempSync(path.join(os.tmpdir(), "research-"));
  fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
  mark = path.join(os.tmpdir(), `research-verify-${process.pid}.log`);
  fs.writeFileSync(path.join(root, "verify.cjs"), `require("fs").appendFileSync(${JSON.stringify(mark)}, "x");\nconsole.log("VERIFIER_ALERT: a.ts line 1 is wrong");\nprocess.exit(1);\n`);
  ({ Session } = await import("../src/session.js"));
  ({ RESEARCH_PROMPT } = await import("../src/llm.js"));
});

after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(mark, { force: true }); });

const systemOf = (r: Req) => String(r.body.messages[0].content);
const lastUser = (r: Req) => String([...r.body.messages].reverse().find((m: any) => m.role === "user").content);
const reruns = () => (fs.existsSync(mark) ? fs.readFileSync(mark, "utf8").length : 0);

test("思考研究 (native, ask and agent turns): thinking is forced on, the research brief is in the system prompt; off restores the defaults", async () => {
  const ses = new Session(root, "glm-4-flash", null);
  try {
    requests.length = 0;
    await ses.ask("这个项目怎么启动？");
    assert.deepEqual(requests[0].body.thinking, { type: "disabled" }, "default for GLM: thinking off for speed");
    assert.ok(!systemOf(requests[0]).includes("【思考研究已开启】"));

    ses.deepThink = true;
    await ses.ask("这个项目怎么启动？");
    assert.deepEqual(requests[1].body.thinking, { type: "deep_thinking" }, "forced on");
    assert.ok(systemOf(requests[1]).includes(RESEARCH_PROMPT), "research brief appended to the system prompt");
    assert.match(systemOf(requests[1]), /只读问答模式/, "…on top of the normal ask prompt, not instead of it");

    await ses.fix("解释一下 a.ts");
    assert.deepEqual(requests[2].body.thinking, { type: "deep_thinking" }, "the agent path honours it too");
    assert.ok(systemOf(requests[2]).includes(RESEARCH_PROMPT));
    assert.match(systemOf(requests[2]), /自主执行模式/);

    ses.deepThink = false;
    await ses.ask("再问一次");
    assert.deepEqual(requests[3].body.thinking, { type: "disabled" }, "switched off: back to the default");
    assert.ok(!systemOf(requests[3]).includes("【思考研究已开启】"), "and the brief is gone from the refreshed system prompt");
  } finally { ses.dispose(); }
});

test("baseline: a task that mentions a failure runs the verifiers before the model starts and hands over the real error; it is still a Q&A turn (no_change)", async () => {
  process.env.AGENT_VERIFY_CMD = "node verify.cjs";
  const ses = new Session(root, "glm-4-flash", null);
  try {
    requests.length = 0;
    const before = reruns();
    const res = await ses.fix("登录页报错了，帮我看看原因");
    assert.equal(reruns(), before + 1, "verifier ran once, up front");
    assert.match(lastUser(requests[0]), /【修改前的真实验证输出（客观证据，请据此定位）】[\s\S]*VERIFIER_ALERT: a\.ts line 1 is wrong/);
    assert.equal(res.status, "no_change", "no file was changed → just an answer; no verify/retry loop on a question");
  } finally { ses.dispose(); delete process.env.AGENT_VERIFY_CMD; }
});

test("baseline: a plain question (or change request) does not run the verifiers at all", async () => {
  process.env.AGENT_VERIFY_CMD = "node verify.cjs";
  const ses = new Session(root, "glm-4-flash", null);
  try {
    requests.length = 0;
    const before = reruns();
    const res = await ses.fix("解释一下 a.ts 是做什么的");
    assert.equal(reruns(), before, "no verifier run for a question");
    assert.doesNotMatch(lastUser(requests[0]), /VERIFIER_ALERT|修改前的真实验证输出/);
    assert.equal(res.status, "no_change");
  } finally { ses.dispose(); delete process.env.AGENT_VERIFY_CMD; }
});

test("baseline: the engine option still overrides the text heuristic (upfrontBaseline true/false)", async () => {
  process.env.AGENT_VERIFY_CMD = "node verify.cjs";
  const ses = new Session(root, "glm-4-flash", null);
  try {
    requests.length = 0;
    let before = reruns();
    await ses.fix("解释一下 a.ts", { upfrontBaseline: true });
    assert.equal(reruns(), before + 1);
    assert.match(lastUser(requests[0]), /VERIFIER_ALERT/);

    before = reruns();
    await ses.fix("登录页报错了", { upfrontBaseline: false });
    assert.equal(reruns(), before, "explicitly off beats the keyword");
  } finally { ses.dispose(); delete process.env.AGENT_VERIFY_CMD; }
});
