import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "../src/commands.js";
import { Session } from "../src/session.js";
import { uiContext } from "../src/trace.js";
import { wantsUpfrontBaseline } from "../src/engine.js";

/**
 * 只剩两种模式：默认 Agent 和 /ask（只读）。
 * /fix /edit 并入默认模式，/diag 变成内置技能；旧命令仍然能用，只是提示一次。
 * 基线验证的时机由任务描述自动决定（wantsUpfrontBaseline），不再需要用户选 /fix。
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-modes-"));

const result = (answer: string) => ({
  status: "no_change", attempts: 1, log: "", changedFiles: [], produced: [], rolledBack: false, warnings: [], answer, workspace: {}, elapsedMs: 0,
});

/** 只记录 handle() 调了什么：ask / fix 各被怎么调用 */
function stub() {
  const calls = { ask: [] as unknown[][], fix: [] as unknown[][] };
  const ses = {
    cwd: tmp, sessionId: "t",
    ask: async (...a: unknown[]) => { calls.ask.push(a); return { status: "done", text: "A" }; },
    fix: async (...a: unknown[]) => { calls.fix.push(a); return result("B"); },
  } as unknown as Session;
  return { ses, calls };
}

async function run(input: string) {
  const s = stub();
  const said: string[] = [];
  await uiContext.run({ say: (t) => said.push(t), trace: () => {}, debug: () => {} }, () => handle(s.ses, input));
  return { ...s, said: said.join("\n") };
}

test("modes: plain text goes to the agent with no options (the baseline timing is decided inside the engine)", async () => {
  const r = await run("解释一下 session.ts");
  assert.deepEqual(r.calls.fix, [["解释一下 session.ts"]]);
  assert.equal(r.calls.ask.length, 0);
  assert.doesNotMatch(r.said, /已并入默认模式/, "no notice for normal input");
});

test("modes: /ask is read-only and the only prefix that changes the route", async () => {
  const r = await run("/ask 这个项目怎么启动？");
  assert.deepEqual(r.calls.ask, [["这个项目怎么启动？"]]);
  assert.equal(r.calls.fix.length, 0);
  assert.match(r.said, /助手> A/);
});

test("modes: /fix and /edit are folded into the default mode, with a one-line notice", async () => {
  for (const cmd of ["fix", "edit"]) {
    const r = await run(`/${cmd} 登录页报错`);
    assert.deepEqual(r.calls.fix, [["登录页报错"]], `/${cmd}: prefix stripped, plain agent turn`);
    assert.equal(r.calls.ask.length, 0);
    assert.match(r.said, new RegExp(`\\[提示\\] /${cmd} 已并入默认模式`));
  }
});

test("modes: /diag becomes the built-in diagnose skill", async () => {
  const r = await run("/diag src 目录");
  assert.deepEqual(r.calls.fix, [["请使用 diagnose 技能做只读诊断：src 目录"]]);
  assert.match(r.said, /\/diag 已改为内置技能/);
  assert.ok(fs.existsSync(path.join(root, "skills", "diagnose", "SKILL.md")), "the skill exists");
});

test("modes: the old diagnose pipeline is gone", () => {
  assert.ok(!fs.existsSync(path.join(root, "src", "diagnose.ts")));
  assert.equal(typeof (Session.prototype as any).diagnose, "undefined");
  const cmds = fs.readFileSync(path.join(root, "src", "commands.ts"), "utf8");
  assert.doesNotMatch(cmds, /askWhichToFix|pickIssues|requireConfirm|deferBaseline/);
  const eng = fs.readFileSync(path.join(root, "src", "engine.ts"), "utf8");
  assert.doesNotMatch(eng, /requireConfirm|deferBaseline/);
});

test("wantsUpfrontBaseline: tasks that describe a failure run the verifiers first; questions and plain changes do not", () => {
  for (const t of [
    "登录页报错了，帮我看看", "测试失败，修一下", "程序崩溃", "build is broken", "the tests fail on CI",
    "TypeError: x is not a function", "uncaught exception in worker", "接口没反应", "feature not working",
  ]) assert.equal(wantsUpfrontBaseline(t), true, t);
  for (const t of ["解释一下 session.ts", "把 foo 重命名为 bar", "add a README section", "这个项目怎么启动？", "总结 src/native 的结构"]) {
    assert.equal(wantsUpfrontBaseline(t), false, t);
  }
});
