import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { ledgerBlock, revertedNote, LEDGER_HEADER } from "../src/native/ledger.js";
import { editFact, writeFact, deleteFact } from "../src/tools/util.js";

/**
 * 变更清单（native/ledger.ts）：整理历史时，由代码统计被压缩的对话里改过哪些文件，附在摘要后面。
 * 前半部分直接测 ledgerBlock；最后两条在子进程里跑真实的 compactConversation（假模型服务），
 * 因为开关 AGENT_CHANGE_LEDGER 在模块加载时读取。
 */

let n = 0;
/** 一次工具调用 + 它的结果（结果文本用真实的事实生成函数，和 fs.ts 一致） */
const tool = (name: string, result: string) => {
  const id = `c${++n}`;
  return [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: result },
  ] as any[];
};
const note = (text: string) => ({ role: "user", content: `[系统通知] ${text}` }) as any;
const linesOf = (block: string) => block.split("\n").filter((l) => l.startsWith("- "));

test("清单：同一文件的多次编辑合并成一行；整体写入、删除各有说明；顺序 = 最后一次改动的先后", () => {
  const block = ledgerBlock([
    { role: "user", content: "改一下" },
    ...tool("edit_file", editFact("src/a.ts", 10, 2, 3, 100)),
    ...tool("write_file", `${writeFact("src/new.ts", 40)}\n结构索引：\n  L1: export function f()`),
    ...tool("edit_file", `${editFact("src/a.ts", 50, 4, 0, 96)}\n47: x`),
    ...tool("delete_file", deleteFact("old.txt")),
  ]);
  assert.ok(block.startsWith(`\n\n${LEDGER_HEADER}\n`));
  assert.deepEqual(linesOf(block), [
    "- src/new.ts：整体写入（共 40 行）",
    "- src/a.ts：编辑 2 次（+3/−6 行，最近 L50（删除））",
    "- old.txt：已删除",
  ]);
});

test("清单：失败的编辑、其它工具输出里碰巧出现的\"已删除 …\"都不算；没有改动就返回空串", () => {
  assert.equal(ledgerBlock([
    { role: "user", content: "看看" },
    ...tool("edit_file", "未找到匹配文本，请先 read_file 获取最新内容"),
    ...tool("run_command", "已删除 build/ 下的缓存"),
    ...tool("read_file", "1: 已写入 x（共 3 行）"),
  ]), "");
});

test("清单：/undo 或失败回滚之后，之前的改动作废、标为被撤销；之后再改的重新累计", () => {
  const block = ledgerBlock([
    ...tool("edit_file", editFact("a.ts", 5, 1, 2, 30)),
    ...tool("edit_file", editFact("b.ts", 1, 1, 1, 10)),
    note(revertedNote("用户执行了 /undo", ["a.ts", "b.ts"])),
    { role: "assistant", content: "收到，我会以此为准。" },
    ...tool("edit_file", editFact("a.ts", 8, 1, 1, 29)),
    note(revertedNote("上一个任务失败，我对文件的所有改动已被回滚", ["c.ts"])),
  ]);
  assert.deepEqual(linesOf(block), [
    "- b.ts：被回滚/撤销过（回到了改动前的内容）",
    "- a.ts：被回滚/撤销过（回到了改动前的内容）；编辑 1 次（+1/−1 行，最近 L8-L8）",
    "- c.ts：被回滚/撤销过（回到了改动前的内容）",
  ]);
  assert.equal(revertedNote("上一个任务失败", []), "上一个任务失败。", "没有文件时不留空列表");
});

test("清单：再次压缩时带入上一份清单（取摘要里最后一份，模型照抄的清单和撤销通知都不算），新条目接在后面", () => {
  const previous = {
    role: "user",
    content: `[此前对话的摘要（较早的 9 条消息已压缩）]\n模型写的摘要，照抄了：${revertedNote("用户执行了 /undo", ["x.ts"])}\n` +
      `${LEDGER_HEADER}\n- stale.ts：模型抄的\n\n` +
      `${LEDGER_HEADER}\n- x.ts：编辑 1 次（+1/−1 行，最近 L3-L3）\n- y.ts：已删除`,
  } as any;
  const block = ledgerBlock([previous, { role: "assistant", content: "已了解" }, ...tool("write_file", writeFact("z.ts", 5))]);
  assert.deepEqual(linesOf(block), ["- x.ts：编辑 1 次（+1/−1 行，最近 L3-L3）", "- y.ts：已删除", "- z.ts：整体写入（共 5 行）"]);
});

test("清单：最多 30 条，超出时丢最早的并说明", () => {
  const older = Array.from({ length: 35 }, (_, i) => tool("write_file", writeFact(`f${i}.ts`, 1))).flat();
  const block = ledgerBlock(older);
  const lines = linesOf(block);
  assert.equal(lines.length, 30);
  assert.equal(lines[0], "- f5.ts：整体写入（共 1 行）");
  assert.match(block, /（更早的 5 条已省略）\n- f5\.ts/);
});

/* ---------------- 接进摘要压缩：开 / 关 ---------------- */

let port = 0;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "s", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "模型写的摘要" }, finish_reason: "stop" }] }));
  });
});
before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r())); port = (server.address() as AddressInfo).port; });
after(() => { server.close(); });

/** 在子进程里压缩一段改过文件的历史，返回压缩后第一条消息（摘要）的内容 */
function compactInChild(ledgerEnv: string | undefined): Promise<string> {
  const url = (p: string) => pathToFileURL(path.resolve(p)).href;
  const script = `
    const { compactConversation } = await import(${JSON.stringify(url("src/native/memory.ts"))});
    const { editFact } = await import(${JSON.stringify(url("src/tools/util.ts"))});
    const pad = "x".repeat(1500);
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "第一轮：改 a.ts" },
      { role: "assistant", content: null, tool_calls: [{ id: "e1", type: "function", function: { name: "edit_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "e1", content: editFact("src/a.ts", 12, 1, 3, 80) },
      { role: "assistant", content: "改好了 " + pad },
      { role: "user", content: "第二轮 " + pad }, { role: "assistant", content: "好" },
      { role: "user", content: "第三轮" }, { role: "assistant", content: "好" },
    ];
    await compactConversation(messages, "m");
    console.log("RESULT:" + JSON.stringify(messages[1].content));
  `;
  const env = { ...process.env, OPENAI_API_KEY: "test", OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`, AGENT_CONTEXT_CHARS: "2000" };
  if (ledgerEnv === undefined) delete env.AGENT_CHANGE_LEDGER; else env.AGENT_CHANGE_LEDGER = ledgerEnv;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env }, (err, stdout, stderr) => {
      const line = String(stdout).split("\n").find((l) => l.startsWith("RESULT:"));
      if (!line) return reject(new Error(`no result\n${err?.message ?? ""}\n${stderr}`));
      resolve(JSON.parse(line.slice("RESULT:".length)));
    });
  });
}

test("摘要压缩：默认开启——摘要消息 = 模型写的摘要 + 代码统计的清单", async () => {
  const summary = await compactInChild(undefined);
  assert.match(summary, /^\[此前对话的摘要（较早的 \d+ 条消息已压缩）\]\n模型写的摘要\n\n【改过的文件/);
  assert.match(summary, /\n- src\/a\.ts：编辑 1 次（\+3\/−1 行，最近 L12-L14）$/);
});

test("摘要压缩：AGENT_CHANGE_LEDGER=0 时只有模型写的摘要", async () => {
  const summary = await compactInChild("0");
  assert.match(summary, /\n模型写的摘要$/);
  assert.doesNotMatch(summary, /改过的文件/);
});
