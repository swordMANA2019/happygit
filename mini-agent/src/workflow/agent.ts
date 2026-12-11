import { MemorySaver, Command } from "@langchain/langgraph";
import { buildGraph, parseDecision } from "./graph.js";
import { toLangChainTools } from "./tools.js";
import { MAX_STEPS } from "./config.js";
import { emitTrace, isSubAgent } from "../trace.js";
import type {
  NativeOpts, AgentStatus, AgentResult, AgentEvidence, ApprovalRequest, ApprovalVerdict,
} from "../type.js";
import { type AgentMode, TOOLS, toolsFor, buildSystemPrompt } from "../llm.js";
import { emptyState, renderStateBlock } from "../taskstate.js";
import { JobManager } from "../tools/jobs.js";
import { ToolCtx } from "../tools/context.js";
import { Workspace } from "../workspace.js";
import { autoAllowed } from "../ui/confirm.js";
import {type Msg, toLangChainMessages,toOpenAIMessages} from "./util.js"

/** 在公共契约（../type.ts）上扩展：多了"等待用户确认 / 被限流"两种状态，以及耗时、中断载荷、深度思考标记 */


let sharedJobs: JobManager | null = null;
const defaultJobs = () => (sharedJobs ??= new JobManager());

export const checkpointer = new MemorySaver();
const app = buildGraph(toLangChainTools(TOOLS), checkpointer);

export async function runAgent(userContent: string, context: string, opts: NativeOpts): Promise<AgentResult> {
  const mode: AgentMode = opts.mode ?? "agent";
  const taskState = opts.state ?? emptyState();
  const systemPrompt = buildSystemPrompt(mode, !!opts.deepThink && !opts.sub) + 
    (context ? `\n\n${context}` : "") +
    renderStateBlock(taskState);
  const ws = opts.workspace ?? new Workspace(opts.root);
  const ctx: ToolCtx = buildToolCtx(opts, mode, ws, taskState, userContent);

  let step = 0;
  let toolCalls = 0;
  /** 成功改动演示文稿的次数：改动前后"同样的 ppt_read / ppt_lint"结果不同，不能算原地打转 */
  let pptEdits = 0;
  let evidence: AgentEvidence = { runs: 0, lastOk: null, lastCmd: "" };
  const makeSys = (): Msg => ({
    role: "system",content:systemPrompt});
  const messages: Msg[] = opts.messages ?? [];
  if (messages[0]?.role === "system") messages[0] = makeSys(); else messages.unshift(makeSys());
  messages.push({ role: "user", content: userContent });
  const result = (status: AgentStatus, text: string):AgentResult =>
  ({ status, text, messages, steps: step, toolCalls, 
    commandRuns: ctx.commandRuns, evidence, workspace: ws, pptEdits });

  // 图线程 id：挂起后调用方要用它调 resumeAgent 恢复，所以必须对外暴露
  const threadId = opts.sessionId ?? "default";

  // 默认值：深度思考关闭，流式输出开启
  const enableDeepThink = opts.deepThink ?? false;

  /**
   * 图运行配置。runAgent 与 resumeAgent 共用同一份，保证恢复时 ctx / autoApprove / 流式回调不丢失。
   * 抽成模块级函数是为了让"首次运行"和"审批后恢复"走完全相同的配置，避免两处漂移。
   */
  const graphConfig = () => buildGraphConfig(threadId, opts);

  try {
    const final: any = await app.invoke(
      {
        messages: toLangChainMessages(messages),
        sysPrompt:systemPrompt,
        summary: "",
        step: 0,
        status: "running",
        deepThink: enableDeepThink,
        meta: { toolCalls: 0, writes: 0, commandRuns: 0, evidence: { runs: 0, lastOk: null, lastCmd: "" }, seen: {}, lastText: "" },
      },
      graphConfig(),
    );
    // 图在审批节点挂起时，LangGraph 不抛异常，而是正常返回并在 __interrupt__ 里带挂起载荷。
    // 先看返回值，再走 catch 兜底（不同版本行为不一致，两条路都覆盖）。
    const pendingFromState = extractApproval(final);
    if (pendingFromState) {
      return { ...result("awaiting_approval", pendingFromState.message), threadId, approval: pendingFromState };
    }
    // Sync graph-accumulated meta back to local variables so result() uses authoritative data
    const finalMeta = final.meta;
    if (finalMeta) {
      step = final.step ?? step;
      toolCalls = finalMeta.toolCalls ?? toolCalls;
      ctx.commandRuns = finalMeta.commandRuns ?? ctx.commandRuns;
      if (finalMeta.evidence) {
        evidence = { ...evidence, ...finalMeta.evidence };
      }
    }
    const last: any = final.messages.at(-1);
    console.log(`${new Date().toISOString()} ✅ 任务完成，状态: ${final.status}, 步骤: ${final.step}, 工具调用: ${final.meta.toolCalls}, 命令执行: ${final.meta.commandRuns}, 证据: ${JSON.stringify(final.meta.evidence)}`);
    let res = result(final.status, last?.content ?? last?.text ?? "");
    res.messages = toOpenAIMessages(final.messages);
    return res;
  } catch (e: any) {
    // 图在审批节点挂起：不是错误，而是"等用户决定"。把 threadId 与待审批载荷交给调用方，
    // 调用方拿到决定后调 resumeAgent(threadId, verdict) 让图从挂起点继续。
    const pending = extractApproval(e);
    if (pending) {
      return { ...result("awaiting_approval", pending.message), threadId, approval: pending };
    }
    if (opts.signal?.aborted) {
      return result("aborted", e?.message ?? "用户中断");
    }
    return result("llm_error", e?.message ?? String(e));
  }
}

/**
 * 从挂起结果里取出审批载荷。两种来源都支持：
 *  - 异常：LangGraph 把 interrupt() 的参数放在 e.interrupts[].value
 *  - 返回值：invoke 正常返回时放在 state.__interrupt__[].value
 * 取不到就返回 null（当作普通结果/异常处理）。
 */
function extractApproval(source: unknown): ApprovalRequest | null {
  const s = source as {
    interrupts?: Array<{ value?: unknown }>;
    __interrupt__?: Array<{ value?: unknown }>;
  };
  const interrupts = s?.interrupts ?? s?.__interrupt__;
  const value = interrupts?.[0]?.value;
  if (value && typeof value === "object" && (value as ApprovalRequest).kind === "approval") {
    return value as ApprovalRequest;
  }
  return null;
}

/**
 * 审批恢复：图在 approve 节点被 interrupt() 挂起后，用本函数把用户的决定送回。
 * 与 native 的 Approval 语义一致："approved" 放行本次，"always" 放行并记住该文件，"rejected" 拒绝。
 *
 * 用法：
 *   const r = await runAgent(...);
 *   if (r.status === "awaiting_approval") {
 *     const verdict = await askUser(r.approval);   // "approved" | "rejected" | "always"
 *     const r2 = await resumeAgent(r.threadId!, verdict, opts);
 *   }
 *
 * 必须传 opts：恢复时图节点仍要读 ctx / jobs / autoApprove / signal，
 * 只给 thread_id 会让 approve 之后的节点拿不到工具上下文而崩溃。
 */
export async function resumeAgent(threadId: string, verdict: ApprovalVerdict, opts: NativeOpts) {
  const cfg = buildGraphConfig(threadId, opts);
  return app.invoke(new Command({ resume: { approved: parseDecision(verdict) } }), cfg);
}

/**
 * 构造工具上下文。runAgent 与 resumeAgent 共用，保证恢复后节点拿到的 ctx 与首次运行完全一致。
 */
function buildToolCtx(
  opts: NativeOpts,
  mode: AgentMode,
  ws: Workspace,
  taskState: ReturnType<typeof emptyState>,
  userContent: string,
): ToolCtx {
  return {
    root: opts.root,
    sessionId: opts.sessionId,
    mode,
    task: opts.task ?? userContent,
    workspace: ws,
    approve: opts.approve,
    approved: opts.approved ?? new Set<string>(),
    // 图引擎的审批节点确认后写这里，gate() 消费一次即删（避免 delete 被问两遍）
    preApproved: new Set<string>(),
    extraRoots: opts.extraRoots ?? new Set<string>(),
    askExternal: opts.askExternal,
    signal: opts.signal,
    beforeWrite: opts.beforeWrite,
    state: taskState,
    model: "",
    jobs: opts.jobs ?? defaultJobs(),
    mcp: opts.mcp,
    ppt: opts.sub ? undefined : opts.ppt,
    usedSkills: opts.usedSkills ?? new Set<string>(),
    pendingImages: [],
    commandRuns: 0,
    depth: opts.sub ? 1 : 0,
    deepThink: !!opts.deepThink && !opts.sub,
    // delegate：起一个只读子 Agent，只把结论带回来（并发上限在 tools/dispatch.ts）
    tools: toolsFor(mode, {
      extra: mode === "agent" ? opts.mcp?.toolDefs() : undefined,
      sub: opts.sub,
      ppt: !!(opts.sub ? undefined : opts.ppt),
    }),
  };
}

/**
 * 图运行配置。runAgent 与 resumeAgent 共用同一份，保证恢复时 ctx / autoApprove / 流式回调不丢失。
 * 抽成模块级函数是为了让"首次运行"和"审批后恢复"走完全相同的配置，避免两处漂移。
 */
function buildGraphConfig(threadId: string, opts: NativeOpts) {
  const mode: AgentMode = opts.mode ?? "agent";
  const taskState = opts.state ?? emptyState();
  const ws = opts.workspace ?? new Workspace(opts.root);
  const ctx = buildToolCtx(opts, mode, ws, taskState, opts.task ?? "");
  const enableDeepThink = opts.deepThink ?? false;
  // 主图恒为 0；子图由 subagent.ts 展开 config 时改成 ≥1
  const depth = 0;

  return {
    recursionLimit: (opts.maxSteps ?? MAX_STEPS) * 3 + 20,
    signal: opts.signal,
    configurable: {
      thread_id: threadId,
      jobs: opts.jobs ?? defaultJobs(),
      root: opts.root,
      // 与 native 一致：--yes / AGENT_AUTO_APPROVE=1 时整体放行写操作审批
      autoApprove: autoAllowed(),
      depth,
      deepThink: enableDeepThink,
      streamOutput: true,
      tools: toLangChainTools(TOOLS),
      mode,
      workspace: ws,
      ctx,
    },
  };
}
