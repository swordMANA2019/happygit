import { MemorySaver, Command } from "@langchain/langgraph";
import { HumanMessage } from "@langchain/core/messages";
import { buildGraph, isGraphInterrupt } from "./graph.js";
import { ALL_TOOLS } from "./tools.js";
import { JobStore } from "./tools.js";
import { buildSystemPrompt } from "./prompt.js";
import { MAX_STEPS } from "./config.js";
import { delegateTool } from "./subagent.js";
import { emitTrace, type TraceEvent } from "../trace.js";
import type { AgentStatus as CoreStatus, AgentResult as CoreResult } from "../type.js";

/** 在公共契约（../type.ts）上扩展：多了"等待用户确认 / 被限流"两种状态，以及耗时、中断载荷、深度思考标记 */
export type AgentStatus = CoreStatus | "interrupted" | "rate_limited";
export type AgentResult = Omit<CoreResult, "status" | "messages" | "workspace"> & {
  status: AgentStatus; messages: any[]; workspace: any;
  durationMs: number; interruptPayload?: any;
  deepThink: boolean;
};

export const checkpointer = new MemorySaver();
const app = buildGraph([...ALL_TOOLS, delegateTool], checkpointer);

export async function runAgent(
  userContent: string,
  context: string,
  opts: {
    mode?: "agent" | "ask";
    maxSteps?: number;
    signal?: AbortSignal;
    sessionId?: string;
    root?: string;
    autoApprove?: boolean;
    workspace?: any;
    deepThink?: boolean;       // 深度思考开关，默认关闭
    streamOutput?: boolean;    // 流式输出，默认开启
  } = {}
): Promise<AgentResult> {
  const t0 = Date.now();
  const jobs = new JobStore();

  // 默认值：深度思考关闭，流式输出开启
  const enableDeepThink = opts.deepThink ?? false;
  const enableStream = opts.streamOutput ?? true;
  const streamRunId = `stream-${Date.now()}`;

  try {
    const final: any = await app.invoke(
      {
        messages: [new HumanMessage(userContent)],
        sysPrompt: buildSystemPrompt(opts.mode ?? "agent", context),
        summary: "",
        step: 0,
        status: "running",
        deepThink: enableDeepThink,
        meta: { toolCalls: 0, writes: 0, commandRuns: 0, evidence: { runs: 0, lastOk: null, lastCmd: "" }, seen: {}, lastText: "" },
      },
      {
        recursionLimit: (opts.maxSteps ?? MAX_STEPS) * 3 + 20,
        signal: opts.signal,
        configurable: {
          thread_id: opts.sessionId ?? "default",
          jobs,
          root: opts.root,
          autoApprove: !!opts.autoApprove,
          depth: 0,
          deepThink: enableDeepThink,
          streamOutput: enableStream,
          // 流式增量统一走 trace 通道，完全适配现有 backlog 合并逻辑
          onStream: (chunk: { type: "text" | "thinking"; delta: string; fullText: string }) => {
            if (chunk.type === "text") {
              emitTrace({
                kind: "thought",
                id: `${streamRunId}-text`,
                text: chunk.delta,
                append: true,
                done: false,
              } as TraceEvent);
            }
            if (chunk.type === "thinking") {
              emitTrace({
                kind: "thought",
                id: `${streamRunId}-thinking`,
                text: "",
                detail: chunk.delta,
                append: true,
                done: false,
              } as TraceEvent);
            }
          },
          tools:[...ALL_TOOLS, delegateTool],
        },
        // callbacks: [new ReActLogger(emitTrace, { sub: false })],
      }
    );

    const last: any = final.messages.at(-1);
    console.log(`${new Date().toISOString()} ✅ 任务完成，状态: ${final.status}, 步骤: ${final.step}, 工具调用: ${final.meta.toolCalls}, 命令执行: ${final.meta.commandRuns}, 证据: ${JSON.stringify(final.meta.evidence)}`);
    return {
      status: final.status === "running" ? "done" : final.status,
      text: typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""),
      messages: final.messages,
      steps: final.step,
      toolCalls: final.meta.toolCalls,
      commandRuns: final.meta.commandRuns,
      evidence: final.meta.evidence,
      workspace: opts.workspace,
      pptEdits: 0,
      durationMs: Date.now() - t0,
      deepThink: final.deepThink ?? enableDeepThink,
    };
  } catch (e: any) {
    if (isGraphInterrupt?.(e) || e?.name === "GraphInterrupt" || e?.interrupts) {
      return {
        status: "interrupted",
        text: e?.interrupts?.[0]?.value?.message ?? "等待用户确认",
        messages: [], steps: 0, toolCalls: 0, commandRuns: 0,
        evidence: { runs: 0, lastOk: null, lastCmd: "" },
        workspace: opts.workspace, pptEdits: 0, durationMs: Date.now() - t0,
        interruptPayload: e?.interrupts?.[0]?.value,
        deepThink: enableDeepThink,
      };
    }
    return {
      status: opts.signal?.aborted ? "aborted" : "llm_error",
      text: e?.message ?? String(e),
      messages: [], steps: 0, toolCalls: 0, commandRuns: 0,
      evidence: { runs: 0, lastOk: null, lastCmd: "" },
      workspace: opts.workspace, pptEdits: 0, durationMs: Date.now() - t0,
      deepThink: enableDeepThink,
    };
  }
}

/** 审批恢复：approved=true 放行，false 拒绝 */
export async function resumeAgent(threadId: string, approved: boolean) {
  return app.invoke(new Command({ resume: { approved } }), {
    configurable: { thread_id: threadId },
    recursionLimit: 200,
  });
}
