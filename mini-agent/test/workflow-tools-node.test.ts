import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { buildToolsNode } from "../src/workflow/graph.js";

/**
 * 回归测试：toolsNode 必须把 ToolMessage 回填进 state.messages，
 * 且每个 tool_call 都要有且只有一条对应 tool_call_id 的 ToolMessage。
 *
 * 背景：此前 toolsNode 只返回 meta/status/approval，丢掉了 ToolNode 产出的
 * ToolMessage，导致下一轮模型收到「有 tool_calls 却没有 tool 响应」的非法序列，
 * OpenAI 兼容接口直接 400（An assistant message with 'tool_calls' must be
 * followed by tool messages）。
 */

function makeTool(name: string, impl: (args: any) => string) {
  return new DynamicStructuredTool({
    name,
    description: name,
    schema: z.object({ x: z.string().optional() }),
    func: async (args: any) => impl(args),
  });
}

function stateWith(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) {
  return {
    messages: [
      new HumanMessage("hi"),
      new AIMessage({ content: "", tool_calls: calls }),
    ],
    meta: { seen: {}, toolCalls: 0, writes: 0, commandRuns: 0, evidence: { runs: 0, lastOk: null, lastCmd: "" } },
    status: "running",
    approval: "pending",
  } as any;
}

test("toolsNode 回填 ToolMessage：每个 tool_call 都有对应响应", async () => {
  const node = buildToolsNode([makeTool("echo", (a) => `got:${a.x}`)]);
  const out: any = await node(
    stateWith([
      { id: "c1", name: "echo", args: { x: "a" } },
      { id: "c2", name: "echo", args: { x: "b" } },
    ]),
    { configurable: { ctx: {} } },
  );

  assert.ok(Array.isArray(out.messages), "必须返回 messages");
  assert.equal(out.messages.length, 2, "两个 tool_call 应产出两条 ToolMessage");

  const ids = out.messages.map((m: any) => m.tool_call_id);
  assert.deepEqual(ids, ["c1", "c2"], "tool_call_id 必须与 tool_calls 一一对应且顺序一致");
  for (const m of out.messages) {
    assert.ok(m instanceof ToolMessage, "回填的必须是 ToolMessage");
  }
});

test("toolsNode 回填后消息序列合法：AI(tool_calls) 后紧跟全部 tool 响应", async () => {
  const node = buildToolsNode([makeTool("echo", (a) => `got:${a.x}`)]);
  const state = stateWith([
    { id: "c1", name: "echo", args: { x: "a" } },
    { id: "c2", name: "echo", args: { x: "b" } },
  ]);
  const out: any = await node(state, { configurable: { ctx: {} } });

  // 模拟 messagesStateReducer 的追加语义，得到下一轮真正发给模型的序列
  const merged = [...state.messages, ...out.messages];
  const lastAi = merged.findLast((m: any) => m instanceof AIMessage) as AIMessage;
  const callIds = (lastAi.tool_calls ?? []).map((c) => c.id);
  const after = merged.slice(merged.indexOf(lastAi) + 1);
  const toolIds = after.filter((m: any) => m instanceof ToolMessage).map((m: any) => m.tool_call_id);

  assert.deepEqual(toolIds, callIds, "AI 消息的每个 tool_call 都必须有紧随其后的 tool 响应");
});

test("toolsNode 对工具抛错仍补齐 ToolMessage（不产生悬空 tool_call）", async () => {
  const boom = makeTool("boom", () => {
    throw new Error("kaboom");
  });
  const node = buildToolsNode([boom]);
  const out: any = await node(
    stateWith([{ id: "c1", name: "boom", args: {} }]),
    { configurable: { ctx: {} } },
  );

  assert.equal(out.messages.length, 1, "抛错的工具也必须有一条 ToolMessage");
  assert.equal(out.messages[0].tool_call_id, "c1");
});

test("toolsNode 对未知工具补齐 ToolMessage（不产生悬空 tool_call）", async () => {
  const node = buildToolsNode([makeTool("echo", () => "ok")]);
  const out: any = await node(
    stateWith([{ id: "c9", name: "no_such_tool", args: {} }]),
    { configurable: { ctx: {} } },
  );

  assert.equal(out.messages.length, 1, "未知工具也必须有一条 ToolMessage");
  assert.equal(out.messages[0].tool_call_id, "c9");
});
