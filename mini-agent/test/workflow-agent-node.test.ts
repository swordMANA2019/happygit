import { test } from "node:test";
import assert from "node:assert/strict";
import { HumanMessage } from "@langchain/core/messages";
import { agentNode, AgentState } from "../src/workflow/graph.js";

/**
 * 回归测试：agentNode 的 catch 分支必须按原因分流状态。
 *
 * 背景：catch 里算出了 isAbort / isTimeout 却从未使用，无条件返回 "llm_error"。
 * 后果是用户按 Ctrl-C 中断时，图把状态写成 llm_error，afterAgent 据此走 END，
 * runAgent 拿到 final.status === "llm_error" 后不会进入 signal.aborted 分支
 * （那条只在 app.invoke 抛异常时才走），于是"用户主动取消"被报成"模型调用失败"。
 *
 * 期望：中断 → aborted；超时 → llm_error（与 native 的 classifyLlmError 一致，
 * 但文案要说清是超时）；其他 → llm_error。
 *
 * 模型通过 config.configurable.model 注入，不改动生产代码里的模块级单例。
 */

type AgentStateT = typeof AgentState.State;

/** 构造一份最小可用的图状态 */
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

/** 让模型调用直接抛指定错误；关掉流式，走 invoke 分支 */
function configThrowing(err: unknown) {
  return {
    configurable: {
      streamOutput: false,
      tools: [],
      signal: undefined,
      model: {
        modelName: "stub",
        invoke: async () => {
          throw err;
        },
      },
    },
  };
}

test("用户中断（AbortError）→ status=aborted，文案为已中断", async () => {
  const err = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  const out = await agentNode(stateWith(), configThrowing(err));
  assert.equal(out.status, "aborted");
  const content = String(out.messages[0].content);
  assert.match(content, /已中断/);
  assert.doesNotMatch(content, /模型调用失败/);
});

test("中断（message 含 aborted，无 AbortError 名）也判为 aborted", async () => {
  const out = await agentNode(stateWith(), configThrowing(new Error("request aborted by user")));
  assert.equal(out.status, "aborted");
});

test("超时（NodeTimeoutError）→ status=llm_error，但文案说明是超时", async () => {
  const err = Object.assign(new Error("timed out after 60000ms"), { name: "NodeTimeoutError" });
  const out = await agentNode(stateWith(), configThrowing(err));
  assert.equal(out.status, "llm_error");
  assert.match(String(out.messages[0].content), /模型响应超时/);
});

test("其他错误（鉴权失败）→ status=llm_error，文案为模型调用失败", async () => {
  const err = Object.assign(new Error("401 Unauthorized"), { status: 401 });
  const out = await agentNode(stateWith(), configThrowing(err));
  assert.equal(out.status, "llm_error");
  assert.match(String(out.messages[0].content), /模型调用失败/);
});

test("LangChain 的 Troubleshooting URL 被过滤，且 messages 与 meta.lastText 一致", async () => {
  const err = new Error("boom\n\nTroubleshooting URL: https://example.com/troubleshoot");
  const out = await agentNode(stateWith(), configThrowing(err));
  const content = String(out.messages[0].content);
  assert.doesNotMatch(content, /Troubleshooting URL/);
  // 此前 meta.lastText 用未过滤的 errMsg，与 messages 不一致
  assert.equal(out.meta?.lastText, content);
});

test("signal 已中断时提前返回 aborted，不调用模型", async () => {
  let called = false;
  const ac = new AbortController();
  ac.abort();
  const out = await agentNode(stateWith(), {
    configurable: {
      streamOutput: false,
      tools: [],
      signal: ac.signal,
      model: {
        modelName: "stub",
        invoke: async () => {
          called = true;
          throw new Error("should not be called");
        },
      },
    },
  });
  assert.equal(out.status, "aborted");
  assert.equal(called, false);
});
