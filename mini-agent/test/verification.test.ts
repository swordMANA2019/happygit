import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { classifyCommand, changeRisk } from "../src/checks.js";

/**
 * 验证流程：tsc / lint / build（静态检查）不能证明逻辑对。
 *   - classifyCommand / changeRisk 是纯函数，直接测；
 *   - 端到端（假的 OpenAI 兼容服务 + 真的 run_command / 验证器）：
 *       只有静态检查 → 追加"行为验证"轮；模型自己跑过行为性命令 → 快速通道；只跑了 tsc 一类 → 不采信；
 *       低风险改动（文档 / 样式）不追加；评审和验证器并行。
 */

test("classifyCommand：看一眼 / 静态检查 / 行为性命令", () => {
  for (const c of ["ls -la", "cat a.js", "grep -rn foo src", "rg foo", "git diff", "echo hi", "Get-Content a.txt", "findstr x a.txt"]) assert.equal(classifyCommand(c), "trivial", c);
  for (const c of ["npx tsc --noEmit", "tsc -p .", "eslint src", "npx eslint .", "npm run lint", "npm run build", "pnpm typecheck", "ruff check .", "mypy src", "cargo check", "cargo clippy", "go vet ./...", "node --check a.js", "python -m py_compile a.py", "black --check .", "prettier --check ."]) {
    assert.equal(classifyCommand(c), "static", c);
  }
  for (const c of ["npm test", "node --test test/a.test.ts", "pytest -q tests/test_a.py", "node a.js", "python run.py", "go test ./...", "cargo test", "curl http://localhost:3000/health", "node verify.cjs", "npm run test:agent", "python -c \"print(1)\""]) {
    assert.equal(classifyCommand(c), "behavioral", c);
  }
});

test("classifyCommand：复合命令里只要有一段是行为性的，整条就是行为性的；tsc && node test.js 跑了测试", () => {
  assert.equal(classifyCommand("npx tsc --noEmit && node test.js"), "behavioral");
  assert.equal(classifyCommand("cd web && node --check app.js"), "static");
  assert.equal(classifyCommand("cd web; ls"), "trivial");
  assert.equal(classifyCommand(""), "trivial");
});

test("changeRisk：文档 / 纯样式 / 纯注释是低风险；其余（包括拿不准的）是 normal", () => {
  assert.equal(changeRisk(["README.md", "docs/a.txt"]), "low");
  assert.equal(changeRisk(["web/style.css", "a.scss"]), "low");
  assert.equal(changeRisk(["a.ts"]), "normal");
  assert.equal(changeRisk(["README.md", "a.ts"]), "normal", "混了代码就是 normal");
  assert.equal(changeRisk(["web/app.js"], "--- a\n+++ b\n+// 说明一下\n-// 旧说明\n+\n"), "low", "只改注释和空行");
  assert.equal(changeRisk(["web/app.js"], "--- a\n+++ b\n+// 说明\n+x = 2;\n"), "normal");
  assert.equal(changeRisk(["a.c"], "+#include <stdio.h>\n"), "normal", "#include 不是注释");
  assert.equal(changeRisk(["a.js"], ""), "normal");
  assert.equal(changeRisk([], ""), "normal");
});

// ---------------------------------------------------------------- 端到端

type Step = { content?: string; tools?: Array<{ name: string; args: unknown }> };
type Req = { body: any; at: number };
const script: Step[] = [];
const requests: Req[] = [];
let criticCalls = 0;
let criticDelayMs = 0;

const server = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    const at = Date.now();
    if (body.response_format) {   // 评审：非流式 JSON，不占用主流程的脚本
      criticCalls++;
      requests.push({ body, at });
      res.writeHead(200, { "content-type": "application/json" });
      const answer = JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ pass: true, score: 0.9, fatal: false, findings: [], suggestion: "" }) }, finish_reason: "stop" }] });
      setTimeout(() => res.end(answer), criticDelayMs);
      return;
    }
    requests.push({ body: JSON.parse(JSON.stringify(body)), at });
    const step = script.shift() ?? { content: "ok" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    if (step.tools) {
      const tool_calls = step.tools.map((t, i) => ({ index: i, id: `call_${requests.length}_${i}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
      res.write(chunk({ role: "assistant", tool_calls }, null));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: step.content }, null));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
});

let runFixTask: typeof import("../src/engine.js").runFixTask;
const roots: string[] = [];

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENT_BACKEND = "native";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = "test";
  process.env.AGENT_MODEL = "qwen-plus";
  delete process.env.AGENT_SELFTEST;
  ({ runFixTask } = await import("../src/engine.js"));
});
after(() => { server.close(); delete process.env.AGENT_VERIFY_CMD; for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const NEW_CODE = "function add(a, b, c = 0) {\n  const sum = a + b + c;\n  if (Number.isNaN(sum)) throw new Error('NaN');\n  return sum;\n}\nmodule.exports = { add };\nif (require.main === module) console.log(add(1, 2, 3));\n";

async function scenario(opts: { verify?: string; steps: Step[]; task?: string; files?: Record<string, string> }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verification-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "a.js"), "function add(a, b) { return a + b; }\nmodule.exports = { add };\n");
  fs.writeFileSync(path.join(root, "README.md"), "# demo\n");
  for (const [k, v] of Object.entries(opts.files ?? {})) fs.writeFileSync(path.join(root, k), v);
  if (opts.verify) process.env.AGENT_VERIFY_CMD = opts.verify; else delete process.env.AGENT_VERIFY_CMD;
  script.length = 0; script.push(...opts.steps);
  requests.length = 0; criticCalls = 0;
  const res = await runFixTask(opts.task ?? "把 a.js 的 add 改成支持第三个可选参数", root, { model: "qwen-plus", autoRetry: false });
  const lastUser = (r: Req) => String([...r.body.messages].reverse().find((m: any) => m.role === "user")?.content ?? "");
  // 一个行为验证"轮"= 以这条 user 消息结尾的请求（轮内后续请求的结尾是 tool 消息）
  const verifyTurns = requests.filter((r) => !r.body.response_format && r.body.messages.at(-1)?.role === "user" && lastUser(r).includes("【行为验证】")).length;
  return { res, root, verifyTurns };
}

const write = (p: string, content: string): Step => ({ tools: [{ name: "write_file", args: { path: p, content } }] });
const run = (command: string): Step => ({ tools: [{ name: "run_command", args: { command } }] });
const DONE = "已修改。\n## 验证\n见上。";

test("验证器只有静态检查（node --check）+ 逻辑改动 → 追加行为验证轮；模型跳过 → unverified，并说明只过了静态检查", async () => {
  const { res, verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), { content: DONE }, { content: "没法测。\nSELFTEST: SKIPPED（演示）" }],
  });
  assert.equal(verifyTurns, 1, "出现了行为验证这一轮");
  assert.equal(res.status, "unverified");
  assert.match(res.warnings.join("\n"), /行为验证没有得出结论[\s\S]*只通过了静态检查/);
});

test("快速通道：改完之后模型自己成功运行了行为性命令（node a.js）并写了验证一节 → selftested，不再开单独的轮", async () => {
  const { res, verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), run("node a.js"), { content: DONE }],
  });
  assert.equal(verifyTurns, 0);
  assert.equal(res.status, "selftested");
  assert.match(res.warnings.join("\n"), /行为性命令/);
});

test("模型改完后只跑了静态检查（node --check）→ 不走快速通道，仍追加行为验证", async () => {
  const { res, verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), run("node --check a.js"), { content: DONE }, { content: "SELFTEST: SKIPPED（演示）" }],
  });
  assert.equal(verifyTurns, 1);
  assert.equal(res.status, "unverified");
});

test("改完又改：改动之前跑过的命令不算（证据在每次写入后清零）", async () => {
  const { res, verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), run("node a.js"), write("a.js", NEW_CODE + "// again\nconsole.log('x');\n"), { content: DONE }, { content: "SELFTEST: SKIPPED（演示）" }],
  });
  assert.equal(verifyTurns, 1, "最后一次写入之后没有再跑过行为性命令");
  assert.equal(res.status, "unverified");
});

test("行为验证轮里写 PASS 但只跑了静态检查 → 不予采信；真的跑了 node a.js → selftested", async () => {
  const fake = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), { content: DONE }, run("node --check a.js"), { content: "SELFTEST: PASS" }],
  });
  assert.equal(fake.res.status, "unverified");
  assert.match(fake.res.warnings.join("\n"), /不予采信/);

  const real = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), { content: DONE }, run("node a.js"), { content: "## 验证\n运行 node a.js 输出 6\nSELFTEST: PASS" }],
  });
  assert.equal(real.res.status, "selftested");
  assert.equal(real.verifyTurns, 1);
});

test("行为验证轮的步数上限是 8（原来 15 步的黑盒自测太贵）", async () => {
  const steps: Step[] = [write("a.js", NEW_CODE), { content: DONE }];
  for (let i = 0; i < 12; i++) steps.push(run(`node a.js`));
  const { res } = await scenario({ verify: "node --check a.js", steps });
  const verifyReqs = requests.filter((r) => !r.body.response_format).slice(2);
  assert.ok(verifyReqs.length <= 8, `行为验证轮最多 8 次模型调用，实际 ${verifyReqs.length}`);
  assert.equal(res.status, "unverified");
});

test("低风险改动（只改文档）+ 静态检查通过 → fixed，不追加行为验证", async () => {
  const { res, verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("README.md", "# demo\n\n更新了说明。\n"), { content: DONE }],
    task: "补充 README 的说明",
  });
  assert.equal(verifyTurns, 0);
  assert.equal(res.status, "fixed");
});

test("行为性验证器通过 → fixed，不追加行为验证；没有任何验证器（逻辑改动）→ 追加", async () => {
  const withBehavioral = await scenario({
    verify: "node a.js",
    steps: [write("a.js", NEW_CODE), { content: DONE }],
  });
  assert.equal(withBehavioral.verifyTurns, 0);
  assert.equal(withBehavioral.res.status, "fixed");

  const none = await scenario({
    steps: [write("a.js", NEW_CODE), { content: DONE }, { content: "SELFTEST: SKIPPED（演示）" }],
  });
  assert.equal(none.verifyTurns, 1);
  assert.equal(none.res.status, "unverified");
});

test("AGENT_SELFTEST=0：不追加行为验证，但只过了静态检查的逻辑改动不能是 fixed", async () => {
  process.env.AGENT_SELFTEST = "0";
  try {
    const { res, verifyTurns } = await scenario({ verify: "node --check a.js", steps: [write("a.js", NEW_CODE), { content: DONE }] });
    assert.equal(verifyTurns, 0);
    assert.equal(res.status, "unverified");
    assert.match(res.warnings.join("\n"), /只通过了静态检查/);
  } finally { delete process.env.AGENT_SELFTEST; }
});

test("评审和验证器并行：评审请求在验证器还在跑的时候就已经发出", async () => {
  const log = path.join(os.tmpdir(), `verification-par-${process.pid}.log`);
  fs.rmSync(log, { force: true });
  const slow = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'s '+Date.now()+'\\n');setTimeout(()=>{fs.appendFileSync(${JSON.stringify(log)},'e '+Date.now()+'\\n');},1500);`;
  criticDelayMs = 1500;   // 评审本身要 1.5 秒：串行的话验证器会被它推迟 1.5 秒才开始
  try {
    const { res } = await scenario({
      verify: "node slow.cjs",
      files: { "slow.cjs": slow },
      steps: [write("a.js", NEW_CODE), { content: DONE }],
    });
    assert.equal(res.status, "fixed");
    assert.equal(criticCalls, 1, "评审跑了一次");
    const lines = fs.readFileSync(log, "utf8").trim().split(/\r?\n/).map((l) => l.split(" "));
    // 验证器跑了两次：修改前的基线 + 修改后的验证。评审应当和第二次同时进行
    const starts = lines.filter((l) => l[0] === "s").map((l) => Number(l[1]));
    const ends = lines.filter((l) => l[0] === "e").map((l) => Number(l[1]));
    const criticAt = requests.find((r) => r.body.response_format)!.at;
    assert.equal(ends.length, 2);
    assert.ok(criticAt > ends[0], "评审在基线之后、也就是改完之后才发出");
    assert.ok(criticAt < ends[1] - 300, `评审请求发出时验证器还在跑：评审=${criticAt} 验证结束=${ends[1]}`);
    assert.ok(starts[1] < criticAt + 1000, `验证器没有等评审：评审发出=${criticAt} 验证器开始=${starts[1]}（串行的话至少晚 1500ms）`);
  } finally { criticDelayMs = 0; fs.rmSync(log, { force: true }); }
});

test("验证失败时评审的结论被丢弃，流程照常走失败分支，不抛未处理异常", async () => {
  const { res } = await scenario({
    verify: "node bad.cjs",
    files: { "bad.cjs": "console.log('boom'); process.exit(1);\n" },
    steps: [write("a.js", NEW_CODE), { content: DONE }],
  });
  assert.equal(res.status, "failed");
  assert.equal(res.rolledBack, true);
});

test("预计会进入行为验证时不开评审（那一轮有真实运行的证据，评审只是多等一次模型调用）", async () => {
  const { verifyTurns } = await scenario({
    verify: "node --check a.js",
    steps: [write("a.js", NEW_CODE), { content: DONE }, { content: "SELFTEST: SKIPPED（演示）" }],
  });
  assert.equal(verifyTurns, 1);
  assert.equal(criticCalls, 0);
});
