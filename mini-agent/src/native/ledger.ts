import type { Msg } from "../util.js";
import { EDIT_FACT_RE, WRITE_FACT_RE, DELETE_FACT_RE } from "../tools/util.js";

/**
 * 变更清单：整理历史（memory.ts 的摘要压缩）时，由代码统计被压缩的这段对话"改过哪些文件"，附在摘要后面。
 *
 * 摘要是模型写的，可能漏掉文件名和行号；这份清单只来自工具结果里的一行事实（见 tools/util.ts 的 editFact 等）
 * 和撤销通知，不调用模型。只在压缩时生成一次、放在摘要消息里：不进系统提示，不影响提示缓存。
 * 再次压缩时，上一份清单原样带入、新的条目接在后面（按时间顺序，同一文件以后面的条目为准）。
 * 只统计 write_file / edit_file / delete_file；run_command 等脚本产生的改动不在其中（和 /undo 一样）。
 * 开关：AGENT_CHANGE_LEDGER=0 关闭（见 config.ts 的 CHANGE_LEDGER）。
 */

export const LEDGER_HEADER = "【改过的文件（由代码统计，按时间顺序；同一文件以后面的条目为准）】";
/** 清单最多保留的条目数（超出时丢最早的）：约 2000 字符 */
const MAX_ENTRIES = 30;

/** 改动被撤销的系统通知（/undo、任务失败回滚）。清单从这句话里读出文件名，所以只在这里生成 */
export const revertedNote = (why: string, files: string[]) =>
  files.length ? `${why}，以下文件已还原为改动前的内容：${files.join(", ")}。` : `${why}。`;
const REVERTED_RE = /以下文件已还原为改动前的内容：(.+)。/;

type Entry = { reverted?: boolean; written?: number; edits: number; added: number; removed: number; last?: string; deleted?: boolean };

const textOf = (m: any): string => (typeof m.content === "string" ? m.content : "");

/**
 * 这段消息里每个文件的改动，一个文件一行；顺序 = 最后一次改动的先后。
 * `toolOf`（tool_call_id -> 工具名）可以由调用方预先算好传进来：memory.ts 的 planCompaction 已经遍历过一遍
 * messages，没必要为了清单再扫一遍（消息多时这是 O(N) 的重复工作）。
 */
export function entriesOf(older: Msg[], toolOf: Map<string, string> = new Map()): string[] {
  const files = new Map<string, Entry>();
  /** 取出（或新建）文件的条目并挪到最后：Map 的插入顺序就是最后一次改动的先后 */
  const touch = (p: string, fresh = false): Entry => {
    const e = (!fresh && files.get(p)) || { edits: 0, added: 0, removed: 0 };
    files.delete(p);
    files.set(p, e);
    return e;
  };

  for (const m of older as any[]) {
    for (const tc of m.tool_calls ?? []) toolOf.set(tc.id, tc.function?.name);
    const text = textOf(m);
    let r: RegExpExecArray | null;
    if (m.role === "tool") {
      const tool = toolOf.get(m.tool_call_id);
      if (tool === "edit_file" && (r = EDIT_FACT_RE.exec(text))) {
        const e = touch(r[1]);
        e.edits++; e.removed += Number(r[2]); e.added += Number(r[3]); e.deleted = false;
        e.last = r[4] ?? `${r[5]}（删除）`;
      } else if (tool === "write_file" && (r = WRITE_FACT_RE.exec(text))) {
        const e = touch(r[1]);
        e.written = Number(r[2]); e.deleted = false;
      } else if (tool === "delete_file" && (r = DELETE_FACT_RE.exec(text))) {
        touch(r[1]).deleted = true;
      }
    } else if (m.role === "user" && text.startsWith("[系统通知]") && (r = REVERTED_RE.exec(text))) {
      for (const p of r[1].split(", ")) touch(p, true).reverted = true;   // 之前的改动作废，之后的改动重新累计
    }
  }

  return [...files].map(([p, e]) => {
    const parts: string[] = [];
    if (e.reverted) parts.push("被回滚/撤销过（回到了改动前的内容）");
    if (e.written !== undefined) parts.push(`整体写入（共 ${e.written} 行）`);
    if (e.edits) parts.push(`编辑 ${e.edits} 次（+${e.added}/−${e.removed} 行，最近 ${e.last}）`);
    if (e.deleted) parts.push("已删除");
    return `- ${p}：${parts.join("；")}`;
  });
}

/**
 * 附在摘要后面的清单（以换行开头）；这段对话没有改过文件、之前也没有清单时返回空串。
 * older 里若有上一次压缩留下的摘要，取它最后一份清单的条目放在前面。
 * `toolOf` 见 entriesOf：调用方已经扫过一遍 messages 时传进来，省掉一次全量遍历。
 */
export function ledgerBlock(older: Msg[], toolOf?: Map<string, string>): string {
  const previous = older.flatMap((m: any) => {
    const t = m.role === "user" ? textOf(m) : "";
    const at = t.startsWith("[此前对话的摘要") ? t.lastIndexOf(LEDGER_HEADER) : -1;
    return at < 0 ? [] : t.slice(at + LEDGER_HEADER.length).split("\n").filter((l) => l.startsWith("- "));
  });
  const all = [...previous, ...entriesOf(older, toolOf)];
  if (!all.length) return "";
  const dropped = all.length - MAX_ENTRIES;
  const kept = dropped > 0 ? [`（更早的 ${dropped} 条已省略）`, ...all.slice(dropped)] : all;
  return `\n\n${LEDGER_HEADER}\n${kept.join("\n")}`;
}
