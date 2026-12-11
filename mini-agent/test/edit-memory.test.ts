import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 模型对"自己改了什么"的记忆（同一回合内、历史被折叠之后）：
 *  1. edit_file 的结果自带一行事实（几行 → 几行、新内容在哪几行）+ 改动处的代码片段（行号格式同 read_file）
 *  2. 回执语义：编辑过的文件，更早的读取输出标为已过时；[已读取] 只算编辑后看过的区间
 *  3. 折叠 edit_file 参数时留下那行事实（不是空壳），短字段原样保留；两条折叠路径行为一致
 */

let dispatchTool: typeof import("../src/tools/dispatch.js").dispatchTool;
let getFoldTracker: typeof import("../src/tools/util.js").getFoldTracker;
let foldOldWrites: typeof import("../src/native/context_manager.js").foldOldWrites;
let foldOldToolOutputs: typeof import("../src/native/context_manager.js").foldOldToolOutputs;
let compactMessages: typeof import("../src/native/context_manager.js").compactMessages;
let mkCtx: () => any;
let root = "";

const numbered = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${from + i}`).join("\n") + "\n";
/** 每行更长：让编辑参数越过折叠阈值（字段 > 500 字符、整个参数 ≥ 1200 / 2000 字符） */
const wide = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${from + i} ${"·".repeat(30)}`).join("\n") + "\n";
const put = (rel: string, text: string) => fs.writeFileSync(path.join(root, rel), text);
const get = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const edit = (ctx: any, p: string, old_text: string, new_text: string) => dispatchTool("edit_file", { path: p, old_text, new_text }, ctx);

before(async () => {
  process.env.OPENAI_API_KEY = "test";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "edit-memory-"));
  ({ dispatchTool } = await import("../src/tools/dispatch.js"));
  ({ getFoldTracker } = await import("../src/tools/util.js"));
  ({ foldOldWrites, foldOldToolOutputs, compactMessages } = await import("../src/native/context_manager.js"));
  const { Workspace } = await import("../src/workspace.js");
  const { JobManager } = await import("../src/tools/jobs.js");
  const { emptyState } = await import("../src/taskstate.js");
  mkCtx = () => ({
    root, sessionId: "t", mode: "agent", extraRoots: new Set(), task: "t", workspace: new Workspace(root),
    approved: new Set(), state: emptyState(), model: "m", jobs: new JobManager(), usedSkills: new Set(),
    pendingImages: [], commandRuns: 0, depth: 0, tools: [],
  });
});

after(() => { fs.rmSync(root, { recursive: true, force: true }); });

/* ---------------- 1. edit_file 的结果 ---------------- */

test("edit_file 结果：第一行是事实（末尾换行不多算一行），下面是改动处 ±3 行，行号格式同 read_file", async () => {
  const ctx = mkCtx();
  put("a.ts", numbered(20));
  const out = await edit(ctx, "a.ts", "line 5\n", "five\nfive b\n");
  const [fact, ...snippet] = out.split("\n");
  assert.equal(fact, "已替换 a.ts：1 行 → 2 行（+1），新内容在 L5-L6，文件共 22 行");
  assert.deepEqual(snippet, ["2: line 2", "3: line 3", "4: line 4", "5: five", "6: five b", "7: line 6", "8: line 7", "9: line 8"]);

  const mem = getFoldTracker(ctx).fileMemories.get("a.ts")!;
  assert.equal(mem.stale, true, "更早读到的 a.ts 已过时");
  assert.deepEqual(mem.readRanges, [[2, 9]], "模型只看到了片段里的这几行");
});

test("edit_file 结果：纯删除写明删除位置；行内替换算 1 行；CRLF 文件照常", async () => {
  const ctx = mkCtx();
  put("b.ts", numbered(20));
  assert.match(await edit(ctx, "b.ts", "line 10\nline 11\n", ""), /^已替换 b\.ts：2 行 → 0 行（-2），删除位置 L10，文件共 19 行\n7: line 7\n/);
  assert.match(await edit(ctx, "b.ts", "line 3", "LINE three"), /^已替换 b\.ts：1 行 → 1 行（\+0），新内容在 L3-L3，/);

  put("crlf.ts", numbered(6).replace(/\n/g, "\r\n"));
  const out = await edit(ctx, "crlf.ts", "line 2\nline 3\n", "two\n");
  assert.match(out, /^已替换 crlf\.ts：2 行 → 1 行（-1），新内容在 L2-L2，文件共 6 行\n1: line 1\n2: two\n3: line 4\n/);
  assert.equal(get("crlf.ts"), "line 1\r\ntwo\r\nline 4\r\nline 5\r\nline 6\r\n", "换行风格保持 CRLF");
});

test("edit_file 结果：新内容很长时只展示头尾，并说明中间哪几行没展示；记下的已看区间也是头尾两段", async () => {
  const ctx = mkCtx();
  put("c.ts", numbered(30));
  const out = await edit(ctx, "c.ts", "line 10\n", numbered(20, 100));     // 1 行 → 20 行，新内容在 L10-L29
  assert.match(out, /^已替换 c\.ts：1 行 → 20 行（\+19），新内容在 L10-L29，/);
  assert.match(out, /\n12: line 102\n…（中间 14 行未展示，需要时 read_file L13-L26）\n27: line 117\n/);
  assert.doesNotMatch(out, /line 110/);
  assert.deepEqual(getFoldTracker(ctx).fileMemories.get("c.ts")!.readRanges, [[7, 12], [27, 32]]);
});

/* ---------------- 2. 回执语义 ---------------- */

test("write_file：整份内容是模型写的，等于全文已读、不算过时；结果写明行数", async () => {
  const ctx = mkCtx();
  const out = await dispatchTool("write_file", { path: "w.ts", content: numbered(5) }, ctx);
  assert.match(out, /^已写入 w\.ts（共 6 行）/);
  const mem = getFoldTracker(ctx).fileMemories.get("w.ts")!;
  assert.equal(mem.stale, false);
  assert.deepEqual(mem.readRanges, [[1, 6]]);
});

test("过时标记：编辑后再读，区间合并、仍标为过时；读过之后文件在磁盘上被别人改了，也标为过时", async () => {
  const ctx = mkCtx();
  put("d.ts", numbered(40));
  await dispatchTool("read_file", { path: "d.ts", start_line: 1, end_line: 10 }, ctx);
  assert.equal(getFoldTracker(ctx).fileMemories.get("d.ts")!.stale, false, "只是读过：不过时");

  await edit(ctx, "d.ts", "line 20\n", "twenty\n");
  await dispatchTool("read_file", { path: "d.ts", start_line: 30, end_line: 35 }, ctx);
  let mem = getFoldTracker(ctx).fileMemories.get("d.ts")!;
  assert.deepEqual(mem.readRanges, [[17, 23], [30, 35]], "编辑前读的 L1-L10 不再算数");
  assert.equal(mem.stale, true);

  const other = mkCtx();
  await dispatchTool("read_file", { path: "d.ts" }, other);
  put("d.ts", numbered(41));
  fs.utimesSync(path.join(root, "d.ts"), new Date(), new Date(Date.now() + 5000));
  await dispatchTool("read_file", { path: "d.ts", start_line: 1, end_line: 5 }, other);
  mem = getFoldTracker(other).fileMemories.get("d.ts")!;
  assert.equal(mem.stale, true, "磁盘上的内容变了：之前读到的全文已过时");
  assert.deepEqual(mem.readRanges, [[1, 5]]);
});

const call = (id: string, name: string, args: object) =>
  ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }) as any;
const result = (id: string, content: string) => ({ role: "tool", tool_call_id: id, content }) as any;

test("回执：编辑过的文件标明更早的内容和行号已过时，提示编辑其它区间前先重读；没编辑过的照旧禁止重复读取", async () => {
  const ctx = mkCtx();
  put("big.ts", numbered(200));
  put("same.ts", numbered(200));
  const r1 = await dispatchTool("read_file", { path: "big.ts" }, ctx);
  const r2 = await dispatchTool("read_file", { path: "same.ts" }, ctx);
  const e = await edit(ctx, "big.ts", "line 50\n", "fifty\n");
  const msgs: any[] = [
    { role: "system", content: "sys" },
    call("r1", "read_file", { path: "big.ts" }), result("r1", r1),
    call("r2", "read_file", { path: "same.ts" }), result("r2", r2),
    call("e1", "edit_file", { path: "big.ts", old_text: "line 50\n", new_text: "fifty\n" }), result("e1", e),
  ];
  foldOldToolOutputs(msgs, ctx, 1000, 1, 1500);

  assert.match(msgs[2].content, /^\[文件上下文回执 \| 路径: big\.ts \| 总行数: 201 \| 已修改：更早读到的内容和行号已过时\]/);
  assert.match(msgs[2].content, /L47-L53: \[已读取 \/ READ\]/);
  assert.match(msgs[2].content, /提示：\[已读取\] 只指修改后看过的区间；编辑其它区间前先 read_file 获取当前内容。$/);
  assert.match(msgs[4].content, /^\[文件上下文回执 \| 路径: same\.ts \| 总行数: 201\]/);
  assert.match(msgs[4].content, /禁止重复读取/);
});

/* ---------------- 3. 折叠 edit_file 参数 ---------------- */

/** 一次真实的大编辑（old_text 是 L10-L69），再接 3 轮无关调用，让它成为"较早的"那一轮。msgs[2] 是调用，msgs[3] 是结果 */
async function historyWithEdit(ctx: any, file: string, newText: string) {
  put(file, wide(100));
  const oldText = wide(60, 10);
  const res = await edit(ctx, file, oldText, newText);
  const msgs: any[] = [
    { role: "system", content: "sys" }, { role: "user", content: "改一下" },
    call("e1", "edit_file", { path: file, old_text: oldText, new_text: newText }), result("e1", res),
  ];
  for (let i = 0; i < 3; i++) msgs.push(call(`x${i}`, "list_files", { path: "." }), result(`x${i}`, "ok"));
  return msgs;
}
const argsOf = (m: any) => JSON.parse(m.tool_calls[0].function.arguments);

test("折叠 edit_file：大字段换成带事实的替身（与工具结果第一行一致），短的 new_text 原样保留", async () => {
  const ctx = mkCtx();
  const msgs = await historyWithEdit(ctx, "f.ts", "replaced\n");
  assert.equal(foldOldWrites(msgs, ctx, 100), 1);
  const a = argsOf(msgs[2]);
  const fact = msgs[3].content.split("\n")[0];
  assert.equal(fact, "已替换 f.ts：60 行 → 1 行（-59），新内容在 L10-L10，文件共 42 行");
  assert.equal(a.old_text, `<omitted 改动前的 60 行已折叠｜${fact}；需要时 read_file 该区间 />`);
  assert.equal(a.new_text, "replaced\n", "短字段就是改了什么的最好记录：不折叠");
  assert.equal(a.path, "f.ts");

  const again = await edit(ctx, "f.ts", a.old_text, "x");
  assert.match(again, /历史省略标记/, "照抄替身去编辑会被拦截");
});

test("折叠 edit_file：两个字段都大时，事实只写一次（写在新内容上）；找不到工具结果时退回只有行数的事实", async () => {
  const ctx = mkCtx();
  const msgs = await historyWithEdit(ctx, "g.ts", wide(40, 500));
  foldOldWrites(msgs, ctx, 100);
  const a = argsOf(msgs[2]);
  assert.match(a.new_text, /^<omitted 改动后的 40 行已折叠｜已替换 g\.ts：60 行 → 40 行（-20），新内容在 L10-L49，文件共 81 行；需要时 read_file 该区间 \/>$/);
  assert.equal(a.old_text, "<omitted 改动前的 60 行已折叠 />");

  const lost = await historyWithEdit(ctx, "h.ts", "y\n");
  lost.splice(3, 1);                                         // 工具结果不见了（例如被别的折叠吞掉）
  foldOldWrites(lost, ctx, 100);
  assert.equal(argsOf(lost[2]).old_text, "<omitted 改动前的 60 行已折叠｜h.ts：60 行 → 1 行；需要时 read_file 该区间 />");
});

test("折叠 write_file：之后又被 edit_file 改过时，不再说\"无需重新 read_file\"", async () => {
  const ctx = mkCtx();
  const content = wide(80);
  const w = await dispatchTool("write_file", { path: "k.ts", content }, ctx);
  const msgs: any[] = [{ role: "system", content: "sys" }, call("w1", "write_file", { path: "k.ts", content }), result("w1", w)];
  for (let i = 0; i < 3; i++) msgs.push(call(`x${i}`, "list_files", { path: "." }), result(`x${i}`, "ok"));
  const fresh = structuredClone(msgs);

  foldOldWrites(fresh, ctx, 100);
  assert.match(argsOf(fresh[1]).content, /^<omitted 已折叠 \d+ 字符：已写入磁盘（共 81 行），无需重新 read_file/);

  await edit(ctx, "k.ts", wide(1, 3), "three\n");
  foldOldWrites(msgs, ctx, 100);
  assert.match(argsOf(msgs[1]).content, /；之后又被 edit_file 改过，编辑前先 read_file 目标区间/);
  assert.doesNotMatch(argsOf(msgs[1]).content, /无需重新 read_file/);
});

test("超预算的硬压缩（compactMessages）折叠写文件参数时，用的是同一种带事实的替身", async () => {
  const ctx = mkCtx();
  const msgs = await historyWithEdit(ctx, "m.ts", "z\n");
  for (let i = 0; i < 10; i++) msgs.push(call(`y${i}`, "list_files", { path: "." }), result(`y${i}`, "ok"));
  compactMessages(msgs, ctx, 500, 8);
  assert.match(argsOf(msgs[2]).old_text, /^<omitted 改动前的 60 行已折叠｜已替换 m\.ts：60 行 → 1 行（-59），新内容在 L10-L10，/);
  assert.equal(argsOf(msgs[2]).new_text, "z\n");
});
