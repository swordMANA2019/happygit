import util from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 两条输出通道（界面用得上，终端行为不变）：
 *
 *  1. 用户可见内容：命令的结果、助手的回答、改动摘要……用 say() 输出。
 *  2. ReAct 过程：思考 / 动作 / 观察，用 emitTrace() 输出（结构化事件，界面把它们折叠显示）。
 *
 * 其余所有 console.*（进度心跳、[probe] [llm] [audit] 之类的运行日志）在界面里不显示，只写进后端日志文件。
 *
 * 没有界面（终端 REPL / 单次调用）时：say = console.log，emitTrace 打印成原来的文字格式。
 * 有界面时：由 server 在每个对话的执行上下文里提供处理函数（AsyncLocalStorage，所以多个对话并发也不会串）。
 */

export type TraceKind = "thought" | "action" | "observation" | "plan";

export type TraceEvent = {
  kind: TraceKind;
  /** 第几步（plan 可省略） */
  step?: number;
  /** 把同一次调用的 action 和 observation 对上 */
  id?: string;
  /** 工具名（action / observation） */
  name?: string;
  /**
   * thought：模型在调用工具前的自述
   * action：参数（JSON 文本）
   * observation：工具返回
   * plan：计划文本
   */
  text: string;
  /** thought 的补充：模型的"推理/思考"内容（reasoning_content），有就带上 */
  detail?: string;
  /** observation 是否成功 */
  ok?: boolean;
  /** 流式 thought：同一个 id 的多个事件是同一段思考。append = text 是追加的增量；done = 这段思考结束（text 可为空） */
  append?: boolean;
  done?: boolean;
};

/**
 * 工具返回里表示"这次调用没成功"的开头（界面里把这条观察标红）。
 * native 与 workflow 两个引擎共用这一份，避免各写一套导致判定漂移。
 */
export const FAILED_OBSERVATION = /^\[(工具错误|参数错误|已拒绝|命令失败|命令已被终止|未知工具|已中断)/;

/** 工具返回是否算失败（observation 的 ok 字段） */
export const isFailedObservation = (text: string): boolean => FAILED_OBSERVATION.test(text);

export type UiContext = {
  trace(ev: TraceEvent): void;
  say(text: string): void;
  /** 仅供调试：只写进后端日志，界面和终端都不显示（没有提供就什么也不做） */
  debug?(text: string): void;
};

export const uiContext = new AsyncLocalStorage<UiContext>();

/** 调试信息（如历史折叠记录）：只进后端日志文件，不影响界面/终端输出 */
export function debugTrace(text: string): void {
  uiContext.getStore()?.debug?.(text);
}

const preview = (s: string, n: number) => (s.length > n ? s.slice(0, n) + " …" : s);

/** 终端里的老格式（也是后端日志里的格式） */
export function formatTrace(ev: TraceEvent): string {
  if (ev.kind === "thought" && ev.done && !ev.text) return "";
  switch (ev.kind) {
    case "thought": return `\n💭 ${preview(ev.text.trim(), 300)}`;
    case "action": return `\n[步骤 ${ev.step ?? "?"}] ${ev.name ?? ""} ${preview(ev.text, 160)}`;
    case "observation": return preview(ev.text, 300);
    case "plan": return `\n📋 ${ev.text}`;
  }
}

export function emitTrace(ev: TraceEvent): void {
  const c = uiContext.getStore();
  if (c) c.trace(ev);
  else console.log(formatTrace(ev));
}

/* ================= 引擎侧的统一发射器 ================= */

/** action 里参数文本的上限：write_file 传大段源码时不要把整个文件推到前端 */
const ACTION_ARGS_CAP = 400;

/**
 * 子 Agent（delegate 起的只读子图）的 trace 不该混进主对话：
 * 它的思考/工具调用/观察对用户是噪音，结论由 delegate 工具自己带回。
 * 两个引擎都通过 depth 判断（主图 0，子图 ≥1）。
 */
export const isSubAgent = (depth: unknown): boolean => Number(depth ?? 0) > 0;

/** 参数对象 → 一行可读文本，超长截断 */
export function formatActionArgs(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args ?? {});
  } catch {
    text = String(args);
  }
  return text.length > ACTION_ARGS_CAP ? text.slice(0, ACTION_ARGS_CAP) + " …" : text;
}

/**
 * 一次工具调用的 action：模型决定调用工具时发，参数截断后作为 text。
 * 子 Agent 静默。observation 由 emitToolObservation 单独发（工具执行完之后）。
 */
export function emitToolAction(
  depth: unknown,
  step: number,
  call: { id?: string; name: string; args?: unknown },
): void {
  if (isSubAgent(depth)) return;
  emitTrace({
    kind: "action",
    step,
    id: call.id,
    name: call.name,
    text: formatActionArgs(call.args),
  });
}

/**
 * 一次工具调用的 observation：工具执行完之后发，ok 按失败前缀判定（与 native 一致）。
 * 子 Agent 静默。action 由 emitToolAction 单独发，两者各发一次，不要重复。
 */
export function emitToolObservation(
  depth: unknown,
  step: number,
  call: { id?: string; name: string },
  result: string,
): void {
  if (isSubAgent(depth)) return;
  emitTrace({
    kind: "observation",
    step,
    id: call.id,
    name: call.name,
    text: result,
    ok: !isFailedObservation(result),
  });
}

/** 用户可见的输出。界面里只有它和 ReAct 过程会显示；其它 console.* 都进后端日志 */
export function say(...args: unknown[]): void {
  const c = uiContext.getStore();
  if (c) c.say(util.format(...args) + "\n");
  else console.log(...args);
}

/** 用户可见的结果 + 只给终端看的细节（界面里细节进后端日志）：fix 的验证记录就是这种 */
export function sayWithLog(text: string, log: string): void {
  const c = uiContext.getStore();
  if (c) { c.say(text + "\n"); if (log) console.log(log); }       // console.* 在界面里就是后端日志
  else console.log(log ? `${text}\n${log}` : text);
}
