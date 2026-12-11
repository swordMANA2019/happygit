import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { startServer, type UiServer } from "../src/server.js";
import { emitTrace } from "../src/trace.js";

/**
 * 前端把 trace 事件渲染成"过程"时间线时，thought 的标签默认是"思考"。
 * 但"正在调用模型…已等待 20s"、"LLM 请求失败，1.2s 后重试 1/4…"这类是**运行状态**，
 * 不是模型在想什么——归到"思考"下面会让人误以为 agent 在正常干活。
 *
 * 这里验证页面 DOM 层：带 name 的 thought 渲染成该 name，不带的仍是"思考"。
 * 用真实浏览器（本机有 Edge / Chrome 才跑），因为要验证的是 app.js 执行后的 DOM。
 */

const SHOT = path.resolve("skills/frontend-debug/shot.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-thought-label-"));
const servers: UiServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const runShot = (args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [SHOT, ...args], { timeout: 60_000, maxBuffer: 5 * 1024 * 1024 }, (e: any, out, err) =>
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out), err: String(err) }));
  });

test("页面 DOM：带 name 的 thought 显示成该标签（状态），不带 name 的仍显示「思考」", async (t) => {
  const probe = await runShot(["x", "--dry-run"]);
  if (probe.code !== 0 || !JSON.parse(probe.out).browser) { t.skip("本机没有可用的浏览器"); return; }

  const ui = await startServer({
    cwd: tmp,
    dataDir: null,
    captureConsole: false,
    exec: async () => {
      // 运行状态：调用中 / 失败重试（带 name）
      emitTrace({ kind: "thought", step: 1, id: "st1", text: "正在调用模型…已等待 10s", name: "状态", append: false, done: false });
      emitTrace({ kind: "thought", step: 1, id: "st1", text: "LLM 请求失败，1.2s 后重试 1/4…", name: "状态", append: false, done: false });
      emitTrace({ kind: "thought", step: 1, id: "st1", text: "", name: "状态", done: true });
      // 模型真正的思考：不带 name
      emitTrace({ kind: "thought", step: 2, text: "我先看看目录结构" });
      return "handled";
    },
  });
  servers.push(ui);

  // 页面加载后自己连 /events；先触发一轮执行，让事件进回放缓冲，再让浏览器渲染
  const url = `http://127.0.0.1:${ui.port}/?t=${ui.token}`;
  const res = await fetch(`http://127.0.0.1:${ui.port}/api/input`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `ma=${ui.token}`, origin: `http://127.0.0.1:${ui.port}` },
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(res.status, 202, "触发执行成功");

  // 等执行结束（busy=false），再让浏览器加载页面读回放缓冲
  await new Promise((r) => setTimeout(r, 800));

  // 全量并发跑测试时机器负载高，页面可能还没渲染完就导出 DOM（拿到空壳）。
  // 轮询重试，直到 DOM 里出现目标内容或超时。
  let dom = { code: 1, out: "", err: "" };
  for (let i = 0; i < 5; i++) {
    dom = await runShot([url, "--dom", "--wait", "2500"]);
    if (dom.code === 0 && /class="lbl"/.test(dom.out)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(dom.code, 0, dom.err);

  // 关键断言：状态类 thought 的标签是"状态"，不是"思考"
  assert.match(dom.out, /class="lbl">状态</, `应渲染出「状态」标签，实际 DOM：${dom.out.slice(0, 2000)}`);
  assert.match(dom.out, /正在调用模型…已等待 10s/);
  assert.match(dom.out, /LLM 请求失败，1\.2s 后重试 1\/4…/);
  // 真正的思考仍然是"思考"
  assert.match(dom.out, /class="lbl">思考</, "模型真正的思考仍显示「思考」");
  assert.match(dom.out, /我先看看目录结构/);
});
