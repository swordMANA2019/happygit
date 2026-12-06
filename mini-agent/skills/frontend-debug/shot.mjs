#!/usr/bin/env node
// 无头浏览器截图 / 导出 DOM。用法：
//   node shot.mjs <url 或 本地 html 文件> [--out 路径.png] [--dom] [--width 1280] [--height 800] [--wait 2000] [--dry-run]
// 找浏览器的顺序：环境变量 BROWSER_PATH → Edge / Chrome / Chromium 的常见安装位置 → PATH 里的同名命令。
// 退出码：0 成功；2 没找到浏览器 / 参数错误；3 浏览器运行失败或超时。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const target = args.find((a, i) => !a.startsWith("--") && !["--out", "--width", "--height", "--wait"].includes(args[i - 1]));

if (!target) {
  console.error("用法：node shot.mjs <url 或 html 文件> [--out x.png] [--dom] [--width 1280] [--height 800] [--wait 2000] [--dry-run]");
  process.exit(2);
}

function findBrowser() {
  const env = process.env.BROWSER_PATH;
  if (env && fs.existsSync(env)) return env;
  const pf = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["LOCALAPPDATA"]].filter(Boolean);
  const candidates = [
    ...pf.flatMap((b) => [`${b}\\Microsoft\\Edge\\Application\\msedge.exe`, `${b}\\Google\\Chrome\\Application\\chrome.exe`]),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/snap/bin/chromium",
  ];
  const hit = candidates.find((c) => fs.existsSync(c));
  if (hit) return hit;
  for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge", "msedge", "chrome"]) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      for (const ext of process.platform === "win32" ? [".exe", ".cmd"] : [""]) {
        const p = path.join(dir, name + ext);
        if (dir && fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

const url = /^[a-z]+:\/\//i.test(target) ? target : pathToFileURL(path.resolve(target)).href;
const width = Number(opt("width", 1280)), height = Number(opt("height", 800)), waitMs = Number(opt("wait", 2000));
const out = path.resolve(opt("out", ".agent/scratch/shot.png"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "shot-profile-"));
const browser = findBrowser();

const chromeArgs = [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
  `--user-data-dir=${profile}`, `--window-size=${width},${height}`, `--timeout=${waitMs}`,
  ...(flag("dom") ? ["--dump-dom"] : [`--screenshot=${out}`]),
  url,
];

if (flag("dry-run")) {
  console.log(JSON.stringify({ browser, args: chromeArgs, out: flag("dom") ? null : out }));
  fs.rmSync(profile, { recursive: true, force: true });
  process.exit(browser ? 0 : 2);
}
if (!browser) {
  fs.rmSync(profile, { recursive: true, force: true });
  console.error("没找到 Edge / Chrome / Chromium。设置环境变量 BROWSER_PATH 指向浏览器可执行文件，或如实告诉用户\"界面效果未验证\"。");
  process.exit(2);
}
if (!flag("dom")) fs.mkdirSync(path.dirname(out), { recursive: true });

// 必须用异步 spawn：同步调用会阻塞同进程里的本地服务器（页面就是它提供的），浏览器会一直等不到响应
const child = spawn(browser, chromeArgs, { stdio: ["ignore", "pipe", "pipe"] });
let stdout = "", stderr = "";
child.stdout.on("data", (d) => { stdout += d; });
child.stderr.on("data", (d) => { stderr += d; });
const hardLimit = setTimeout(() => child.kill(), waitMs + 25000);
child.on("exit", (code) => {
  clearTimeout(hardLimit);
  fs.rmSync(profile, { recursive: true, force: true });
  if (flag("dom")) {
    if (!stdout.trim()) { console.error(`浏览器没有输出 DOM（退出码 ${code}）\n${stderr.slice(-500)}`); process.exit(3); }
    process.stdout.write(stdout);
    process.exit(0);
  }
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
    console.error(`截图失败（退出码 ${code}）\n${stderr.slice(-500)}`);
    process.exit(3);
  }
  console.log(`截图已保存：${out}（${fs.statSync(out).size} 字节）。用 view_image 查看。`);
  process.exit(0);
});
