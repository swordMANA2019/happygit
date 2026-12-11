import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HumanMessage,
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import {
  renderForSummary,
  renderOldMessages,
  splitChunks,
  resetSummaryState,
  planCompaction,
} from "../src/workflow/memory.js";

/* ============ renderForSummary：按角色差异化截断 ============ */

test("renderForSummary：短消息原样保留", () => {
  const out = renderForSummary(new HumanMessage("写个冒泡排序"));
  assert.match(out, /^human: 写个冒泡排序$/);
});

test("renderForSummary：human 长消息保留头尾，中间省略", () => {
  const body = "头".repeat(2000) + "中".repeat(2000) + "尾".repeat(2000);
  const out = renderForSummary(new HumanMessage(body));
  assert.match(out, /^human: /);
  assert.match(out, /…\[省略 \d+ 字符\]…/);
  // 头部和尾部都在，中间被砍
  assert.ok(out.includes("头".repeat(100)));
  assert.ok(out.includes("尾".repeat(100)));
  // 总长度受 RENDER_LIMIT(human=3000) 约束
  assert.ok(out.length < 3200, `实际长度 ${out.length}`);
});

test("renderForSummary：tool 输出比 human 压得更狠", () => {
  const body = "x".repeat(5000);
  const humanLen = renderForSummary(new HumanMessage(body)).length;
  const toolLen = renderForSummary(
    new ToolMessage({ content: body, tool_call_id: "c1" })
  ).length;
  assert.ok(toolLen < humanLen, `tool=${toolLen} 应小于 human=${humanLen}`);
});

test("renderForSummary：写类工具只留路径与行数，不留正文", () => {
  const src = "def bubble_sort(a):\n    pass\n" + "    # 填充\n".repeat(500);
  const msg = new ToolMessage({
    content: src,
    tool_call_id: "c1",
    name: "write_file",
  });
  const out = renderForSummary(msg);
  assert.match(out, /已写入 \d+ 行（正文略）/);
  // 正文不应出现在摘要输入里
  assert.ok(!out.includes("def bubble_sort"), "写类工具正文不应进入摘要");
  assert.ok(out.length < 200, `写类工具渲染应很短，实际 ${out.length}`);
});

test("renderForSummary：助手工具调用带上调用名与参数", () => {
  const msg = new AIMessage({
    content: "",
    tool_calls: [{ id: "c1", name: "write_file", args: { path: "a.py" } }],
  });
  const out = renderForSummary(msg);
  assert.match(out, /\[调用: write_file\(/);
  assert.ok(out.includes("a.py"));
});

/* ============ renderOldMessages：从最新往前取 ============ */

test("renderOldMessages：预算不足时优先保留最新消息", () => {
  const old: BaseMessage[] = [
    new HumanMessage("最旧的消息 " + "a".repeat(500)),
    new HumanMessage("中间的消息 " + "b".repeat(500)),
    new HumanMessage("最新的消息 " + "c".repeat(500)),
  ];
  const out = renderOldMessages(old, 700);
  // 最新的一定在
  assert.ok(out.includes("最新的消息"), "最新消息必须进入摘要输入");
  // 最旧的应被丢弃（预算只够约 1~2 条）
  assert.ok(!out.includes("最旧的消息"), "预算不足时应丢弃最旧的消息");
});

test("renderOldMessages：预算充足时全部保留且顺序不变", () => {
  const old: BaseMessage[] = [
    new HumanMessage("第一条"),
    new AIMessage("第二条"),
    new HumanMessage("第三条"),
  ];
  const out = renderOldMessages(old, 10000);
  const i1 = out.indexOf("第一条");
  const i2 = out.indexOf("第二条");
  const i3 = out.indexOf("第三条");
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, "顺序应保持原样（旧→新）");
});

test("renderOldMessages：空数组返回空串", () => {
  assert.equal(renderOldMessages([], 1000), "");
});

/* ============ splitChunks：分段并行 ============ */

test("splitChunks：短文本不切分", () => {
  const out = splitChunks("短文本", 1000);
  assert.equal(out.length, 1);
  assert.equal(out[0], "短文本");
});

test("splitChunks：长文本按目标大小切分且不丢内容", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `第 ${i} 行内容`);
  const text = lines.join("\n");
  const chunks = splitChunks(text, 200);
  assert.ok(chunks.length > 1, "应切成多段");
  // 拼回去内容不丢（行序保持）
  const rejoined = chunks.join("\n");
  assert.equal(rejoined, text);
});

test("splitChunks：每段大小接近目标，不会严重超限", () => {
  const text = Array.from({ length: 200 }, () => "x".repeat(50)).join("\n");
  const target = 500;
  const chunks = splitChunks(text, target);
  for (const c of chunks) {
    // 允许单行超限（一行本身比 target 长时无法再切）
    assert.ok(c.length <= target + 60, `段长 ${c.length} 超出目标 ${target}`);
  }
});

/* ============ planCompaction：按回合边界切分 ============ */

test("planCompaction：切点落在真实用户消息之前", () => {
  const msgs: BaseMessage[] = [
    new HumanMessage("第一轮"),
    new AIMessage("回答一"),
    new HumanMessage("第二轮"),
    new AIMessage("回答二"),
    new HumanMessage("第三轮"),
    new AIMessage("回答三"),
  ];
  const plan = planCompaction(msgs, 2);
  assert.ok(plan, "应能规划出压缩方案");
  // 切点必须是 human 消息
  assert.equal(msgs[plan.cut].getType(), "human");
  // 保留部分至少 keep 条
  assert.ok(plan.kept.length >= 2, `kept=${plan.kept.length}`);
  // older + kept 拼回原数组，不丢不重
  assert.equal(plan.older.length + plan.kept.length, msgs.length);
});

test("planCompaction：不把 tool_calls 与它的 tool 回复拆到两侧", () => {
  const msgs: BaseMessage[] = [
    new HumanMessage("第一轮"),
    new AIMessage({
      content: "",
      tool_calls: [{ id: "c1", name: "read_file", args: { path: "a.py" } }],
    }),
    new ToolMessage({ content: "文件内容", tool_call_id: "c1" }),
    new AIMessage("第一轮结束"),
    new HumanMessage("第二轮"),
    new AIMessage("第二轮结束"),
  ];
  const plan = planCompaction(msgs, 2);
  assert.ok(plan);
  // 切点之后的第一条必须是 human，不能是 tool 回复
  assert.equal(msgs[plan.cut].getType(), "human");
  // 若 tool 回复被保留，则发起它的 assistant 也必须被保留
  const keptIds = new Set(plan.kept.map((m) => m.getType()));
  if (keptIds.has("tool")) {
    assert.ok(keptIds.has("ai"), "tool 回复被保留时，发起调用的 assistant 也必须保留");
  }
});

test("planCompaction：引擎注入的合成 human 消息不算回合边界", () => {
  const msgs: BaseMessage[] = [
    new HumanMessage("真实第一轮"),
    new AIMessage("回答一"),
    new HumanMessage("[此前对话的摘要]\n旧内容"),
    new AIMessage("回答二"),
    new HumanMessage("真实第二轮"),
    new AIMessage("回答三"),
  ];
  const plan = planCompaction(msgs, 2);
  assert.ok(plan);
  // 切点不能落在摘要头那条合成消息上
  const cutText = typeof msgs[plan.cut].content === "string" ? msgs[plan.cut].content : "";
  assert.ok(!cutText.startsWith("[此前对话的摘要"), "合成摘要消息不应作为切点");
});

test("planCompaction：消息数不超过 keep 时返回 null", () => {
  const msgs: BaseMessage[] = [new HumanMessage("只有一轮"), new AIMessage("回答")];
  assert.equal(planCompaction(msgs, 4), null);
});

test("planCompaction：整段历史在同一回合内时退化为按条数切", () => {
  const msgs: BaseMessage[] = [
    new HumanMessage("唯一一轮"),
    new AIMessage("a"),
    new AIMessage("b"),
    new AIMessage("c"),
    new AIMessage("d"),
  ];
  const plan = planCompaction(msgs, 2);
  assert.ok(plan, "找不到回合边界时应退化而不是放弃压缩");
  assert.ok(plan.cut > 0);
  assert.ok(plan.kept.length >= 2);
});

/* ============ 摘要失败记忆 ============ */

test("resetSummaryState：可重置失败记忆，不抛错", () => {
  assert.doesNotThrow(() => resetSummaryState());
});
