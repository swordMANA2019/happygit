import {
  StateGraph, Annotation, START, END, interrupt, isGraphInterrupt,
  messagesStateReducer, REMOVE_ALL_MESSAGES, 
  type TimeoutPolicy, type RetryPolicy
} from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import type { ChatOpenAI } from "@langchain/openai";
import { RemoveMessage, trimMessages, type ToolCall,
  type BaseMessage, ToolMessage, AIMessage, HumanMessage } from "@langchain/core/messages";
import {
  model, summaryModel, MAX_STEPS,
  KEEP_MESSAGES, TOKEN_LIMIT,
  SUMMARIZE_AT, PRECOMPUTE_AT,
} from "./config.js";
import {
  estimateTokens, planCompaction, summarizeOldMessages, compactSummary,
  renderSummaryHead, withRateLimitRetry, throttleModelCall, noteRateLimit,
} from "./memory.js";

import { withHeartbeat } from "../util.js";
import { extraBodyFor, HEARTBEAT_MS } from "../config/config.js";
import { emitTrace, emitToolAction, emitToolObservation, isSubAgent } from "../trace.js";
import { type ToolCtx } from "../tools/context.js";
import { WRITE_SET } from "../tools/dispatch.js";
import { resolvePath } from "../guard.js";
import { classify, decide, type Action, type FileOp } from "../policy.js";
import { classifyCommand } from "../checks.js";
import type { ApprovalRequest, ApprovalVerdict } from "../type.js";


let contextRunCount = 0;
let agentRunCount = 0;

/* 限流工具与摘要算法已迁至 ./memory.js，此处 re-export 保持既有导入路径可用 */
export {
  noteRateLimit,
  resetThrottleState,
  throttleModelCall,
  withRateLimitRetry,
  parseRetryAfter,
  abortableSleep,
  estimateTokens,
  planCompaction,
  renderForSummary,
  renderOldMessages,
  splitChunks,
  resetSummaryState,
  summarizeOldMessages,
  compactSummary,
  renderSummaryHead,
} from "./memory.js";


/* ================= 流式调用封装 ================= */
/**
 * 流式调用模型，把增量拼成完整响应；最终返回与 invoke 结构一致的 AIMessage。
 *
 * 与 native 的流式循环（native/agent.ts 的 for await chunk）一样：这里【只累积、不发射】。
 * 流式只用来避免长响应被网关超时截断，以及拿到更完整的工具调用分片；
 * 发给前端的 thought 由 agentNode 在拿到完整响应后一次性发（见那里的 emitTrace）。
 * 思考字段适配 GLM 系列，其他模型可自行调整提取逻辑
 */

async function completeStream(
  modelInstance: any,
  messages: any[],
  config: any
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
    nameKw: string;
    args: string;
    type: "tool_call";
  }> = [];

  for await (const chunk of chunks) {
    // 1. 正文增量
    const textDelta = typeof chunk.content === "string" ? chunk.content : "";
    if (textDelta) {
      fullText += textDelta;
    }

    // 2. 思考内容增量
    const thinkDelta =
      chunk?.additional_kwargs?.thinking_content ||
      chunk?.reasoning_content ||
      chunk?.thinking_content ||
      "";
    if (thinkDelta) {
      fullThinking += thinkDelta;
    }

    // 3. 工具调用增量按索引手动合并
    // 两个来源是【同一份数据的两种表示】，不能都拼接（会得到 '{"a":1}{"a":1}' 这种非法 JSON）：
    //   - tool_call_chunks 在 OpenAI 原始格式下是【空数组】而不是 undefined，用 ?? 不会回退；
    //   - 更常见的是 tool_call_chunks 只带 name（args 为空串），真正的参数在
    //     additional_kwargs.tool_calls 里。若按"chunks 非空就只用 chunks"判断，参数会整段丢失，
    //     最终 args 变成 {}（UI 上就是 `read_file {}`）。
    // 所以：名字两个来源都收（分片累积，最后取较长的）；参数优先取 chunks，chunks 这一块没给才用 kwargs。
    const chunkCalls = chunk.tool_call_chunks ?? [];
    const kwargCalls = chunk.additional_kwargs?.tool_calls ?? [];
    const mergeOne = (tc: any, nameSlot: "name" | "nameKw", allowArgs: boolean) => {
      const idx = tc.index ?? 0;
      if (!toolCallBuffer[idx]) {
        toolCallBuffer[idx] = { id: "", name: "", nameKw: "", args: "", type: "tool_call" };
      }
      if (tc.id) toolCallBuffer[idx].id = tc.id;
      // OpenAI 原始格式把名字/参数放在 function 里
      const fn = (tc as { function?: { name?: string; arguments?: unknown } }).function;
      const name = tc.name ?? fn?.name;
      if (name) toolCallBuffer[idx][nameSlot] += name;
      if (!allowArgs) return;
      // 参数可能是字符串增量，也可能已经是对象（部分后端直接给对象）：
      // 对象必须序列化后再拼，否则 += 会得到 "[object Object]"。
      const rawArgs = tc.args ?? fn?.arguments;
      if (rawArgs !== undefined && rawArgs !== null && rawArgs !== "") {
        toolCallBuffer[idx].args += typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
      }
    };
    // 先看 chunks 这一块有没有给出参数；没有才回退到 kwargs，避免同一份参数被拼两遍
    const chunkHasArgs = chunkCalls.some((tc: any) => {
      const v = tc.args ?? (tc as { function?: { arguments?: unknown } }).function?.arguments;
      return v !== undefined && v !== null && v !== "";
    });
    for (const tc of chunkCalls) mergeOne(tc, "name", true);
    for (const tc of kwargCalls) mergeOne(tc, "nameKw", !chunkHasArgs);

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
    // 名字可能来自 tool_call_chunks 或 additional_kwargs.tool_calls，取累积更完整的那个
    .map(tc => ({ ...tc, name: tc.name.length >= tc.nameKw.length ? tc.name : tc.nameKw }))
    .filter(tc => tc.name)
    .map(tc => ({
      id: tc.id || "",
      name: tc.name,
      args: (() => {
        const raw = tc.args.trim();
        if (!raw) return {};
        try {
          const parsed: unknown = JSON.parse(raw);
          // 后端偶尔把参数包成字符串（"{\"path\":\"a\"}"），再解一层
          if (typeof parsed === "string") {
            try {
              const twice: unknown = JSON.parse(parsed);
              if (twice && typeof twice === "object") return twice as Record<string, unknown>;
            } catch {
              /* 不是双层编码，按原样返回 */
            }
          }
          return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        } catch {
          // 解析失败不要静默变成 {}：把原始串留在 _raw 里，UI 至少能看到模型到底发了什么
          return { _raw: raw };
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
export type Evidence = { runs: number; lastOk: boolean | null; lastCmd: string; behavioralRuns?: number; behavioralOk?: boolean | null };
export type Meta = {
  toolCalls: number; writes: number; commandRuns: number;
  evidence: Evidence; seen: Record<string, number>; lastText: string;
};
export type Approval = "pending" | "approved" | "rejected";

export const messagesChannel = Annotation<BaseMessage[]>({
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

/* ================= 节点1：上下文治理 ================= */
async function contextNode(state: typeof AgentState.State, config: any) {
  console.log(`🔍 contextNode 第 ${++contextRunCount} 次执行`);
  if (state.step >= MAX_STEPS) return { step: state.step + 1, status: "max_steps" };

  const signal: AbortSignal | undefined = config?.configurable?.signal;
  if (signal?.aborted) return { status: "aborted" };

  // 深度思考模式下额外预留输出空间
  const reserveOutput = state.deepThink ? 8192 : 4096;
  const tokenLimit = Math.floor((TOKEN_LIMIT - reserveOutput) * SUMMARIZE_AT);
  const msgs = state.messages;

  // P2 轻量版：还没到触发线，但已接近（>= 提前线）时，先把摘要算好存进 state.summary，
  // 下一轮真正超限时直接复用，避免"超限那一轮"现场等摘要。纯函数式，不引入并发。
  if (estimateTokens(msgs) < tokenLimit) {
    const early = await maybePrecomputeSummary(state, tokenLimit, signal);
    return early ? { ...early, step: state.step + 1 } : { step: state.step + 1 };
  }

  // P1.5：按回合边界切分（对齐 native 的 planCompaction），而不是按消息条数，
  // 避免把 assistant.tool_calls 和它的 tool 回复拆到两侧。
  const plan = planCompaction(msgs, KEEP_MESSAGES);
  if (!plan || plan.cut <= 0) return { step: state.step + 1 };

  const old = msgs.slice(0, plan.cut);
  let kept = msgs.slice(plan.cut);

  // 摘要失败返回 null，此时 merged 保持原值，后续靠 trimMessages 硬裁兜底
  const fresh = await summarizeOldMessages(old, signal);
  let merged = fresh
    ? [state.summary, fresh].filter(Boolean).join("\n\n")
    : state.summary;
  merged = await compactSummary(merged, signal);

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

  // 摘要作为一条 user 消息注入到 kept 之前，而不是拼进 system prompt：
  // system prompt 每轮变化会让前缀缓存全部失效，而摘要恰恰是每轮都在变的。
  const head = renderSummaryHead(merged, old.length);

  return {
    messages: [new RemoveMessage({ id: REMOVE_ALL_MESSAGES }), ...head, ...kept],
    summary: merged,
    step: state.step + 1,
  };
}

/**
 * P2 轻量版：接近触发线时提前生成摘要，结果存进 state.summary 供下一轮复用。
 *
 * 只在"已过提前线、且本轮还没算过"时动手；算不出来（失败/无旧消息）就返回 null，
 * 让 contextNode 走原来的"什么都不做"路径，不影响主流程。
 */
async function maybePrecomputeSummary(
  state: typeof AgentState.State,
  tokenLimit: number,
  signal: AbortSignal | undefined
): Promise<{ summary: string } | null> {
  const used = estimateTokens(state.messages);
  if (used < tokenLimit * PRECOMPUTE_AT) return null;

  const plan = planCompaction(state.messages, KEEP_MESSAGES);
  if (!plan || plan.cut <= 0) return null;

  const fresh = await summarizeOldMessages(state.messages.slice(0, plan.cut), signal);
  if (!fresh) return null;

  const merged = [state.summary, fresh].filter(Boolean).join("\n\n");
  return { summary: await compactSummary(merged, signal) };
}

/* ================= 节点2：模型调用 ================= */
//放buildGraph里了,便于闭包调用tools

export async function agentNode(state: typeof AgentState.State, config: any) {
    console.log(`🔍 agentNode 第 ${++agentRunCount} 次执行`);
    if (config?.configurable?.signal?.aborted) return { status: "aborted" };
    if (state.step >= MAX_STEPS) return { status: "max_steps" };

    // 摘要已作为一条 user 消息注入 messages（见 contextNode），不再拼进 system prompt：
    // system 每轮保持稳定，才能命中服务端前缀缓存。
    const sys = state.sysPrompt;

    // 深度思考决策
    const runtimeDeepThink = config?.configurable?.deepThink;
    const baseDeepThink = runtimeDeepThink ?? state.deepThink ?? false;
    const autoDeepThink = state.meta.evidence.lastOk === false;
    const forceDeepThink = baseDeepThink || autoDeepThink;

    // 模型实例：默认用 config.ts 的单例；调用方可通过 configurable.model 注入
    // （子图/测试用），避免为可测性把模块级单例改成可变全局。
    const llm: ChatOpenAI = config?.configurable?.model ?? model;
    const modelName = llm.model || "glm-4.7-flash";
    const extraParams = extraBodyFor(modelName, forceDeepThink);

    const enableStream = config?.configurable?.streamOutput ?? true;
    const tools = config?.configurable?.tools ?? [];
    // 子 Agent（delegate 起的只读子图）的 trace 不混进主对话
    const depth = config?.configurable?.depth ?? 0;
    if (tools.length === 0) {
      console.warn(`⚠️ agentNode 没有可用工具，可能导致模型无法执行操作`);
    }

    try {
      const invokeFn = () => {
        const messages = [{ role: "system", content: sys }, ...state.messages] as any;
        const mergedConfig = { ...config, ...extraParams, tools};
        if (enableStream) {
          return completeStream(llm, messages, mergedConfig);
        }
        return llm.invoke(messages, mergedConfig);
      };

      // 主动节流：两次模型调用之间留最小间隔，从源头减少 429
      await throttleModelCall(config?.configurable?.signal);

      // 带心跳刷新的限流重试：等待期间定时刷心跳，避免 idle 超时
      // agentNode 内部，调用 withRateLimitRetry 的地方
      const streamId = `rate-limit-${Date.now()}`;
      // 模型调用期间前端不能一片空白：每 HEARTBEAT_MS 把当前状态推到状态栏。
      // 用同一条 live thought（done:false）反复覆盖，不往时间线里堆记录。
      const waitingThought = (text: string) => {
        if (isSubAgent(depth)) return;
        // name 用"状态"而不是默认的"思考"：这是运行状态（调用中/失败重试），
        // 不是模型在想什么，归到"思考"下面会让人误以为 agent 在正常干活。
        // thought 平时不用 name（那是 action/observation 的工具名），这里借它当分类标签。
        emitTrace({ kind: "thought", step: state.step, id: streamId, name: "状态", text, append: false, done: false });
      };
      // 重试次数与 native 一致（AGENT_LLM_RETRIES，默认 4）：429 多半是额度用尽，
      // 让用户干等几分钟再失败，不如早点给出结论。
      const maxRetries = Number(process.env.AGENT_LLM_RETRIES ?? 4);
      // 终端那行"⏳ 正在调用模型…"由 withHeartbeat 打印；这里只负责推前端。
      const waitT0 = Date.now();
      // 一旦请求失败过，状态栏就停在"LLM 请求失败"上，不再回退成"正在调用模型"——
      // 否则用户看到的是"已等待 60s"，像是 agent 在正常干活，其实一直在重试。
      let failed = false;
      let retryNote = "";
      const waitTimer = setInterval(() => {
        if (failed) {
          // 失败后只更新"已等待 Ns"，让用户知道还在重试，但状态明确是失败
          waitingThought(retryNote || `LLM 请求失败，已等待 ${Math.round((Date.now() - waitT0) / 1000)}s`);
          return;
        }
        waitingThought(`正在调用模型…已等待 ${Math.round((Date.now() - waitT0) / 1000)}s`);
      }, HEARTBEAT_MS);
      waitTimer.unref?.();
      let res: Awaited<ReturnType<typeof invokeFn>>;
      try {
        res = await withHeartbeat("正在调用模型", () =>
          withRateLimitRetry(invokeFn, {
            maxRetries,
            signal: config?.configurable?.signal,
            // 每次限流等待都发 trace 通知前端（子 Agent 静默）
            onWait: (attempt, waitMs) => {
              // 记录限流事件：后续调用据此启用自适应节流
              noteRateLimit();
              failed = true;
              retryNote = `LLM 请求失败，${(waitMs / 1000).toFixed(1)}s 后重试 ${attempt}/${maxRetries}…`;
              waitingThought(retryNote);
            },
            // 重试耗尽：把"为什么失败"说清楚，然后让异常继续往上抛（agentNode 的 catch 会转成 llm_error）
            onFinalFail: (err) => {
              failed = true;
              retryNote = "";
              if (isSubAgent(depth)) return;
              emitTrace({
                kind: "thought",
                step: state.step,
                id: streamId,
                text: `LLM 请求失败（限流或额度用尽）：${err?.message || "未知错误"}`,
                name: "状态",
                append: false,
                done: true,
              });
            }
          })
        );
      } finally {
        clearInterval(waitTimer);
      }
      console.log(`${new Date().toISOString()} ✅ 模型调用成功，返回 ${res.tool_calls?.length ?? 0} 个工具调用`);
      // thought：模型这一轮的自述 + 思考内容，拿到完整响应后一次性发（与 native/agent.ts 一致）。
      // 子 Agent 静默；没有正文也没有思考时（纯工具调用轮）不发。
      const thoughtText = typeof res.content === "string" ? res.content.trim() : "";
      const thoughtDetail = res.additional_kwargs?.thinking_content;
      if (!isSubAgent(depth) && (thoughtText || thoughtDetail)) {
        emitTrace({
          kind: "thought",
          step: state.step,
          text: thoughtText,
          detail: typeof thoughtDetail === "string" && thoughtDetail ? thoughtDetail : undefined,
        });
      }
      // 工具调用 action trace（子 Agent 静默，参数超长截断，见 trace.ts）
      for (const tc of res.tool_calls ?? []) {
        emitToolAction(depth, state.step, { id: tc.id, name: tc.name, args: tc.args });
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
      // 用户中断与"模型不可用"是两种状态（见 type.ts 的 AgentStatus）：
      // 中断要报 aborted，否则前端会把用户主动取消显示成错误。
      // 超时仍归 llm_error（与 native 的 classifyLlmError 一致），只是文案更准确。
      const isAbort = err?.name === "AbortError" || err?.message?.includes("aborted");
      const isTimeout = err?.name === "NodeTimeoutError" || err?.message?.includes("timeout");
      const reason = isAbort ? "已中断" : isTimeout ? "模型响应超时" : "模型调用失败";
      const text = `${reason}：${cleanMsg}`;
      console.error(`❌ ${reason}: ${errMsg}`);
      return {
        messages: [new AIMessage({ content: text })],
        status: isAbort ? "aborted" : "llm_error",
        deepThink: forceDeepThink,
        meta: { ...state.meta, lastText: text },
      };
    }
  }

/* ================= 节点3：审批 ================= */
/**
 * 审批节点：与 native 引擎共用同一套数据结构——
 *   ctx.approved: Set<string>  已授权文件（绝对路径），跨工具调用保留
 *   ctx.approve:  ApproveFn    询问用户的回调（非图场景直接调用）
 * 图内无法同步阻塞等待用户，因此未授权时用 interrupt() 挂起，由 resumeAgent 恢复。
 * 批准后把路径写入 ctx.approved，fs.gate() 里的 decide(op, ctx.approved) 便会放行，不会重复询问。
 */

/* 审批载荷与决定类型定义在 type.ts（与 AgentResult.approval 同一份契约），此处直接复用 */

/** resumeAgent 恢复时送回的决定 */
type ApprovalDecision = { approved: ApprovalVerdict };

/** 把 resume 值规整成 ApprovalVerdict；无法识别一律按拒绝处理（fail-closed） */
export function parseDecision(raw: unknown): ApprovalVerdict {
  const v =
    raw !== null && typeof raw === "object" && "approved" in raw
      ? (raw as { approved: unknown }).approved
      : raw;
  if (v === true || v === "yes" || v === "approve" || v === "approved") return "approved";
  if (v === "always") return "always";
  return "rejected";
}

/**
 * 用工具调用参数构造一个"预判用"的 FileOp，交给 native 的 classify/decide 做同一套风险判定。
 * 工具执行前拿不到 before/after 内容，这里用空串占位——它只影响 classify 里的 delta 加分（±1），
 * 不改变 deny/ask 的判定方向；真正的精确判定仍由 fs.gate() 在写入时用完整 FileOp 完成。
 */
function precheckOp(ctx: ToolCtx, call: ToolCall): FileOp | null {
  const p = (call.args as { path?: unknown } | undefined)?.path;
  if (typeof p !== "string" || !p) return null;
  const resolved = resolvePath(ctx.root, p, { intent: "write", create: true });
  const action: Action = call.name === "delete_file" ? "delete" : resolved.status === "new" ? "create" : "edit";
  return classify({ path: p, action, before: "", after: "", reason: "", resolved }, ctx.task);
}

/** 拒绝本轮写操作：回填 tool 消息，模型据此换方案 */
export function rejectRisky(risky: ToolCall[]) {
  const rejects: ToolMessage[] = risky.map(
    (c) =>
      new ToolMessage({
        tool_call_id: c.id ?? "",
        content: "[已拒绝] 用户未批准该操作，请换方案或说明阻塞点。",
      }),
  );
  return { messages: rejects, approval: "rejected" as Approval };
}

/** 审批前置判定（纯函数，便于测试）：返回 null 表示需要询问用户，否则直接给出结论 */
export type ApprovalPrecheck =
  | { kind: "allow" }
  | { kind: "reject"; calls: ToolCall[] }
  | { kind: "ask"; calls: ToolCall[] };

export function precheckApproval(
  calls: ToolCall[],
  ctx: ToolCtx | undefined,
  autoApprove: boolean,
): ApprovalPrecheck {
  const risky = calls.filter((c) => WRITE_SET.has(c.name));
  if (!risky.length) return { kind: "allow" };
  if (autoApprove) return { kind: "allow" };
  // 没有 ctx 就无法做路径解析与授权判定：无法安全审批，一律拒绝（fail-closed）
  if (!ctx) return { kind: "reject", calls: risky };

  const deny: ToolCall[] = [];
  const ask: ToolCall[] = [];
  for (const c of risky) {
    const op = precheckOp(ctx, c);
    // 构造不出 FileOp（缺 path 等）→ 无法安全审批，拒绝
    if (!op) {
      deny.push(c);
      continue;
    }
    // 与 native 完全同一套判定：deny 直接拒、allow 直接放、ask 才询问用户
    const d = decide(op, ctx.approved);
    if (d.verdict === "deny") deny.push(c);
    else if (d.verdict === "ask") ask.push(c);
  }
  if (deny.length) return { kind: "reject", calls: deny };
  if (!ask.length) return { kind: "allow" };
  return { kind: "ask", calls: ask };
}

/** approveNode 需要的 configurable 字段（避免 any） */
type ApproveConfig = {
  configurable?: {
    autoApprove?: boolean;
    ctx?: ToolCtx;
  };
};

async function approveNode(state: typeof AgentState.State, config: ApproveConfig) {
  const last = state.messages.at(-1);
  const calls: ToolCall[] = last instanceof AIMessage ? (last.tool_calls ?? []) : [];
  const ctx: ToolCtx | undefined = config?.configurable?.ctx;
  const pre = precheckApproval(calls, ctx, config?.configurable?.autoApprove === true);

  if (pre.kind === "allow") return { approval: "approved" as Approval };
  if (pre.kind === "reject") return rejectRisky(pre.calls);

  // 图内：interrupt() 挂起，等待 resumeAgent 恢复（LangGraph 的异步审批机制）
  // 载荷里带上 policy.classify 产出的真实 FileOp，调用方可直接交给 ApproveFn 展示，无需再解析参数
  // precheckApproval 在 ctx 为空时返回 reject，所以走到 ask 分支时 ctx 必然存在
  if (!ctx) return rejectRisky(pre.calls);
  const ops = pre.calls.map((c) => precheckOp(ctx, c)).filter((op): op is FileOp => op !== null);
  const decision = await interrupt<ApprovalRequest, ApprovalDecision>({
    kind: "approval",
    tools: pre.calls.map((c) => ({ name: c.name, args: c.args })),
    ops,
    message: `以下写操作需要确认：${pre.calls.map((c) => c.name).join(", ")}`,
  });

  const verdict = parseDecision(decision);
  if (verdict === "rejected") return rejectRisky(pre.calls);

  // 用户已批准。把授权写进 ctx，让工具层的 gate() 不再重复询问。
  // - "always"：记入 ctx.approved（本会话长期有效）
  // - 本次：记入 ctx.preApproved（一次性，gate() 消费后即删）
  // 只对 decide() 判定为 ask 的操作授权：deny 的调用在 precheckApproval 里已进 reject 分支，
  // 这里再复核一次，确保任何情况下都不会把 deny 的操作预先放行。
  for (const c of pre.calls) {
    const op = precheckOp(ctx, c);
    if (!op) continue;
    if (decide(op, ctx.approved).verdict !== "ask") continue;
    if (verdict === "always") ctx.approved.add(op.resolved.abs);
    ctx.preApproved?.add(op.resolved.abs);
  }
  return { approval: "approved" as Approval };
}

/* ================= 节点4：工具执行 ================= */
export function buildToolsNode(tools: any[]) {
  const toolNode = new ToolNode(tools, {
    handleToolErrors: true
  });
  return async function toolsNode(state: typeof AgentState.State, config: any) {
    const last: any = state.messages.at(-1);
    const calls: any[] = last?.tool_calls ?? [];
    
    // ========== 组装 ToolCtx，和原生逻辑完全对齐 ==========
    const cfg = config?.configurable ?? {};
    const toolCtx: ToolCtx = cfg?.ctx;
    // 子 Agent 的 trace 不混进主对话
    const depth = cfg?.depth ?? 0;

    // 把 ctx 注入到配置里，工具函数可以拿到
    const mergedConfig = {
      ...config,
      configurable: {
        ...cfg,
        toolCtx,
      },
    };

    //新增Tool context
    const out: any = await toolNode.invoke(state, mergedConfig);
    const newMsgs: ToolMessage[] = (out?.messages ?? []) as ToolMessage[];

    // 工具返回 observation trace（子 Agent 静默，失败判定与 native 共用同一份正则）
    // action 已经在 agentNode 里发过了，这里只发 observation，一次调用各发一次。
    for (const call of calls) {
      const res = newMsgs.find((m) => m.tool_call_id === call.id);
      if (!res) continue;
      const text = typeof res.content === "string" ? res.content : JSON.stringify(res.content ?? "");
      emitToolObservation(depth, state.step, { id: call.id, name: call.name }, text);
    }

    const meta: Meta = { ...state.meta, seen: { ...state.meta.seen } };
    // 本轮所有 run_command 结果，用于批处理 noteRuns（与 native 对齐：一批并发命令一起记，失败排最后）
    const runResults: Array<{ command: string; res: string }> = [];

    for (const call of calls) {
      const fn = call.name;
      const res = newMsgs.find((m) => m.tool_call_id === call.id);
      const text =
        typeof res?.content === "string" ? res.content : JSON.stringify(res?.content ?? "");

      meta.toolCalls++;
      const key = `${fn}:${JSON.stringify(call.args)}`;
      meta.seen[key] = (meta.seen[key] ?? 0) + 1;

      // 写操作成功：重置 evidence（改了文件，之前跑过的命令不再算数）
      if (WRITE_SET.has(fn) && text.startsWith("已")) {
        meta.writes++;
        meta.evidence = { runs: 0, lastOk: null, lastCmd: "" };
      }
      if (fn === "run_command" && !text.startsWith("[已拒绝]")) {
        meta.commandRuns++;
        runResults.push({ command: String(call.args?.command ?? ""), res: text });
      }
    }

    // noteRuns：记录"改完之后跑过的有意义的命令"，过滤 trivial，失败排最后（只要有一条失败 lastOk 就是 false）
    if (runResults.length) {
      const failed = (r: { res: string }) => /^\[(命令失败|命令已被终止|工具错误|参数错误|已中断)/.test(r.res);
      const real = runResults.filter((r) => !r.res.startsWith("[已拒绝]") && classifyCommand(r.command) !== "trivial");
      for (const r of real.sort((a, b) => Number(failed(a)) - Number(failed(b)))) {
        const bg = /^\[(已在后台|仍在运行)/.test(r.res);
        const ok = bg ? null : !failed(r);
        const behavioral = classifyCommand(r.command) === "behavioral";
        meta.evidence = {
          runs: meta.evidence.runs + 1,
          lastOk: ok,
          lastCmd: r.command,
          behavioralRuns: (meta.evidence.behavioralRuns ?? 0) + (behavioral ? 1 : 0),
          behavioralOk: behavioral ? ok : (meta.evidence.behavioralOk ?? null),
        };
      }
    }

    const stuck = Object.values(meta.seen).some((v) => v >= 5);

    // ========== 配对校验：保证每个 tool_call 都有且仅有一条 ToolMessage ==========
    // OpenAI 兼容接口要求 assistant 的 tool_calls 后面紧跟一一对应的 tool 消息，
    // 缺一条就 400。ToolNode 在 handleToolErrors 下通常会补齐，但这里不依赖该假设：
    // 缺失的补一条错误消息，重复的只保留第一条，顺序按 tool_calls 排列。
    const paired: ToolMessage[] = [];
    for (const call of calls) {
      const hit = newMsgs.find((m) => m.tool_call_id === call.id);
      if (hit) {
        paired.push(hit);
      } else {
        paired.push(
          new ToolMessage({
            tool_call_id: call.id ?? "",
            content: `[错误] 工具 ${call.name} 未返回结果`,
          }),
        );
      }
    }
    // 没有对应 tool_call 的游离 ToolMessage 一律丢弃（同样会导致 400）
    const orphan = newMsgs.filter((m) => !calls.some((c) => c.id === m.tool_call_id));
    if (orphan.length && !isSubAgent(depth)) {
      emitTrace({
        kind: "observation",
        step: state.step,
        id: "orphan",
        name: "toolsNode",
        text: `丢弃 ${orphan.length} 条无对应 tool_call 的 ToolMessage`,
        ok: false,
      });
    }

    // approval 重置为 pending：本轮审批已消费，避免 rejected 状态残留影响后续轮次
    // messages 必须回填：ToolNode 产出的 ToolMessage 要写回状态，
    // 否则下一轮模型看到"有 tool_calls 却没有对应 tool 响应"的非法序列（400）。
    return {
      messages: paired,
      meta,
      status: stuck ? "stuck" : "running",
      approval: "pending" as Approval,
    };
  };
}

/* ================= 图装配 ================= */
export function buildGraph(tools: any[],checkpointer?:any) {
  const toolsNode = buildToolsNode(tools);
  const afterAgent = (s: typeof AgentState.State) => {
    if (["done", "llm_error", "max_steps", "aborted", "stuck"].includes(s.status)) return END;
    const last: any = s.messages.at(-1);
    console.log(`🔍 afterAgent: status=${s.status}, last message:${last?.content}, tool_calls=${last?.tool_calls?.length ?? 0}`);
    return last?.tool_calls?.length ? "approve" : END;
  };
  // 审批通过 → 执行工具；被拒绝 → 回到 context 让模型换方案
  const afterApprove = (s: typeof AgentState.State) =>
    s.approval === "rejected" ? "context" : "tools";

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
    .addConditionalEdges("approve", afterApprove, { tools: "tools", context: "context" })
    .addEdge("tools", "context")
    .compile({ checkpointer});
}

export { isGraphInterrupt };
