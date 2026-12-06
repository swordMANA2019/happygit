import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { discoverSkills, loadSkillText } from "../src/skills.js";

/**
 * 内置技能 frontend-debug + 它的取证脚本 shot.mjs：
 *   - 技能能被发现、正文里的 {skill_dir} 被替换成真实路径；
 *   - shot.mjs 的参数解析（--dry-run，不启动浏览器）；
 *   - 本机有 Edge / Chrome 时端到端：页面里的 JS 真的执行了，--dom 能看到 JS 生成的内容，截图文件非空。
 */

const SHOT = path.resolve("skills/frontend-debug/shot.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frontend-debug-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const runShot = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [SHOT, ...args], { env: { ...process.env, ...env }, timeout: 60_000, maxBuffer: 5 * 1024 * 1024 }, (e: any, out, err) =>
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out), err: String(err) }));
  });

test("内置技能 frontend-debug：能被发现，描述写明用途；use_skill 的正文里脚本路径已替换成真实路径并带引号", async () => {
  const skills = await discoverSkills(tmp);
  const s = skills.find((x) => x.name === "frontend-debug");
  assert.ok(s && s.source === "builtin");
  assert.match(s!.description, /按钮没反应|样式不对/);
  const { text } = await loadSkillText(skills, "frontend-debug");
  assert.ok(!text.includes("{skill_dir}"), "占位符已替换");
  assert.ok(text.includes(`node "${s!.dir}/shot.mjs"`), "路径带引号（目录名可能含空格）");
  assert.match(text, /shot\.mjs/);                       // 目录内文件清单里也有脚本
  assert.match(text, /symbols=true/);
  assert.match(text, /include: "\*\.js"/);
});

test("shot.mjs --dry-run：本地文件转成 file:// URL；截图 / --dom 两种参数；没有目标时报用法（退出码 2）", async () => {
  const fake = path.join(tmp, "fake-browser.exe");
  fs.writeFileSync(fake, "");
  const html = path.join(tmp, "page.html");
  fs.writeFileSync(html, "<p>hi</p>");

  const shot = await runShot([html, "--out", path.join(tmp, "o.png"), "--width", "400", "--height", "700", "--wait", "1234", "--dry-run"], { BROWSER_PATH: fake });
  assert.equal(shot.code, 0, shot.err);
  const j = JSON.parse(shot.out);
  assert.equal(j.browser, fake);
  assert.ok(j.args.includes("--headless") && j.args.includes("--window-size=400,700") && j.args.includes("--timeout=1234"));
  assert.ok(j.args.includes(`--screenshot=${path.join(tmp, "o.png")}`));
  assert.ok(j.args.some((a: string) => /^file:\/\/\//.test(a) && a.endsWith("page.html")));

  const dom = JSON.parse((await runShot(["http://127.0.0.1:9/x", "--dom", "--dry-run"], { BROWSER_PATH: fake })).out);
  assert.ok(dom.args.includes("--dump-dom") && !dom.args.some((a: string) => a.startsWith("--screenshot")));
  assert.ok(dom.args.includes("http://127.0.0.1:9/x"), "http 地址原样传给浏览器");
  assert.equal(dom.out, null);

  const none = await runShot([]);
  assert.equal(none.code, 2);
  assert.match(none.err, /用法/);
});

test("shot.mjs 端到端（本机有 Edge / Chrome 才跑）：页面由本地服务提供，JS 执行后的 DOM 能导出，截图文件非空", async (t) => {
  const probe = await runShot(["x", "--dry-run"]);
  if (probe.code !== 0 || !JSON.parse(probe.out).browser) { t.skip("本机没有可用的浏览器"); return; }

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><meta charset="utf-8"><body style="background:#fde"><h1 id="t">初始</h1><script>document.getElementById("t").textContent = "由JS生成-" + (6*7);</script></body>');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const dom = await runShot([url, "--dom", "--wait", "1500"]);
    assert.equal(dom.code, 0, dom.err);
    assert.match(dom.out, /由JS生成-42/, "导出的是脚本执行之后的 DOM，不是源码");
    assert.doesNotMatch(dom.out, /初始/);

    const png = path.join(tmp, "e2e", "shot.png");
    const shot = await runShot([url, "--out", png, "--wait", "1500"]);
    assert.equal(shot.code, 0, shot.err);
    assert.ok(fs.statSync(png).size > 500, "截图文件非空");
    assert.deepEqual([...fs.readFileSync(png).subarray(1, 4)], [0x50, 0x4e, 0x47], "是 PNG");
  } finally { server.close(); }
});
