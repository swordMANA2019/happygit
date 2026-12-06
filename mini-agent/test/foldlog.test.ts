import { test } from "node:test";
import assert from "node:assert/strict";
import { watchFold } from "../src/native/foldlog.js";
import { foldOldToolOutputs, compactMessages } from "../src/native/context_manager.js";
import { uiContext, debugTrace } from "../src/trace.js";

process.env.AGENT_FOLD_LOG = "1";   // 默认关闭；这个文件里的测试需要开启（专门测开关的那条会自己改写再还原）

const call = (id: string, name: string, args: object) =>
  ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }) as any;
const result = (id: string, text: string) => ({ role: "tool", tool_call_id: id, content: text }) as any;

/** 在带 debug 通道的上下文里执行（和 server.ts 给每个对话提供的一样），收集写出的调试行 */
async function withDebug<T>(fn: () => Promise<T>): Promise<{ lines: string[]; value: T }> {
  const lines: string[] = [];
  const value = await uiContext.run({ say: () => {}, trace: () => {}, debug: (t) => lines.push(t) }, fn);
  return { lines, value };
}

const ctx = () => ({ root: "." }) as any;

test("watchFold: 真实的折叠被记成一条调试日志：第几步、折叠了哪个调用、前后字符数、上下文总量", async () => {
  const msgs: any[] = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 4; i++) {
    msgs.push(call(`c${i}`, "list_files", { path: `dir${i}` }), result(`c${i}`, "x".repeat(3000)));
  }
  const { lines } = await withDebug(() =>
    watchFold(msgs, "步骤 7", () => { foldOldToolOutputs(msgs, ctx(), 1000, 2, 1500); }));
  assert.equal(lines.length, 1);
  const log = lines[0];
  assert.match(log, /^\[折叠@步骤 7\] 折叠 2 处｜消息 9→9 条，上下文 \d+→\d+ 字符（预算 \d+）/);
  assert.match(log, /\n  tool c0 list_files\(dir0\) 3000→\d+ 「\[较早的工具输出已折叠/);
  assert.match(log, /\n  tool c1 list_files\(dir1\) 3000→\d+/);
  assert.doesNotMatch(log, /c2|c3/);                                  // 最近 2 条保持原样，不出现在日志里
});

test("开关 AGENT_FOLD_LOG：默认关闭——折叠照常发生，但不写任何调试行；1 / true / on 才开启", async () => {
  const mk = () => {
    const msgs: any[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 4; i++) msgs.push(call(`c${i}`, "list_files", { path: `d${i}` }), result(`c${i}`, "x".repeat(3000)));
    return msgs;
  };
  const run = async (value: string | undefined) => {
    const saved = process.env.AGENT_FOLD_LOG;
    if (value === undefined) delete process.env.AGENT_FOLD_LOG; else process.env.AGENT_FOLD_LOG = value;
    try {
      const msgs = mk();
      const { lines } = await withDebug(() => watchFold(msgs, "步骤 1", () => { foldOldToolOutputs(msgs, ctx(), 1000, 2, 1500); }));
      assert.ok(msgs[2].content.length < 3000, `fold itself still happens (AGENT_FOLD_LOG=${value})`);
      return lines.length;
    } finally { if (saved === undefined) delete process.env.AGENT_FOLD_LOG; else process.env.AGENT_FOLD_LOG = saved; }
  };
  assert.equal(await run(undefined), 0, "unset = off");
  for (const off of ["", "0", "false", "off"]) assert.equal(await run(off), 0, `"${off}" = off`);
  for (const on of ["1", "true", "ON", " 1 "]) assert.equal(await run(on), 1, `"${on}" = on`);
});

test("watchFold: 没有任何变化就不写日志（常规步骤不产生噪音）", async () => {
  const msgs: any[] = [{ role: "system", content: "sys" }, call("a", "read_file", { path: "a.ts" }), result("a", "short")];
  const { lines } = await withDebug(() => watchFold(msgs, "步骤 1", () => { compactMessages(msgs, ctx()); }));
  assert.deepEqual(lines, []);
});

test("watchFold: 写文件的大参数被折叠也能看到（args），带文件路径", async () => {
  const big = "y".repeat(5000);
  const msgs: any[] = [{ role: "system", content: "sys" }, call("w1", "write_file", { path: "src/big.ts", content: big }), result("w1", "ok")];
  const { lines } = await withDebug(() => watchFold(msgs, "步骤 3", () => {
    const tc = msgs[1].tool_calls[0];
    tc.function.arguments = JSON.stringify({ path: "src/big.ts", content: "[已折叠 5000 字符：已写入磁盘]" });
  }));
  assert.match(lines[0], /\n  args w1 write_file\(src\/big\.ts\) \d+→\d+$/);
});

test("watchFold: 摘要压缩（删除旧消息、插入摘要）记录移除/新增的条数", async () => {
  const msgs: any[] = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 5; i++) msgs.push({ role: "user", content: `q${i}` }, { role: "assistant", content: `a${i}` });
  const { lines } = await withDebug(() => watchFold(msgs, "回合开始", async () => {
    msgs.splice(1, 8, { role: "user", content: "[此前对话的摘要（较早的 8 条消息已压缩）]\n…" }, { role: "assistant", content: "已了解" });
  }));
  assert.match(lines[0], /^\[折叠@回合开始\] 折叠 0 处，移除 8 条旧消息，新增 2 条｜消息 11→5 条/);
});

test("watchFold: tool_call_id 被服务端重复使用（call_0 每次都一样）时，按消息对象区分，不会张冠李戴", async () => {
  const msgs: any[] = [
    { role: "system", content: "sys" },
    call("call_0", "read_file", { path: "first.ts" }), result("call_0", "A".repeat(2000)),
    call("call_0", "read_file", { path: "second.ts" }), result("call_0", "B".repeat(2000)),
  ];
  const { lines } = await withDebug(() => watchFold(msgs, "步骤 2", () => { msgs[2].content = "[已折叠]"; }));
  assert.equal((lines[0].match(/\n  tool /g) ?? []).length, 1);          // 只有被改的那一条
  assert.match(lines[0], /2000→5/);
});

test("watchFold: enabled=false（子 Agent）原样执行、不写日志；没有 debug 通道（终端）也不出错；返回值透传", async () => {
  const msgs: any[] = [{ role: "system", content: "sys" }, call("a", "x", {}), result("a", "z".repeat(100))];
  const { lines, value } = await withDebug(() => watchFold(msgs, "步骤 1", () => { msgs[2].content = "s"; return 42; }, false));
  assert.deepEqual(lines, []);
  assert.equal(value, 42);
  assert.equal(msgs[2].content, "s");                                    // fn 确实执行了

  const msgs2: any[] = [{ role: "system", content: "sys" }, call("a", "x", {}), result("a", "z".repeat(100))];
  assert.equal(await watchFold(msgs2, "步骤 1", () => { msgs2[2].content = "s"; return 7; }), 7);   // 没有 uiContext
  debugTrace("没有 sink 时什么也不做");
});

test("watchFold: 日志本身出错（例如消息结构异常）不会影响折叠和主流程", async () => {
  const msgs: any[] = [{ role: "system", content: "sys" }, { role: "tool", tool_call_id: "x", content: "q".repeat(50) }, null];
  const { value } = await withDebug(() => watchFold(msgs, "步骤 1", () => "done"));
  assert.equal(value, "done");
});
