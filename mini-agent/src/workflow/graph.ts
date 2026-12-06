import {
  StateGraph, Annotation, START, END, interrupt, isGraphInterrupt,
  messagesStateReducer, REMOVE_ALL_MESSAGES, 
  type TimeoutPolicy, type RetryPolicy
} from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { RemoveMessage, trimMessages, type ToolCall,
  type BaseMessage, type ToolMessage, AIMessage } from "@langchain/core/messages";
import {
  model, summaryModel, MAX_STEPS,
  KEEP_MESSAGES, WRITE_TOOLS, TOKEN_LIMIT,
} from "./config.js";

import { withHeartbeat } from "../util.js";
import { extraBodyFor } from "../config.js";
import { emitTrace } from "../trace.js";


let contextRunCount = 0;
let agentRunCount = 0;

/* ================= 通用限流重试工具 ================= */
async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    initialIntervalMs?: number;
    onWait?: (attempt: number, waitMs: number) => void; // 每次等待前触发
    onFinalFail?: (err: any) => void; // 最终重试耗尽触发
  } = {}
): Promise<T> {
  const { maxRetries = 10, initialIntervalMs = 10000, onWait, onFinalFail } = options;
  let attempt = 0;
  let interval = initialIntervalMs;

  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      const isRateLimit =
        err?.status === 429 ||
        err?.code === "MODEL_RATE_LIMIT" ||
        err?.name === "RateLimitCapacityError" ||
        typeof err?.message === "string" && (
          err.message.includes("429") ||
          err.message.includes("访问量过大") ||
          err.message.includes("rate limit")
        );

      attempt++;
      if (!isRateLimit || attempt > maxRetries) {
        if (isRateLimit && onFinalFail) onFinalFail(err);
        throw err;
      }

      const jitter = Math.random() * 2000;
      const waitMs = interval + jitter;
      
      // 触发等待回调，通知上层
      onWait?.(attempt, waitMs);
      console.log(`⏱️  模型触发限流，第 ${attempt} 次等待 ${Math.round(waitMs / 1000)}s 后重试...`);
      
      await new Promise(resolve => setTimeout(resolve, waitMs));
      interval *= 2;
    }
  }
}


/* ================= 流式调用封装 ================= */
type StreamChunk = {
  type: "text" | "thinking";
  delta: string;
  fullText: string;
};

/**
 * 流式调用模型，触发增量回调；最终返回与 invoke 结构一致的 AIMessage
 * 思考字段适配 GLM 系列，其他模型可自行调整提取逻辑
 */

async function completeStream(
  modelInstance: any,
  messages: any[],
  config: any,
  onStream?: (chunk: StreamChunk) => void
): Promise<AIMessage> {
  const chunks = await modelInstance.stream(messages, config);

  let fullText = "";
  let fullThinking = "";
  let responseMetadata: Record<string, any> = {};
  let additionalKwargs: Record<string, any> = {};

  // 按索引聚合工具调用增量
  const toolCallBuffer: Array<{
    id?: string;
    name: string;
    args: string;
    type: "tool_call";
  }> = [];

  for await (const chunk of chunks) {
    // 1. 正文增量
    const textDelta = typeof chunk.content === "string" ? chunk.content : "";
    if (textDelta) {
      fullText += textDelta;
      onStream?.({ type: "text", delta: textDelta, fullText });
    }

    // 2. 思考内容增量
    const thinkDelta =
      chunk?.additional_kwargs?.thinking_content ||
      chunk?.reasoning_content ||
      chunk?.thinking_content ||
      "";
    if (thinkDelta) {
      fullThinking += thinkDelta;
      onStream?.({ type: "thinking", delta: thinkDelta, fullText: fullThinking });
    }

    // 3. 工具调用增量按索引手动合并
    const tcChunks = chunk.tool_call_chunks ?? chunk.additional_kwargs?.tool_calls ?? [];
    for (const tc of tcChunks) {
      const idx = tc.index ?? 0;
      if (!toolCallBuffer[idx]) {
        toolCallBuffer[idx] = { id: "", name: "", args: "", type: "tool_call" };
      }
      if (tc.id) toolCallBuffer[idx].id = tc.id;
      if (tc.name) toolCallBuffer[idx].name += tc.name;
      if (tc.args) toolCallBuffer[idx].args += tc.args;
    }

    // 4. 保留元数据
    if (chunk.response_metadata) {
      responseMetadata = { ...responseMetadata, ...chunk.response_metadata };
    }
    if (chunk.additional_kwargs) {
      additionalKwargs = { ...additionalKwargs, ...chunk.additional_kwargs };
    }
  }

  // 构造标准 tool_calls（args 转成对象）
  const tool_calls: ToolCall[] = toolCallBuffer
    .filter(tc => tc.name)
    .map(tc => ({
      id: tc.id || "",
      name: tc.name,
      args: (() => {
        try {
          return JSON.parse(tc.args || "{}");
        } catch {
          return {};
        }
      })(),
      type: "tool_call" as const,
    }));

  // 返回与 invoke 完全一致的标准 AIMessage
  return new AIMessage({
    content: fullText,
    tool_calls,
    additional_kwargs: {
      ...additionalKwargs,
      thinking_content: fullThinking,
    },
    response_metadata: responseMetadata,
  });
}

/* ================= 状态定义 ================= */
export type Evidence = { runs: number; lastOk: boolean | null; lastCmd: string };
export type Meta = {
  toolCalls: number; writes: number; commandRuns: number;
  evidence: Evidence; seen: Record<string, number>; lastText: string;
};
export type Approval = "pending" | "approved" | "rejected";

const messagesChannel = Annotation<BaseMessage[]>({
  value: messagesStateReducer,
  default: () => [],
});

export const AgentState = Annotation.Root({
  messages: messagesChannel,
  sysPrompt: Annotation<string>({
    value: (_prev, next) => next,
    default: () => "",
  }),
  summary: Annotation<string>({
    value: (_prev, next) => next,
    default: () => "",
  }),
  step: Annotation<number>({
    value: (_prev, next) => next,
    default: () => 0,
  }),
  status: Annotation<string>({
    value: (_prev, next) => next,
    default: () => "running",
  }),
  approval: Annotation<Approval>({
    value: (_prev, next) => next,
    default: () => "pending",
  }),
  deepThink: Annotation<boolean>({
    value: (_prev, next) => next ?? _prev,
    default: () => false,
  }),
  meta: Annotation<Meta>({
    value: (prev, next) => ({
      ...prev,
      ...next,
      evidence: { ...prev.evidence, ...(next?.evidence ?? {}) },
      seen: { ...prev.seen, ...(next?.seen ?? {}) },
    }),
    default: () => ({
      toolCalls: 0, writes: 0, commandRuns: 0,
      evidence: { runs: 0, lastOk: null, lastCmd: "" },
      seen: {}, lastText: "",
    }),
  }),
});

/* ================= token 估算 ================= */
function estimateTokens(msgs: BaseMessage[]): number {
  let chars = 0;
  for (const m of msgs) {
    const c = m.content as any;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) chars += (p?.text?.length ?? 0) + (p?.image_url ? 1200 : 0);
    }
    chars += 8;
  }
  return Math.ceil(chars / 4);
}

function findBoundary(msgs: BaseMessage[], keep: number): number {
  let i = Math.max(0, msgs.length - keep);
  while (i > 0 && i < msgs.length) {
    if (msgs[i].getType() === "human") break;
    i--;
  }
  return i;
}

/* ================= 节点1：上下文治理 ================= */
async function contextNode(state: typeof AgentState.State, config: any) {
  console.log(`🔍 contextNode 第 ${++contextRunCount} 次执行`);
  if (state.step >= MAX_STEPS) return { step: state.step + 1, status: "max_steps" };

  // 深度思考模式下额外预留输出空间
  const reserveOutput = state.deepThink ? 8192 : 4096;
  const tokenLimit = Math.floor((TOKEN_LIMIT - reserveOutput) * 0.9);
  const msgs = state.messages;
  if (estimateTokens(msgs) < tokenLimit) return { step: state.step + 1 };

  const boundary = findBoundary(msgs, KEEP_MESSAGES);
  const cut = boundary > 0 ? boundary : Math.max(0, msgs.length - KEEP_MESSAGES);
  if (cut <= 0) return { step: state.step + 1 };

  const old = msgs.slice(0, cut);
  let kept = msgs.slice(cut);

  // 摘要时过滤思考过程，只保留结论
  const plain = old
    .filter(m => m.getType() !== "system" || !m.content.toString().startsWith("【历史摘要】"))
    .map((m) => {
      const text = typeof m.content === "string" ? m.content : "[多模态]";
      return `${m.getType()}: ${text.slice(0, 400)}`;
    })
    .join("\n");

  let merged = state.summary;
  if (plain.trim()) {
    const res = await withHeartbeat("正在压缩对话历史", () =>
      withRateLimitRetry(() => summaryModel.invoke([
        { role: "system", content: "压缩对话历史为要点，保留：事实、修改文件、验证结果、未解决问题。忽略思考过程、重试、临时报错。" },
        { role: "user", content: plain.slice(0, 20000) },
      ]))
    );
    merged = [state.summary, String(res.content)].filter(Boolean).join("\n\n");
  }

  if (estimateTokens(kept) > tokenLimit) {
    kept = await trimMessages(kept, {
      maxTokens: tokenLimit,
      strategy: "last",
      includeSystem: false,
      startOn: "human",
      endOn: ["human", "tool"],
      tokenCounter: (m) => estimateTokens(m),
    });
  }

  return {
    messages: [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...kept],
    summary: merged,
    step: state.step + 1,
  };
}

/* ================= 节点2：模型调用 ================= */
//放buildGraph里了,便于闭包调用tools

async function agentNode(state: typeof AgentState.State, config: any) {
    console.log(`🔍 agentNode 第 ${++agentRunCount} 次执行`);
    if (config?.configurable?.signal?.aborted) return { status: "aborted" };
    if (state.step >= MAX_STEPS) return { status: "max_steps" };

    const sys =
      state.sysPrompt +
      (state.summary ? `\n\n## 历史摘要（旧消息已压缩）\n${state.summary}` : "");

    // 深度思考决策
    const runtimeDeepThink = config?.configurable?.deepThink;
    const baseDeepThink = runtimeDeepThink ?? state.deepThink ?? false;
    const autoDeepThink = state.meta.evidence.lastOk === false;
    const forceDeepThink = baseDeepThink || autoDeepThink;

    const modelName = (model as any).modelName || "glm-4.7-flash";
    const extraParams = extraBodyFor(modelName, forceDeepThink);

    const onStream = config?.configurable?.onStream;
    const enableStream = config?.configurable?.streamOutput ?? true;
    const tools = config?.configurable?.tools ?? [];
    if (tools.length === 0) {
      console.warn(`⚠️ agentNode 没有可用工具，可能导致模型无法执行操作`);
    }

    try {
      const invokeFn = () => {
        const messages = [{ role: "system", content: sys }, ...state.messages] as any;
        const mergedConfig = { ...config, ...extraParams, tools};
        if (enableStream && onStream) {
          return completeStream(model, messages, mergedConfig, onStream);
        }
        return model.invoke(messages, mergedConfig);
      };

      // 带心跳刷新的限流重试：等待期间定时刷心跳，避免 idle 超时
      // agentNode 内部，调用 withRateLimitRetry 的地方
      const streamId = `rate-limit-${Date.now()}`;

      const res = await withHeartbeat("正在调用模型", () =>
          withRateLimitRetry(invokeFn, {
            maxRetries: 6,
            initialIntervalMs: 1500,
            // 每次限流等待都发 trace 通知前端
            onWait: (attempt, waitMs) => {
              emitTrace({
                kind: "thought",
                id: streamId,
                text: `模型触发限流，第 ${attempt} 次等待 ${Math.round(waitMs / 1000)} 秒后重试...\n`,
                append: true,
                done: false,
              });
            },
            // 重试耗尽失败也发通知
              onFinalFail: (err) => {
                emitTrace({
                  kind: "thought",
                  id: streamId,
                  text: `\n模型限流重试失败：${err?.message || "未知错误"}`,
                  append: false,
                  done: true,
                });
              }
            })
      );
      console.log(`${new Date().toISOString()} ✅ 模型调用成功，返回 ${res.tool_calls?.length ?? 0} 个工具调用`);
      // ========== 新增：发送工具调用 action trace ==========
      if (res.tool_calls?.length) {
        for (const tc of res.tool_calls) {
          emitTrace({
            kind: "action",
            id: tc.id,
            name: tc.name,
            text: JSON.stringify(tc.args),
          });
        }
      }
      return {
        messages: [res],
        status: res.tool_calls?.length ? "running" : "done",
        deepThink: forceDeepThink,
        meta: {
          lastText: typeof res.content === "string" ? res.content : state.meta.lastText,
        },
      };
    } catch (err: any) {
      // 中断/超时/限流耗尽都正常返回状态，不崩溃
      const errMsg = err?.message || String(err);
      // 过滤掉 LangChain 自动拼接的故障排查链接，只保留干净错误
      const cleanMsg = errMsg.replace(/\n?Troubleshooting URL:.*$/s, "").trim();
      const finalText = `模型调用失败：${cleanMsg}`;
      const isAbort = err?.name === "AbortError" || err?.message?.includes("aborted");
      const isTimeout = err?.name === "NodeTimeoutError" || err?.message?.includes("timeout");
      console.error(`❌ 模型调用失败: ${errMsg}`);
      return {
        messages: [new AIMessage({ content: finalText })],
        status: isAbort || isTimeout ? "llm_error" : "rate_limited",
        deepThink: forceDeepThink,
        meta: { ...state.meta, lastText: `模型调用失败：${errMsg}` },
      };
    }
  }

/* ================= 节点3：审批 ================= */
async function approveNode(state: typeof AgentState.State, config: any) {
  const last: any = state.messages.at(-1);
  const calls: any[] = last?.tool_calls ?? [];
  const risky = calls.filter((c) => WRITE_TOOLS.has(c.name));

  if (!risky.length || config?.configurable?.autoApprove) {
    return { approval: "approved" as Approval };
  }

  const decision: any = await interrupt({
    kind: "approval",
    tools: risky.map((c) => ({ name: c.name, args: c.args })),
    message: `以下写操作需要确认：${risky.map((c) => c.name).join(", ")}`,
  });

  const approved =
    decision === true ||
    decision?.approved === true ||
    decision === "approve" ||
    decision === "approved";

  if (!approved) {
    const rejects: ToolMessage[] = risky.map(
      (c) =>
        ({
          role: "tool",
          tool_call_id: c.id,
          content: "[已拒绝] 用户未批准该操作，请换方案或说明阻塞点。",
        }) as unknown as ToolMessage,
    );
    return { messages: rejects, approval: "rejected" as Approval };
  }
  return { approval: "approved" as Approval };
}

/* ================= 节点4：工具执行 ================= */
function buildToolsNode(tools: any[]) {
  const toolNode = new ToolNode(tools, {
    handleToolErrors: true
  });
  return async function toolsNode(state: typeof AgentState.State, config: any) {
    const last: any = state.messages.at(-1);
    const calls: any[] = last?.tool_calls ?? [];

    const out: any = await toolNode.invoke(state, config);
    const newMsgs: ToolMessage[] = (out?.messages ?? []) as ToolMessage[];

    // ========== 新增：发送工具返回 observation trace ==========
    for (const call of calls) {
      const res = newMsgs.find((m) => m.tool_call_id === call.id);
      if (res) {
        const text = typeof res.content === "string"
          ? res.content
          : JSON.stringify(res.content ?? "");
        emitTrace({
          kind: "observation",
          id: call.id,
          name: call.name,
          text,
          ok: !text.startsWith("[已拒绝]") && !text.startsWith("[错误]"),
        });
      }
    }

    const meta: Meta = { ...state.meta, seen: { ...state.meta.seen } };
    for (const call of calls) {
      const fn = call.name;
      const res = newMsgs.find((m) => m.tool_call_id === call.id);
      const text =
        typeof res?.content === "string" ? res.content : JSON.stringify(res?.content ?? "");

      meta.toolCalls++;
      const key = `${fn}:${JSON.stringify(call.args)}`;
      meta.seen[key] = (meta.seen[key] ?? 0) + 1;

      if (["write_file", "edit_file", "delete_file"].includes(fn) && text.startsWith("已")) {
        meta.writes++;
        meta.evidence = { runs: 0, lastOk: null, lastCmd: "" };
      }
      if (fn === "run_command" && !text.startsWith("[已拒绝]")) {
        const failed = /^\[(命令失败|工具错误|参数错误)/.test(text);
        const bg = /^\[已在后台/.test(text);
        meta.commandRuns++;
        meta.evidence = {
          runs: meta.evidence.runs + 1,
          lastOk: bg ? null : !failed,
          lastCmd: String(call.args?.command ?? ""),
        };
      }
    }

    const stuck = Object.values(meta.seen).some((v) => v >= 5);
    return { meta, status: stuck ? "stuck" : "running" };
  };
}

/* ================= 图装配 ================= */
export function buildGraph(tools: any[],checkpointer?:any) {
  const toolsNode = buildToolsNode(tools);
  const afterAgent = (s: typeof AgentState.State) => {
    if (["done", "rate_limited", "max_steps", "aborted", "stuck"].includes(s.status)) return END;
    const last: any = s.messages.at(-1);
    console.log(`🔍 afterAgent: status=${s.status}, last message:${last?.content}, tool_calls=${last?.tool_calls?.length ?? 0}`);
    return last?.tool_calls?.length ? "approve" : END;
  };
  const afterApprove = (s: typeof AgentState.State) =>
    s.approval === "rejected" ? "agent" : "tools";

  return new StateGraph(AgentState)
    .addNode("context", contextNode)
    .addNode("agent", agentNode, {
      // 节点级只留 1 次兜底，处理网络闪断，不负责限流
      retryPolicy: {
        maxAttempts: 1,
        initialInterval: 2000,
        backoffFactor: 1.5,
        jitter: true
      } satisfies RetryPolicy,
      // 只保留总运行超时，去掉空闲超时
      timeout: {
        runTimeout: 600 * 1000, // 10 分钟总兜底
      } satisfies TimeoutPolicy
    })
    .addNode("approve", approveNode)
    .addNode("tools", toolsNode)
    .addEdge(START, "context")
    .addEdge("context", "agent")
    .addConditionalEdges("agent", afterAgent, { approve: "approve", [END]: END })
    .addConditionalEdges("approve", afterApprove, { agent: "agent", tools: "tools" })
    .addEdge("tools", "context")
    .compile({ checkpointer});
}

export { isGraphInterrupt };
