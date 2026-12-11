import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { agentNode, AgentState } from "../src/workflow/graph.js";

/**
 * 回归测试：流式路径下工具调用参数不能丢。
 *
 * 背景（用户报障）：workflow 的 UI 里工具调用只显示名字，参数是空的 `{}`：
 *     read_file
 *     {}
 * 根因在 completeStream 的增量合并：
 *   1) `chunk.tool_call_chunks ?? chunk.additional_kwargs?.tool_calls ?? []`
 *      —— OpenAI 原始格式下 tool_call_chunks 是**空数组**（truthy），`??` 不回退，
 *         于是 additional_kwargs.tool_calls 永远读不到，工具调用整个丢失。
 *   2) `toolCallBuffer[idx].args += tc.args`
 *      —— 参数在 OpenAI 格式里叫 `tc.function.arguments`，不是 `tc.args`；
 *         且 LangChain 有时直接把 args 给成**对象**，`+=` 会得到 "[object Object]"。
 *   3) `JSON.parse` 失败时静默返回 {}，把错误吞掉，界面上只剩一个 `{}`。
 *
 * 期望：三种真实形态都能拿到正确参数；解析失败时保留原始串（_raw）而不是无声变 {}。
 */

type AgentStateT = typeof AgentState.State;

function stateWith(): AgentStateT {
  return {
    messages: [new HumanMessage("hi")],
    sysPrompt: "sys",
    summary: "",
    step: 0,
    status: "running",
    approval: "pending",
    deepThink: false,
    meta: {
      toolCalls: 0,
      writes: 0,
      commandRuns: 0,
      evidence: { runs: 0, lastOk: null, lastCmd: "" },
      seen: {},
      lastText: "",
    },
  };
}

/** 注入一个只会流式吐 chunk 的假模型；开启 streamOutput 走 completeStream 分支 */
function configStreaming(chunks: AIMessageChunk[]) {
  return {
    configurable: {
      streamOutput: true,
      tools: [],
      signal: undefined,
      model: {
        model: "stub",
        invoke: async () => {
          throw new Error("流式路径不应调用 invoke");
        },
        stream: async function* () {
          for (const c of chunks) yield c;
        },
      },
    },
  };
}

/** 取出 agentNode 返回的 AIMessage 上的 tool_calls */
function toolCallsOf(out: { messages: unknown[] }) {
  const msg = out.messages[0] as { tool_calls?: Array<{ name: string; args: Record<string, unknown> }> };
  return msg.tool_calls ?? [];
}

test("流式：tool_call_chunks 分片累积（name 先到、args 后到）→ 参数完整", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({ content: "", tool_call_chunks: [{ name: "read_file", args: "", id: "call_1", index: 0 }] }),
      new AIMessageChunk({ content: "", tool_call_chunks: [{ args: '{"path":"src/a.ts"}', index: 0 }] }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].args, { path: "src/a.ts" });
});

test("流式：args 直接给成对象（LangChain 常见）→ 不能变成 [object Object] / {}", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ name: "read_file", args: { path: "src/b.ts" }, id: "call_2", index: 0 }],
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { path: "src/b.ts" });
});

test("流式：OpenAI 原始格式（tool_call_chunks 为空数组，参数在 function.arguments）→ 参数完整", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        additional_kwargs: {
          tool_calls: [{ index: 0, id: "call_3", type: "function", function: { name: "read_file", arguments: "" } }],
        },
      }),
      new AIMessageChunk({
        content: "",
        additional_kwargs: {
          tool_calls: [{ index: 0, function: { arguments: '{"path":"src/c.ts"}' } }],
        },
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1, "空数组 tool_call_chunks 不能挡住 additional_kwargs.tool_calls");
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].args, { path: "src/c.ts" });
});

test("流式：tool_call_chunks 只带 name（args 空串），参数在 additional_kwargs.tool_calls → 参数完整", async () => {
  // 真实后端常见形态：chunks 里先给出 name，args 是空串；真正的参数在 additional_kwargs 里。
  // 若按"chunks 非空就只用 chunks"判断，参数会整段丢失，UI 上就是 `read_file {}`。
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ name: "read_file", args: "", id: "call_4", index: 0 }],
        additional_kwargs: {
          tool_calls: [
            { index: 0, id: "call_4", type: "function", function: { name: "read_file", arguments: '{"path":"src/d.ts"}' } },
          ],
        },
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file", "两个来源都带同一个名字时不能拼成 read_fileread_file");
  assert.deepEqual(calls[0].args, { path: "src/d.ts" }, "chunks 里的空 args 不能挡住 kwargs 里的真实参数");
});

test("流式：名字分片到达（read + _file）→ 名字完整", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({ content: "", tool_call_chunks: [{ name: "read", args: "", id: "call_5", index: 0 }] }),
      new AIMessageChunk({ content: "", tool_call_chunks: [{ name: "_file", args: '{"path":"src/e.ts"}', index: 0 }] }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].args, { path: "src/e.ts" });
});

test("流式：两个来源都带同一份参数 → 不能重复拼接成非法 JSON", async () => {
  // 真实 LangChain 流里 tool_call_chunks 和 additional_kwargs.tool_calls 是同一份数据的两种表示。
  // 若两边都往 buffer 里拼，会得到 '{"path":"a"}{"path":"a"}' → JSON.parse 失败 → args 变成
  // {_raw: ...}，工具 schema 校验报 "did not match expected schema"（UI 上就是 `read_file {}`）。
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ name: "read_file", args: "", id: "call_6", index: 0 }],
        additional_kwargs: {
          tool_calls: [{ index: 0, id: "call_6", type: "function", function: { name: "read_file", arguments: "" } }],
        },
      }),
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ args: '{"path":"src/f.ts"}', index: 0 }],
        additional_kwargs: {
          tool_calls: [{ index: 0, function: { arguments: '{"path":"src/f.ts"}' } }],
        },
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].args, { path: "src/f.ts" }, "同一份参数被两个来源各给一次时只能收一份");
});

test("流式：参数是双层编码的字符串 → 解两层拿到对象", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ name: "read_file", args: '{"path":"src/d.ts"}', id: "call_4", index: 0 }],
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.deepEqual(calls[0].args, { path: "src/d.ts" });
});

test("流式：参数不是合法 JSON → 保留原始串（_raw），不静默变成 {}", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [{ name: "read_file", args: "{path: src/e.ts", id: "call_5", index: 0 }],
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { _raw: "{path: src/e.ts" }, "解析失败要留下原始串，便于排查");
});

test("流式：多个工具调用各自独立累积，参数不串味", async () => {
  const out = await agentNode(
    stateWith(),
    configStreaming([
      new AIMessageChunk({
        content: "",
        tool_call_chunks: [
          { name: "read_file", args: '{"path":"a.ts"}', id: "c1", index: 0 },
          { name: "read_file", args: '{"path":"b.ts"}', id: "c2", index: 1 },
        ],
      }),
    ])
  );
  const calls = toolCallsOf(out);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, { path: "a.ts" });
  assert.deepEqual(calls[1].args, { path: "b.ts" });
});
