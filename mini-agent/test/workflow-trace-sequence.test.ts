import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { uiContext, type TraceEvent } from "../src/trace.js";
import { agentNode, buildToolsNode } from "../src/workflow/graph.js";

/**
 * workflow 引擎的 trace 序列必须和 native 一致：一次工具调用 = 一条 action + 一条 observation。
 *
 * 回归背景：toolsNode 里曾用 emitToolTrace(depth, step, {id, name}, text) 发 observation，
 * 而 emitToolTrace 是"成对发射"的封装——它不管 result 传没传都会先发一条 action。
 * 于是工具执行完时前端又收到一条 action，args 是 undefined → formatActionArgs 得到 "{}"，
 * 界面上就多出一行空的 `read_file {}`，并且 byId 被指向这个新行，真正带参数的那行成了孤儿。
 * 现在拆成 emitToolAction / emitToolObservation 两个单一职责的函数，各发一次。
 */

type State = ReturnType<typeof stateWith>;

function stateWith() {
  return {
    messages: [new HumanMessage("read a file")],
    sysPrompt: "sys",
    summary: "",
    step: 1,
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

/** 模型桩：流式吐出一个 read_file 调用，参数完整 */
function streamingConfig() {
  return {
    configurable: {
      streamOutput: true,
      tools: [],
      signal: undefined,
      model: {
        model: "stub",
        invoke: async () => {
          throw new Error("stub 只实现 stream");
        },
        stream: async function* () {
          yield new AIMessageChunk({
            content: "",
            tool_call_chunks: [{ name: "read_file", args: '{"path":"src/a.ts"}', id: "c1", index: 0 }],
          });
        },
      },
    },
  };
}

/** 在 uiContext 里跑 fn，收集它发出的所有 trace 事件 */
async function collect(fn: () => Promise<void>): Promise<TraceEvent[]> {
  const events: TraceEvent[] = [];
  const store = { trace: (ev: TraceEvent) => events.push(ev), say: () => {}, debug: () => {} };
  await uiContext.run(store, fn);
  return events;
}

/** 跑一轮 agentNode + toolsNode，返回 trace 事件序列 */
async function runOneToolCall(): Promise<TraceEvent[]> {
  const stubTool = { name: "read_file", invoke: async () => "file contents here" };
  const toolsNode = buildToolsNode([stubTool]);
  return collect(async () => {
    const out = await agentNode(stateWith() as State, streamingConfig());
    const st = { ...stateWith(), messages: [...stateWith().messages, ...out.messages] };
    await toolsNode(st, { configurable: { ...streamingConfig().configurable, toolCtx: {} } });
  });
}

test("workflow trace：一次工具调用只发一条 action + 一条 observation", async () => {
  const events = await runOneToolCall();
  const actions = events.filter((e) => e.kind === "action");
  const observations = events.filter((e) => e.kind === "observation");

  assert.equal(actions.length, 1, "工具执行完不能再补发一条 action（前端会多出一行空工具）");
  assert.equal(observations.length, 1);
  assert.equal(actions[0].id, "c1");
  assert.equal(actions[0].name, "read_file");
  assert.equal(observations[0].id, "c1");
  assert.equal(observations[0].name, "read_file");
});

test("workflow trace：action 带真实参数，不会出现 text 为 \"{}\" 的空 action", async () => {
  const events = await runOneToolCall();
  const actions = events.filter((e) => e.kind === "action");

  assert.deepEqual(JSON.parse(actions[0].text), { path: "src/a.ts" }, "action 必须带模型给的参数");
  assert.equal(
    actions.filter((a) => a.text === "{}").length,
    0,
    "空 action 就是界面上那行 `read_file {}`",
  );
});

test("workflow trace：observation 的 ok 按失败前缀判定，与 native 一致", async () => {
  const failingTool = { name: "read_file", invoke: async () => "[参数错误] 缺 path" };
  const toolsNode = buildToolsNode([failingTool]);
  const events = await collect(async () => {
    const out = await agentNode(stateWith() as State, streamingConfig());
    const st = { ...stateWith(), messages: [...stateWith().messages, ...out.messages] };
    await toolsNode(st, { configurable: { ...streamingConfig().configurable, toolCtx: {} } });
  });

  const observations = events.filter((e) => e.kind === "observation");
  assert.equal(observations.length, 1);
  assert.equal(observations[0].ok, false, "失败前缀必须判为 ok:false");
  assert.equal(events.filter((e) => e.kind === "action").length, 1, "失败时同样不能补发 action");
});

test("workflow trace：子 Agent（depth ≥ 1）完全静默", async () => {
  const stubTool = { name: "read_file", invoke: async () => "file contents here" };
  const toolsNode = buildToolsNode([stubTool]);
  const events = await collect(async () => {
    const out = await agentNode(stateWith() as State, {
      ...streamingConfig(),
      configurable: { ...streamingConfig().configurable, depth: 1 },
    });
    const st = { ...stateWith(), messages: [...stateWith().messages, ...out.messages] };
    await toolsNode(st, { configurable: { ...streamingConfig().configurable, toolCtx: {}, depth: 1 } });
  });

  assert.equal(events.length, 0, "子 Agent 的思考/动作/观察不该混进主对话");
});
