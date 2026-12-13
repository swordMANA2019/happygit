import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";

/**
 * BackgroundCompactor（native/memory.ts）：回合结束后在后台预摘要，回合开始时套用。
 *
 * 这里测的是"省掉不必要的等待"的三条行为（假模型服务应答摘要请求，所以走的是真实 summarize 路径）：
 *   1. 后台结果成功套用后，settle 不再跑一次 planCompaction + 现场摘要；
 *   2. 后台 job 做完后结果保留，settle 能取用；取用后才释放占位；
 *   3. 后台结果因历史被换掉而失效、且当前历史已不超预算时，settle 不再现场摘要。
 * 另外确认 schedule 返回时 job 已经就位（同步规划建 job，之后任何一次 cancel 都能看到它）。
 */

let port = 0;
let requests = 0;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    requests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "s", object: "chat.completion", created: 0, model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "模型写的摘要" }, finish_reason: "stop" }],
    }));
  });
});
before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r())); port = (server.address() as AddressInfo).port; });
after(() => { server.close(); });

const url = (p: string) => pathToFileURL(path.resolve(p)).href;

/** 在子进程里跑一段脚本（config 在 import 时读环境变量，必须先在 env 里设好） */
function runInChild(script: string): Promise<string> {
  const env = {
    ...process.env,
    OPENAI_API_KEY: "test",
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    AGENT_CONTEXT_CHARS: "2000",     // 很小的预算：几条消息就超线
    AGENT_BG_COMPACT: "1",
  };
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env }, (err, stdout, stderr) => {
      const line = String(stdout).split("\n").find((l) => l.startsWith("RESULT:"));
      if (!line) return reject(new Error(`no result\n${err?.message ?? ""}\n${stderr}`));
      resolve(line.slice("RESULT:".length));
    });
  });
}

/** 一段"历史偏长"的对话：3 个真实回合，每回合带一条长 assistant 回复 */
const HISTORY = `
  const pad = "x".repeat(1500);
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "第一轮" }, { role: "assistant", content: "好 " + pad },
    { role: "user", content: "第二轮" }, { role: "assistant", content: "好 " + pad },
    { role: "user", content: "第三轮" }, { role: "assistant", content: "好 " + pad },
  ];
  const isSummary = (m) => typeof m.content === "string" && m.content.startsWith("[此前对话的摘要");
`;

test("settle：后台结果成功套用后不再现场摘要（只发一轮请求）", async () => {
  const before = requests;
  const out = await runInChild(`
    const { BackgroundCompactor } = await import(${JSON.stringify(url("src/native/memory.ts"))});
    ${HISTORY}
    const c = new BackgroundCompactor();
    c.schedule(messages, "m");
    const syncJob = c.job !== null;                    // 同步建 job：返回时已就位
    await new Promise((r) => setTimeout(r, 400));
    const jobKept = c.job !== null;                    // 结果保留，等 settle 取用
    const applied = await c.settle(messages, "m");
    const jobCleared = c.job === null;                 // 取用后释放占位
    console.log("RESULT:" + JSON.stringify({ syncJob, jobKept, applied, jobCleared, summaryAt1: isSummary(messages[1]) }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.syncJob, true, "schedule 返回时 job 已就位（同步建 job，cancel 不会漏）");
  assert.equal(r.jobKept, true, "后台结果保留给 settle 取用");
  assert.equal(r.applied, true, "后台结果被套用");
  assert.equal(r.jobCleared, true, "取用后释放占位");
  assert.equal(r.summaryAt1, true, "messages[1] 已变成摘要");
  assert.equal(requests - before, 1, "只发了一轮摘要请求（settle 没有重复摘要）");
});

test("settle：后台结果失效但历史已不超预算时，不再现场摘要", async () => {
  const before = requests;
  const out = await runInChild(`
    const { BackgroundCompactor } = await import(${JSON.stringify(url("src/native/memory.ts"))});
    ${HISTORY}
    const c = new BackgroundCompactor();
    c.schedule(messages, "m");
    await new Promise((r) => setTimeout(r, 400));
    // 模拟 /clear 之后又塞回一小段历史：引用全变（快照校验必失败），但总量远低于预算
    const small = [
      { role: "system", content: "sys" },
      { role: "user", content: "新的一轮" }, { role: "assistant", content: "好" },
      { role: "user", content: "再来" }, { role: "assistant", content: "好" },
      { role: "user", content: "继续" }, { role: "assistant", content: "好" },
    ];
    const applied = await c.settle(small, "m");
    console.log("RESULT:" + JSON.stringify({ applied, summaryAt1: isSummary(small[1]) }));
  `);
  const r = JSON.parse(out);
  assert.equal(r.applied, false, "快照校验失败，没有套用");
  assert.equal(r.summaryAt1, false, "历史没有被改写");
  assert.equal(requests - before, 1, "只有后台那一轮请求，settle 没有因为校验失败再发一轮");
});
