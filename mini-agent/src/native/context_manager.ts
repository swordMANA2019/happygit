import {CONTEXT_CHAR_BUDGET, EARLY_FOLD_RATIO} from "../config/config.js"
import {msgSize, Msg} from "../util.js"
import type { ToolCtx } from "../tools/context.js";
import {getFoldTracker, getOrBuildCallMeta, OMITTED_TAG_PREFIX, EDIT_FACT_RE, lineCount, outlineHint} from "../tools/util.js"
import type {FileMemory} from "../tools/util.js"

// ============================================================================
// 1. STATE TYPES & HELPERS (Attach `fileMemories` to your ToolCtx or session)
// ============================================================================

const MIN_SAVINGS = 800; // Minimum net character savings required to fold into a receipt
/** search_code 结果在最近这么多条工具输出之内保持原样，更早的就折叠成命中索引（其它工具输出见 foldOldToolOutputs 的 keepRecent） */
export const SEARCH_KEEP_RECENT = 3;
const MAX_RECEIPT_OUTLINE_LINES = 25; // Cap outline entries so huge files don't create huge receipts


function buildContextReceipt(mem: FileMemory): string {
  const rows: string[] = [];
  let cursor = 1;
  let outlineCount = 0;
  let truncatedOutline = false;

  for (const [start, end] of mem.readRanges) {
    if (start > cursor) {
      rows.push(`  L${cursor}-L${start - 1}: [未读取 / UNREAD，共 ${start - cursor} 行]`);
    }
    rows.push(`  L${start}-L${end}: [已读取 / READ]`);

    let foundSymbol = false;
    for (let l = start; l <= end; l++) {
      const sym = mem.outline.get(l);
      if (sym) {
        if (outlineCount < MAX_RECEIPT_OUTLINE_LINES) {
          rows.push(`    ${sym}`);
          outlineCount++;
        } else {
          truncatedOutline = true;
        }
        foundSymbol = true;
      }
    }
    if (!foundSymbol) {
      rows.push(`    （此区间无顶层声明/关键错误，具体细节应已存入 save_notes）`);
    }
    cursor = end + 1;
  }

  if (truncatedOutline) {
    rows.push(`    …（结构索引已截断，仅展示前 ${MAX_RECEIPT_OUTLINE_LINES} 项）`);
  }

  if (cursor <= mem.totalLines) {
    rows.push(`  L${cursor}-L${mem.totalLines}: [未读取 / UNREAD，共 ${mem.totalLines - cursor + 1} 行]`);
  }

  return [
    `[文件上下文回执 | 路径: ${mem.relPath} | 总行数: ${mem.totalLines}${mem.stale ? " | 已修改：更早读到的内容和行号已过时" : ""}]`,
    `阅读覆盖与结构索引：`,
    ...rows,
    mem.stale
      ? `提示：[已读取] 只指修改后看过的区间；编辑其它区间前先 read_file 获取当前内容。`
      : `提示：禁止重复读取 [已读取] 区间；如需后续内容请仅针对 [未读取] 区间调用 read_file。`,
  ].join("\n");
}

/** 参数字段超过这个长度才折叠；短字段原样保留——它们就是"改了什么"最好的记录 */
const FOLD_FIELD_MIN = 500;

const omitted = (text: string) => `${OMITTED_TAG_PREFIX}${text} />`;

/** tool_call_id -> 工具结果文本（折叠 edit_file 参数时从结果里取"一行事实"） */
const toolResults = (messages: Msg[]) =>
  new Map((messages as any[]).filter((m) => m.role === "tool").map((m) => [m.tool_call_id, String(m.content ?? "")]));

/**
 * 原地折叠一次工具调用的大参数，返回是否改动。折叠文本都带 OMITTED_TAG_PREFIX：模型照抄进写文件会被拦截。
 *  - edit_file：替身里写明"一行事实"（几行 → 几行、新内容在哪几行；与工具结果第一行一致，见 tools/util.ts 的 editFact）
 *  - write_file：行数 + 结构索引；之后又被 edit_file 改过时提醒先重读
 *  - 其它（如 save_notes）：只留长度
 */
function foldCallArgs(name: string, a: any, mem: FileMemory | undefined, result: string | undefined): boolean {
  if (name === "edit_file") {
    let fact = (result && EDIT_FACT_RE.exec(result)?.[0])
      || `${a.path ?? "?"}：${lineCount(String(a.old_text ?? ""))} 行 → ${lineCount(String(a.new_text ?? ""))} 行`;
    let changed = false;
    for (const [k, label] of [["new_text", "改动后"], ["old_text", "改动前"]] as const) {
      if (typeof a[k] !== "string" || a[k].length <= FOLD_FIELD_MIN) continue;
      a[k] = omitted(`${label}的 ${lineCount(a[k])} 行已折叠${fact ? `｜${fact}；需要时 read_file 该区间` : ""}`);
      fact = "";                                   // 事实只写一次
      changed = true;
    }
    return changed;
  }
  if (name === "write_file") {
    if (typeof a.content !== "string" || a.content.length <= FOLD_FIELD_MIN) return false;
    const reread = mem?.stale ? "；之后又被 edit_file 改过，编辑前先 read_file 目标区间" : "，无需重新 read_file";
    a.content = omitted(`已折叠 ${a.content.length} 字符：已写入磁盘${mem ? `（共 ${mem.totalLines} 行）` : ""}${reread}${outlineHint(mem)}`);
    return true;
  }
  let changed = false;
  for (const k of ["content", "old_text", "new_text"]) {
    if (typeof a[k] === "string" && a[k].length > FOLD_FIELD_MIN) { a[k] = omitted(`已折叠 ${a[k].length} 字符`); changed = true; }
  }
  return changed;
}


/**
 * 提前折叠：写大文件的任务里，每个 write_file 的整份内容都留在历史里、每一步都被重新发给模型——
 * 但这些文件已经在磁盘上了（需要时 read_file 即可）。历史长到预算的 EARLY_FOLD_RATIO 就开始折叠
 * 较早的 write_file/edit_file 大参数（最近 3 轮保留原样；保持 JSON 合法，路径等字段不动）。
 * 比"超预算才折叠"早得多：每步少发几万字符，就是每步少等几秒的预填充时间。
 */
export function foldOldWrites(
  messages: Msg[],
  ctx?: ToolCtx, // Pass `ctx` so folded write_file args can show the file's outline
  budget = CONTEXT_CHAR_BUDGET,
  keepRecentTurns = 3
): number {
  const total = messages.reduce((s, m) => s + msgSize(m), 0);
  if (total < budget * EARLY_FOLD_RATIO) return 0;

  const tracker = ctx ? getFoldTracker(ctx) : undefined;
  const results = toolResults(messages);
  const turns = messages.map((m, i) => ((m as any).tool_calls?.length ? i : -1)).filter((i) => i >= 0);
  const old = turns.slice(0, Math.max(turns.length - keepRecentTurns, 0));
  let folded = 0;

  for (const i of old) {
    for (const tc of (messages[i] as any).tool_calls ?? []) {
      const name = tc.function?.name;
      if (name !== "write_file" && name !== "edit_file") continue;
      const raw: string = tc.function?.arguments ?? "";
      if (raw.length < 1200) continue;
      try {
        const a = JSON.parse(raw);
        const mem = tracker?.fileMemories.get(a.path);
        if (!foldCallArgs(name, a, mem, results.get(tc.id))) continue;
        tc.function.arguments = JSON.stringify(a);
        folded++;
      } catch { /* 参数不是合法 JSON：不动 */ }
    }
  }
  return folded;
}

// ============================================================================
// 2. SEARCH FOLD HELPER & SHARED TOOL OUTPUT FOLDING PASS
// ============================================================================

/**
 * Shared pass over `role === "tool"` messages older than `keepRecent`.
 * - Tier 1 (`stopAtBudget === undefined`): folds all eligible old outputs into receipts/indexes.
 * - Tier 2 (`stopAtBudget !== undefined`): folds aggressively until `total <= stopAtBudget`.
 */
function foldToolOutputsPass(
  messages: Msg[],
  initialTotal: number,
  ctx: ToolCtx,
  keepRecent: number,
  minLen: number,
  stopAtBudget?: number
): { folded: number; total: number } {
  let total = initialTotal;
  const tracker = ctx ? getFoldTracker(ctx) : undefined;
  const callMeta = getOrBuildCallMeta(messages, tracker);
  const renderedReceipts = new Set<string>();

  const toolIdx = messages.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  // search_code 的结果只用来定位：定位之后下一步是 read_file，所以比其它工具输出更早折叠
  // （折叠后仍保留"共 N 处/是否完整"和 file:line 索引，不会让模型忘记搜过什么）
  const cutAll = Math.max(toolIdx.length - keepRecent, 0);
  const cutSearch = Math.max(toolIdx.length - Math.min(SEARCH_KEEP_RECENT, keepRecent), 0);
  const old = toolIdx.filter((idx, pos) =>
    pos < cutAll || (pos < cutSearch && callMeta.get((messages[idx] as any).tool_call_id)?.name === "search_code"));
  let folded = 0;

  for (const i of old) {
    if (stopAtBudget !== undefined && total <= stopAtBudget) break;

    const m = messages[i] as any;
    const id: string | undefined = m.tool_call_id;
    if (typeof m.content !== "string" || !id) continue;

    // 1. Always skip messages already collapsed into a 1-line pointer, search index, or generic stub
    if (tracker?.collapsedCallIds.has(id)) continue;

    const meta = callMeta.get(id);
    const isAlreadyReceipt = tracker?.receiptCallIds.has(id) ?? false;

    // 2. `read_file` -> Unified Context Receipt or Merged Pointer
    if (meta?.name === "read_file" && meta.filePath && tracker?.fileMemories.has(meta.filePath)) {
      const before = m.content.length;

      // Another message earlier in `old` already holds the unified receipt for this file -> collapse this one
      if (renderedReceipts.has(meta.filePath)) {
        m.content = `[已合并至上方 ${meta.filePath} 的文件上下文回执中，请勿重复读取]`;
        tracker.receiptCallIds.delete(id);
        tracker.collapsedCallIds.add(id);
        total -= before - m.content.length;
        folded++;
        continue;
      }

      // First folded occurrence of this file in chronological order: render or refresh the unified receipt
      const receipt = buildContextReceipt(tracker.fileMemories.get(meta.filePath)!);
      const minSavings = stopAtBudget !== undefined ? 300 : MIN_SAVINGS;

      if (isAlreadyReceipt || (before >= minLen && before - receipt.length >= minSavings)) {
        if (m.content !== receipt) {
          m.content = receipt;
          total -= before - m.content.length;
          folded++;
        }
        tracker.receiptCallIds.add(id);
        renderedReceipts.add(meta.filePath);
      }
      continue;
    }

    // 3. `search_code` -> Keep compact file:line map, strip surrounding context lines
    // Build folded hit map directly from structured SearchHitCollector
  if (meta?.name === "search_code" && meta.searchKey && m.content.length >= minLen) {
    const saved = tracker?.searchCollectors.get(meta.searchKey);
    if (saved) {
        const before = m.content.length;
        const maxLines = stopAtBudget !== undefined ? 10 : 15;
        const foldedSearch = saved.collector.formatFolded(saved.query, saved.subPath, maxLines);

        if (before - foldedSearch.length >= 200) {
            m.content = foldedSearch;
            tracker?.collapsedCallIds.add(id);
            total -= before - m.content.length;
            folded++;
        }
        continue;
    }
  }


    // 4. Generic fallback for other large tool outputs
    if (m.content.length < minLen) continue;
    const before = m.content.length;
    const previewLen = stopAtBudget !== undefined ? 160 : 400;
    m.content = `[较早的工具输出已折叠，原 ${before} 字符；关键结论请查阅 save_notes，勿盲目重复调用] ${m.content.slice(0, previewLen).replace(/\s+/g, " ")}…`;
    tracker?.collapsedCallIds.add(id);
    total -= before - m.content.length;
    folded++;
  }

  return { folded, total };
}

// ============================================================================
// 3. TIER 1: SOFT FOLD (Runs early at EARLY_FOLD_RATIO)
// ============================================================================

export function foldOldToolOutputs(
  messages: Msg[],
  ctx: ToolCtx,
  budget = CONTEXT_CHAR_BUDGET,
  keepRecent = 10,
  minLen = 1500
): number {
  const total = messages.reduce((s, m) => s + msgSize(m), 0);
  if (total < budget * EARLY_FOLD_RATIO) return 0;

  return foldToolOutputsPass(messages, total, ctx, keepRecent, minLen).folded;
}

// ============================================================================
// 4. TIER 2: HARD COMPACTION (Runs only if total still exceeds 100% of budget)
// ============================================================================

export function compactMessages(
  messages: Msg[],
  ctx: ToolCtx,
  budget = CONTEXT_CHAR_BUDGET,
  keepRecent = 8
): number {
  let total = messages.reduce((s, m) => s + msgSize(m), 0);
  if (total <= budget) return 0;

  // Step 1: Aggressively fold remaining tool outputs (lower minLen=400, keepRecent=8) until under budget
  const res = foldToolOutputsPass(messages, total, ctx, keepRecent, 400, budget);
  let folded = res.folded;
  total = res.total;

  // Step 2: If still over budget, fold large write_file/edit_file arguments in older assistant messages
  if (total > budget) {
    const tracker = getFoldTracker(ctx);
    const results = toolResults(messages);
    const cut = messages.length - keepRecent * 2;
    for (let i = 2; i < cut && total > budget; i++) {
      const m = messages[i] as any;
      for (const tc of m.tool_calls ?? []) {
        const raw: string = tc.function?.arguments ?? "";
        if (raw.length < 2000) continue;
        try {
          const a = JSON.parse(raw);
          if (!foldCallArgs(tc.function.name, a, tracker.fileMemories.get(a.path), results.get(tc.id))) continue;
          const next = JSON.stringify(a);
          total -= raw.length - next.length;
          tc.function.arguments = next;
          folded++;
        } catch { /* 参数本来就不是合法 JSON，不动它 */ }
      }
    }
  }

  return folded;
}