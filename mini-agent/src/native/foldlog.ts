import { debugTrace } from "../trace.js";
import { msgSize, type Msg } from "../util.js";
import { CONTEXT_CHAR_BUDGET } from "../config/config.js";

/**
 * 调试用：记录"历史什么时候、被折叠/压缩了什么"，写进后端日志 react-<对话>.log（带时间戳；界面和终端都看不到）。
 *
 * 做法是对比 fn 执行前后的 messages，而不是在每个折叠点各自埋点：
 * 折叠总是原地改 content / tool_calls[].function.arguments，摘要压缩会增删消息——这里只看结果，
 * 所以以后新增折叠手段时这个文件不用改，只要把它放进 watchFold(...) 里执行即可。
 */

type Slot = { len: number; kind: "tool" | "args"; id: string };

/** 每条 tool 消息的 content 长度、每个 tool_call 的 arguments 长度；以对象身份为键（tool_call_id 可能被某些服务重复使用） */
function slots(messages: Msg[]): Map<object, Slot> {
  const out = new Map<object, Slot>();
  for (const m of messages as any[]) {
    if (m.role === "tool" && typeof m.content === "string") out.set(m, { len: m.content.length, kind: "tool", id: m.tool_call_id ?? "?" });
    for (const tc of m.tool_calls ?? []) out.set(tc, { len: String(tc.function?.arguments ?? "").length, kind: "args", id: tc.id ?? "?" });
  }
  return out;
}

const total = (messages: Msg[]) => messages.reduce((s, m) => s + msgSize(m), 0);
const MAX_ITEMS = 30;

/**
 * 开关：环境变量 AGENT_FOLD_LOG=1（也认 true / on），默认关闭——这是调试 Agent 用的，普通使用不需要。
 * 每次调用时才读，改完 .env 重启即生效，测试里也可以直接设置。
 */
export const foldLogEnabled = () => /^(1|true|on)$/i.test((process.env.AGENT_FOLD_LOG ?? "").trim());

/** 调用 fn（可以是同步或异步的折叠/压缩），并把它对 messages 造成的变化记一条调试日志。enabled=false（子 Agent）或开关关闭时原样执行 */
export async function watchFold<T>(messages: Msg[], label: string, fn: () => T | Promise<T>, enabled = true): Promise<T> {
  if (!enabled || !foldLogEnabled()) return await fn();
  let before: Map<object, Slot>, had: Set<object>, n0: number, t0: number;
  try {
    before = slots(messages);
    had = new Set<object>(messages);
    n0 = messages.length;
    t0 = total(messages);
  } catch {
    return await fn();     // 调试日志不能影响主流程：连快照都拍不了就直接执行
  }

  const result = await fn();

  try {
    const after = slots(messages);
    const changed = [...before].filter(([o, b]) => (after.get(o)?.len ?? b.len) < b.len);
    const now = new Set<object>(messages);
    const removed = [...had].filter((m) => !now.has(m)).length;
    const added = messages.filter((m) => !had.has(m)).length;
    if (!changed.length && !removed && !added) return result;

    // 名字和目标（文件/查询）只在要写日志时才查
    // 按顺序配对：tool 消息取它前面最近一次同 id 的调用（id 被重复使用时也不会串）
    const names = new Map<object, string>();
    const latest = new Map<string, string>();
    for (const m of messages as any[]) {
      for (const tc of m.tool_calls ?? []) { const d = describeCall(tc); latest.set(tc.id, d); names.set(tc, d); }
      if (m.role === "tool") names.set(m, latest.get(m.tool_call_id) ?? "");
    }

    const rows = changed.slice(0, MAX_ITEMS).map(([o, b]) => {
      const now = after.get(o)!;
      const marker = b.kind === "tool" ? ` 「${String((o as any).content).replace(/\s+/g, " ").slice(0, 24)}」` : "";
      return `  ${b.kind} ${b.id} ${names.get(o) ?? ""} ${b.len}→${now.len}${marker}`;
    });
    if (changed.length > MAX_ITEMS) rows.push(`  …另有 ${changed.length - MAX_ITEMS} 处`);

    const parts = [`折叠 ${changed.length} 处`];
    if (removed) parts.push(`移除 ${removed} 条旧消息`);
    if (added) parts.push(`新增 ${added} 条`);
    debugTrace(
      `[折叠@${label}] ${parts.join("，")}｜消息 ${n0}→${messages.length} 条，上下文 ${t0}→${total(messages)} 字符（预算 ${CONTEXT_CHAR_BUDGET}）` +
      (rows.length ? "\n" + rows.join("\n") : ""),
    );
  } catch { /* 调试日志不能影响主流程 */ }
  return result;
}

/** write_file(src/a.ts) / search_code(summary) 这样的简短描述 */
function describeCall(tc: any): string {
  const name = tc.function?.name ?? "?";
  try {
    const a = JSON.parse(tc.function?.arguments ?? "{}");
    const target = a.path ?? a.query ?? a.command ?? a.sub_path ?? "";
    return `${name}(${String(target).slice(0, 40)})`;
  } catch {
    return `${name}()`;
  }
}
