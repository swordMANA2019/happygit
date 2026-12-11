/**
 * 页面 DOM 层测试：diffsummary 事件在真实浏览器里渲染成可点击展开的 <details>/<summary>。
 *
 * 为什么需要这一层：test/web-server.test.ts 只验证了事件 JSON（files[].html 里有什么），
 * 但"每行可点击展开"是 app.js 的 DOM 行为——只有真的把 app.js 跑起来、把事件喂进去、
 * 再看渲染出的 DOM，才能证明 summary 行存在、caret 存在、正文被塞进 .ds-body。
 *
 * 做法：起真实 server 提供 /app.js 与 /style.css，构造一个自包含测试页，
 * 用桩 EventSource 在页面加载时投递 diffsummary 事件，再用 Chrome --dump-dom 导出渲染结果。
 * 本机没有 Chrome/Chromium 时整组跳过（不假装验证过）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/server.js";
import type { UiServer } from "../src/server.js";
import { buildFileDiff, summaryRows } from "../src/ui/diffview.js";
import type { FileChange } from "../src/workspace.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

/** 找一个可用的 Chromium 系浏览器；找不到返回 null（测试跳过） */
function findBrowser(): string | null {
  const env = process.env.BROWSER_PATH;
  if (env && fs.existsSync(env)) return env;
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

const browser = findBrowser();

/** 用 --dump-dom 加载一个本地 html 文件，返回浏览器执行完 JS 后的 DOM 文本 */
function dumpDom(file: string, waitMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ds-dom-"));
    const child = spawn(
      browser!,
      [
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        `--user-data-dir=${profile}`,
        "--window-size=1280,800",
        `--timeout=${waitMs}`,
        "--dump-dom",
        `file://${file}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const hard = setTimeout(() => child.kill(), waitMs + 20000);
    child.on("exit", (code) => {
      clearTimeout(hard);
      fs.rmSync(profile, { recursive: true, force: true });
      if (!out.trim()) reject(new Error(`浏览器没有输出 DOM（退出码 ${code}）：${err.slice(-400)}`));
      else resolve(out);
    });
  });
}

function change(rel: string, kind: FileChange["kind"], before: string | null, after: string | null): FileChange {
  return { rel, abs: `/tmp/${rel}`, kind, before, after, binary: false };
}

/** 起 server，把 app.js / style.css 的内容读出来，拼一个自包含测试页 */
async function renderPage(events: unknown[]): Promise<string> {
  const ui: UiServer = await startServer({ cwd: root, dataDir: null });
  try {
    const appJs = fs.readFileSync(path.join(root, "src/ui/web/app.js"), "utf8");
    const css = fs.readFileSync(path.join(root, "src/ui/web/style.css"), "utf8");
    const html = fs.readFileSync(path.join(root, "src/ui/web/index.html"), "utf8");

    // 用真实 index.html 的骨架（app.js 依赖其中一堆元素 id），但把外链资源换成内联，
    // 并把 <script src="/app.js"> 换成「桩 EventSource + 内联 app.js」。
    const stub = `
<script>
(function () {
  var EVENTS = ${JSON.stringify(events)};
  // 桩 EventSource：构造时就把事件排队，等 app.js 注册好 onmessage 后逐个投递。
  window.EventSource = function (url) {
    var self = this;
    this.url = url;
    this.readyState = 0;
    this.onopen = null;
    this.onerror = null;
    this.onmessage = null;
    this._listeners = {};
    this.addEventListener = function (t, fn) { (self._listeners[t] = self._listeners[t] || []).push(fn); };
    this.removeEventListener = function () {};
    this.close = function () { self.readyState = 2; };
    setTimeout(function () {
      self.readyState = 1;
      if (self.onopen) self.onopen({});
      // 先发 reset（app.js 用它清空视图），再发业务事件
      (self._listeners["reset"] || []).forEach(function (fn) { fn({}); });
      EVENTS.forEach(function (ev) {
        if (self.onmessage) self.onmessage({ data: JSON.stringify(ev) });
      });
    }, 0);
  };
  // app.js 用 requestAnimationFrame 批量渲染；headless 下 rAF 不一定被调度，
  // 换成 setTimeout 保证 --dump-dom 之前一定跑完。
  window.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };
})();
</script>`;

    const page = html
      .replace(/<link rel="stylesheet" href="\/style\.css">/, `<style>${css}</style>`)
      .replace(/<script src="\/app\.js"><\/script>/, `${stub}\n<script>${appJs}</script>`)
      // 图标走网络会拖慢/报错，直接去掉
      .replace(/<link rel="icon"[^>]*>/g, "")
      .replace(/<link rel="apple-touch-icon"[^>]*>/g, "")
      .replace(/<img class="logo"[^>]*>/g, "");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-page-"));
    const file = path.join(dir, "page.html");
    fs.writeFileSync(file, page);
    try {
      return await dumpDom(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await ui.close();
  }
}

/** 从 DOM 文本里数某个 class 出现次数（够用即可，不引 DOM 解析库） */
function count(dom: string, re: RegExp): number {
  return (dom.match(re) || []).length;
}

/**
 * 只取聊天流渲染区（<main id="log"> 内部）。
 * 测试页把 app.js 源码和事件 JSON 内联进了 <script>，整页 dump 会把这些字面量也算进去，
 * 所以凡是"页面上真的渲染出了什么"的断言都必须限定在这个区域里。
 */
function logOf(dom: string): string {
  const m = dom.match(/<main id="log"[^>]*>([\s\S]*?)<\/main>/);
  assert.ok(m, "页面里应当有 <main id=\"log\"> 渲染区");
  return m[1];
}

const skip = browser ? false : "本机没有 Chrome/Chromium，页面 DOM 未验证";

test("页面 DOM：diffsummary 渲染出每个文件一个 <details class=\"ds-file\">，summary 行可点击", { skip }, async () => {
  const diffs = [
    buildFileDiff(change("src/a.ts", "modified", "const a = 1;\n", "const a = 2;\n")),
    buildFileDiff(change("src/b.ts", "added", null, "export const b = 1;\n")),
  ];
  const rows = summaryRows(diffs);
  const dom = await renderPage([{ t: "diffsummary", chat: "c1", files: rows }]);

  // 卡片与头部
  assert.match(dom, /class="card diff-summary"/);
  assert.match(dom, /class="ds-head"/);
  assert.match(dom, /变更摘要：2 个文件/);

  // 每个文件一个 details.ds-file，且每个 details 里都有一个 summary（这就是"可点击的那一行"）
  assert.equal(count(dom, /<details class="ds-file"/g), 2, "两个文件应渲染出两个 details.ds-file");
  assert.equal(count(dom, /<summary>/g), 2, "每个 details 都要有 summary 行");

  // summary 行里的组成部分：序号、A/D/M 标签、路径、±统计、caret
  assert.match(dom, /class="ds-idx">1\./);
  assert.match(dom, /class="ds-idx">2\./);
  assert.match(dom, /ds-kind ds-kind-modified">M</);
  assert.match(dom, /ds-kind ds-kind-added">A</);
  assert.match(dom, /class="ds-path">src\/a\.ts</);
  assert.match(dom, /class="ds-path">src\/b\.ts</);
  assert.match(dom, /class="ds-stat-inline"/);
  assert.equal(count(dom, /class="ds-caret"/g), 2, "每个 summary 都要有 caret");

  // 正文容器：diff 行被塞进 .ds-body（innerHTML 注入）
  assert.equal(count(dom, /class="ds-body"/g), 2, "每个文件一个 .ds-body");
  assert.match(dom, /<div class="ds-body"><div class="hunk">/);
  assert.match(dom, /<tr class="del">/);
  assert.match(dom, /<tr class="add">/);

  // 底部提示说明"点击文件名展开/折叠"
  assert.match(dom, /class="ds-foot"/);
  assert.match(dom, /点击文件名展开\/折叠 diff/);
});

test("页面 DOM：多个文件时默认全部折叠（details 不带 open），正文仍在 DOM 里", { skip }, async () => {
  const diffs = [
    buildFileDiff(change("a.ts", "modified", "x\n", "y\n")),
    buildFileDiff(change("b.ts", "modified", "p\n", "q\n")),
  ];
  const dom = await renderPage([{ t: "diffsummary", chat: "c1", files: summaryRows(diffs) }]);

  // 折叠态：<details class="ds-file"> 后面不跟 open
  assert.equal(count(dom, /<details class="ds-file" open/g), 0, "多文件时不应默认展开");
  // 但正文已经渲染进 DOM（点击 summary 时浏览器原生展开，无需再请求）
  assert.equal(count(dom, /class="ds-body"/g), 2);
});

test("页面 DOM：单个文件也保持折叠，点击 summary 才展开（diffsummary 分支不预设 open）", { skip }, async () => {
  const diffs = [buildFileDiff(change("only.ts", "modified", "const v = 1;\n", "const v = 2;\n"))];
  const dom = await renderPage([{ t: "diffsummary", chat: "c1", files: summaryRows(diffs) }]);

  // 聊天流里的摘要卡片一律折叠：展开与否交给用户点击 summary（浏览器原生行为）
  assert.equal(count(dom, /<details class="ds-file" open/g), 0, "聊天流里的摘要不应预设展开");
  // 但 diff 行已经渲染进 DOM，点击后立即可见，无需再请求
  assert.match(dom, /<tr class="del">/);
  assert.match(dom, /<tr class="add">/);
});

test("页面 DOM：二进制文件没有 diff 行，正文退化成 .note 提示", { skip }, async () => {
  const bin: FileChange = { rel: "logo.png", abs: "/tmp/logo.png", kind: "modified", before: null, after: null, binary: true };
  const dom = await renderPage([{ t: "diffsummary", chat: "c1", files: summaryRows([buildFileDiff(bin)]) }]);

  assert.match(dom, /class="ds-path">logo\.png</);
  assert.match(dom, /<div class="ds-body"><div class="note">/);
  assert.equal(count(dom, /<tr class="add">/g), 0, "二进制文件不应有 diff 行");
});

test("页面 DOM：恶意文件名/内容被转义，不会在页面里变成真标签", { skip }, async () => {
  const evil = change("<img src=x onerror=alert(1)>.ts", "modified", "a\n", "<script>alert(1)</script>\n");
  const dom = await renderPage([{ t: "diffsummary", chat: "c1", files: summaryRows([buildFileDiff(evil)]) }]);
  const log = logOf(dom);

  // 路径以文本形式出现（转义后），不能变成真的 <img> 标签
  assert.match(log, /&lt;img src=x onerror=alert\(1\)&gt;\.ts/);
  assert.equal(count(log, /<img src=x/g), 0, "路径里的 <img> 不能变成真标签");
  // 代码内容里的 <script> 也必须被转义
  assert.equal(count(log, /<script>alert\(1\)<\/script>/g), 0, "代码内容里的 <script> 不能变成真标签");
  assert.match(log, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
