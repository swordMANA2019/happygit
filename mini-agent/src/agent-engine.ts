/**
 * 引擎选择层：主流程（engine.ts）只调 runAgentTask，不关心底层是 native 还是 workflow。
 *
 * 选择方式：环境变量 AGENT_ENGINE
 *   - 不设 / "native"（默认）：src/native/agent.ts 的手写循环
 *   - "workflow"：src/workflow/agent.ts 的 LangGraph 图
 *
 * 两个引擎返回同一份 AgentResult 契约（../type.ts）。workflow 引擎在审批节点会挂起
 * （status === "awaiting_approval"），本层负责把挂起转成一次 approve 回调、拿到决定后
 * 调 resumeAgent 继续，直到图跑完——调用方看到的仍是"一次 runAgentTask 调用"。
 */
import { runAgent as runNative } from "./native/agent.js";
import { runAgent as runWorkflow, resumeAgent } from "./workflow/agent.js";
import type { NativeOpts, AgentResult, ApprovalVerdict } from "./type.js";

export type EngineName = "native" | "workflow";

/** 单次任务最多经历多少次"挂起 → 审批 → 恢复"，防止 always 未生效时无限循环 */
const MAX_APPROVAL_ROUNDS = 50;

/** 读环境变量决定用哪个引擎；无法识别时回落到 native（默认行为不变） */
export function currentEngine(): EngineName {
  return process.env.AGENT_ENGINE?.trim().toLowerCase() === "workflow" ? "workflow" : "native";
}

/**
 * 把 AgentResult 里的审批挂起转成一次用户决定。
 * 没有 approve 回调（非交互）时按拒绝处理——与 native 的 fail-closed 语义一致。
 *
 * 载荷里的 ops 是 policy.classify 产出的真实 FileOp，与 native 的 ApproveFn 契约完全同源，
 * 直接交给调用方展示即可，不需要在这里重新解析工具参数。
 */
async function askVerdict(opts: NativeOpts, result: AgentResult): Promise<ApprovalVerdict> {
  const req = result.approval;
  if (!req) return "rejected";
  if (!opts.approve) {
    // 非交互场景：明确告知被拒，避免"静默什么都没发生"
    console.warn(`⚠️  ${req.message}（无审批回调，按拒绝处理）`);
    return "rejected";
  }
  const answer = await opts.approve(req.ops);
  // native 的 Approval 是 "yes" | "no" | "always"，统一映射到 verdict
  if (answer === "always") return "always";
  return answer === "yes" ? "approved" : "rejected";
}

/**
 * 跑一次 Agent 任务。默认 native；AGENT_ENGINE=workflow 时走图引擎，
 * 并在图挂起等审批时自动完成"问用户 → resume"的闭环。
 */
export async function runAgentTask(
  userContent: string,
  context: string,
  opts: NativeOpts,
): Promise<AgentResult> {
  if (currentEngine() === "native") return runNative(userContent, context, opts);

  let result = await runWorkflow(userContent, context, opts);
  // 图可能多次挂起（每轮写操作都要确认），循环到不再挂起为止
  for (let round = 0; result.status === "awaiting_approval" && result.threadId; round++) {
    if (round >= MAX_APPROVAL_ROUNDS) {
      return { ...result, status: "aborted", text: `审批轮次超过 ${MAX_APPROVAL_ROUNDS} 次，已中止` };
    }
    const verdict = await askVerdict(opts, result);
    const resumed = await resumeAgent(result.threadId, verdict, opts);
    result = toResult(resumed, result);
  }
  return result;
}

/**
 * resumeAgent 返回的是图的最终 state，不是 AgentResult。
 * 这里把它规整成同一份契约，让调用方无需区分"首次运行"和"恢复后运行"。
 *
 * 注意：恢复后图可能再次挂起（下一轮写操作），此时 state 里没有 status，
 * 必须靠 __interrupt__ 判定为 awaiting_approval，否则审批闭环会提前断裂。
 */
function toResult(state: unknown, prev: AgentResult): AgentResult {
  const s = state as {
    status?: AgentResult["status"];
    step?: number;
    meta?: { toolCalls?: number; commandRuns?: number; evidence?: AgentResult["evidence"] };
    messages?: Array<{ content?: unknown; text?: unknown }>;
    __interrupt__?: Array<{ value?: unknown }>;
  };
  const last = s.messages?.at(-1);
  const text = typeof last?.content === "string" ? last.content : typeof last?.text === "string" ? last.text : "";

  // 再次挂起：保留 threadId 与新的审批载荷，让外层循环继续问用户
  const pending = s.__interrupt__?.[0]?.value;
  if (pending && typeof pending === "object" && (pending as { kind?: string }).kind === "approval") {
    return {
      ...prev,
      status: "awaiting_approval",
      text,
      steps: s.step ?? prev.steps,
      toolCalls: s.meta?.toolCalls ?? prev.toolCalls,
      commandRuns: s.meta?.commandRuns ?? prev.commandRuns,
      evidence: s.meta?.evidence ?? prev.evidence,
      threadId: prev.threadId,
      approval: pending as AgentResult["approval"],
    };
  }

  return {
    ...prev,
    status: s.status ?? "done",
    text,
    steps: s.step ?? prev.steps,
    toolCalls: s.meta?.toolCalls ?? prev.toolCalls,
    commandRuns: s.meta?.commandRuns ?? prev.commandRuns,
    evidence: s.meta?.evidence ?? prev.evidence,
    threadId: prev.threadId,
    approval: undefined,
  };
}
