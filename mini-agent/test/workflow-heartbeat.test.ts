import { test } from "node:test";
import assert from "node:assert/strict";
import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { uiContext, type TraceEvent } from "../src/trace.js";
import { agentNode } from "../src/workflow/graph.js";

/**
 * 模型调用期间前端不能一片空白。
 *
 * 回归背景：thought 改成"拿到完整响应后一次性发"（对齐 native）之后，模型慢的时候
 * 前端在整个调用期间收不到任何事件，看起来像卡死——后端在打印"⏳ 正在调用模型…"，
 * 页面上却什么都没有。现在 agentNode 在等待期间每 HEARTBEAT_MS 发一条 live thought
 * （done:false），把"已等待 Ns"推到状态栏。
 *
 * 这里验证的是【可观察行为】：模型迟迟不返回时，前端确实收到了进度事件。
 */

type State = ReturnType<typeof stateWith>;

function stateWith() {
  return {
    messages: [new HumanMessage("hello")],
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

/** 模型桩：等 delayMs 才返回，用来制造"调用很慢"的窗口 */
function slowConfig(delayMs: number) {
  return {
    configurable: {
      streamOutput: true,
      tools: [],
      signal: undefined,
      model: {
        model: "stub",
        invoke: async () => {
          await new Promise((r) => setTimeout(r, delayMs));
          return new AIMessageChunk({ content: "done" });
        },
        stream: async function* () {
          await new Promise((r) => setTimeout(r, delayMs));
          yield new AIMessageChunk({ content: "done" });
        },
      },
    },
  };
}

/** 在 uiContext 里跑 fn，收集它发出的所有 trace 事件 */
async function collect(fn: () => Promise<unknown>): Promise<TraceEvent[]> {
  const events: TraceEvent[] = [];
  await uiContext.run({ trace: (ev) => events.push(ev), say: () => {} }, fn);
  return events;
}

test("agentNode：模型调用期间把进度推到前端（live thought，覆盖而非追加）", async () => {
  // HEARTBEAT_MS 是模块加载时读的常量，本进程里改环境变量无效。
  // 用子进程 + AGENT_HEARTBEAT_MS=50 真正跑一遍：模型拖 300ms，应收到多条进度事件。
  const script = `
    import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
    import { uiContext } from "${process.cwd()}/src/trace.js";
    import { agentNode } from "${process.cwd()}/src/workflow/graph.js";
    const events = [];
    const state = {
      messages: [new HumanMessage("hello")], sysPrompt: "sys", summary: "", step: 1,
      status: "running", approval: "pending", deepThink: false,
      meta: { toolCalls: 0, writes: 0, commandRuns: 0,
              evidence: { runs: 0, lastOk: null, lastCmd: "" }, seen: {}, lastText: "" },
    };
    const cfg = { configurable: { streamOutput: true, tools: [], signal: undefined, model: {
      model: "stub",
      invoke: async () => { await new Promise(r => setTimeout(r, 300)); return new AIMessageChunk({ content: "done" }); },
      stream: async function* () { await new Promise(r => setTimeout(r, 300)); yield new AIMessageChunk({ content: "done" }); },
    } } };
    await uiContext.run({ trace: (ev) => events.push(ev), say: () => {} }, () => agentNode(state, cfg));
    console.log(JSON.stringify(events));
  `;
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  // 写成项目内的临时 .mts 文件（放 /tmp 会解析不到 node_modules），用 tsx 跑。
  // HEARTBEAT_MS 在模块加载时求值，必须在新进程里设环境变量才生效。
  const dir = mkdtempSync(join(process.cwd(), ".hb-probe-"));
  const file = join(dir, "probe.mts");
  writeFileSync(file, script);
  try {
    const out = execFileSync(
      process.execPath,
      [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), file],
      { cwd: process.cwd(), env: { ...process.env, AGENT_HEARTBEAT_MS: "50" }, encoding: "utf8" },
    );
    const events = JSON.parse(out.trim().split("\n").pop() ?? "[]") as TraceEvent[];
    const progress = events.filter((e) => e.kind === "thought" && e.done === false);
    assert.ok(
      progress.length >= 2,
      `模型调用期间应收到多条进度事件，实际 ${progress.length} 条；全部事件：${JSON.stringify(events)}`,
    );
    for (const ev of progress) {
      assert.equal(ev.append, false, "进度事件应覆盖而不是追加");
      assert.match(ev.text, /正在调用模型|限流/);
      // 进度是"运行状态"，不是模型在想什么：必须带 name，前端才不会显示成"思考"
      assert.equal(ev.name, "状态", `进度事件应带 name=状态，实际：${JSON.stringify(ev)}`);
    }
    // 最终那条完整 thought 仍然照发（对齐 native），且它是真正的思考，不带 name
    const finalThought = events.filter((e) => e.kind === "thought" && e.done !== false);
    assert.equal(finalThought.length, 1);
    assert.equal(finalThought[0].text, "done");
    assert.equal(finalThought[0].name, undefined, "模型真正的思考不该带 name（前端显示为「思考」）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentNode：模型很快返回时不发进度事件，只发最终那条完整 thought", async () => {
  const events = await collect(() =>
    agentNode(stateWith() as State, slowConfig(0) as never),
  );
  const progress = events.filter((e) => e.kind === "thought" && e.done === false);
  assert.equal(progress.length, 0, `快返回时不该有进度事件，实际：${JSON.stringify(progress)}`);
  const finalThought = events.filter((e) => e.kind === "thought" && e.done !== false);
  assert.equal(finalThought.length, 1);
  assert.equal(finalThought[0].text, "done");
});

test("agentNode：子 Agent（depth ≥ 1）等待期间完全静默", async () => {
  const cfg = slowConfig(0) as { configurable: Record<string, unknown> };
  cfg.configurable.depth = 1;
  const events = await collect(() => agentNode(stateWith() as State, cfg as never));
  assert.deepEqual(events, [], `子 Agent 不该发任何事件，实际：${JSON.stringify(events)}`);
});

test("agentNode：模型持续 429 时前端显示「LLM 请求失败」，不再显示「正在调用模型」", async () => {
  // 回归背景：心跳每 HEARTBEAT_MS 无条件发"正在调用模型…已等待 Ns"，
  // 把 onWait 设的失败提示盖掉了。用户看到"已等待 60s"以为 agent 在正常干活，
  // 其实请求一直在失败重试。失败后状态必须停在"LLM 请求失败"上。
  //
  // HEARTBEAT_MS 是模块加载时求值的常量，必须用子进程 + 环境变量才生效。
  const script = `
    import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
    import { uiContext } from "${process.cwd()}/src/trace.js";
    import { agentNode } from "${process.cwd()}/src/workflow/graph.js";
    const events = [];
    const state = {
      messages: [new HumanMessage("hello")], sysPrompt: "sys", summary: "", step: 1,
      status: "running", approval: "pending", deepThink: false,
      meta: { toolCalls: 0, writes: 0, commandRuns: 0,
              evidence: { runs: 0, lastOk: null, lastCmd: "" }, seen: {}, lastText: "" },
    };
    const boom = () => { const e = new Error("429 该模型当前访问量过大"); e.status = 429; return e; };
    const cfg = { configurable: { streamOutput: true, tools: [], signal: undefined, model: {
      model: "stub",
      invoke: async () => { throw boom(); },
      stream: async function* () { throw boom(); },
    } } };
    await uiContext.run({ trace: (ev) => events.push(ev), say: () => {} }, () => agentNode(state, cfg));
    console.log(JSON.stringify(events));
  `;
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(process.cwd(), ".hb-probe-"));
  const file = join(dir, "probe.mts");
  writeFileSync(file, script);
  try {
    const out = execFileSync(
      process.execPath,
      [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), file],
      {
        cwd: process.cwd(),
        // 心跳 50ms、重试间隔压到最小，让"失败后还有心跳"这件事在测试里必然发生
        env: { ...process.env, AGENT_HEARTBEAT_MS: "50", AGENT_LLM_RETRIES: "2" },
        encoding: "utf8",
      },
    );
    const events = JSON.parse(out.trim().split("\n").pop() ?? "[]") as TraceEvent[];
    const progress = events.filter((e) => e.kind === "thought" && e.done === false);
    assert.ok(progress.length > 0, "应收到进度事件");

    // 关键断言：一旦出现过失败提示，之后所有进度事件都不能再是"正在调用模型"
    const firstFailIdx = progress.findIndex((e) => /LLM 请求失败/.test(e.text));
    assert.ok(firstFailIdx >= 0, `应出现「LLM 请求失败」，实际：${JSON.stringify(progress.map((e) => e.text))}`);
    const afterFail = progress.slice(firstFailIdx);
    for (const ev of afterFail) {
      assert.match(ev.text, /LLM 请求失败/, `失败后不该回退成「${ev.text}」`);
      assert.equal(ev.name, "状态", "失败提示也是运行状态，不该显示成「思考」");
    }
    // 最终失败那条（done:true）也要说清楚是 LLM 请求失败
    const finalFail = events.filter((e) => e.kind === "thought" && e.done === true);
    assert.equal(finalFail.length, 1);
    assert.match(finalFail[0].text, /LLM 请求失败/);
    assert.equal(finalFail[0].name, "状态");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
