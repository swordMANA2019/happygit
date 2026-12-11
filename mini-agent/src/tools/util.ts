import type { ToolCtx } from "./context.js";
import type { Msg } from "../util.js";
import { enclosingSymbol } from "./outline.js";
import { includePatterns } from "./glob.js";

export const OMITTED_TAG_PREFIX = "<omitted ";
// ============================================================================
// 1. STATE TYPES & HELPERS (Attach `fileMemories` to your ToolCtx or session)
// ============================================================================

export type LineRange = [number, number]; // [startLine, endLine] (1-indexed, inclusive)

export interface FileMemory {
  relPath: string;
  totalLines: number;
  mtimeMs: number; // Used to detect if the file changed on disk since last read
  readRanges: LineRange[]; // Ranges the model has seen in the file's CURRENT content
  outline: Map<number, string>; // lineNum -> structural signature
  /** 历史里这个文件更早的读取输出已过时（之后被 edit_file 改过，或在磁盘上变了）：行号和内容都可能对不上 */
  stale: boolean;
}

/** 文本占几行："" 是 0 行，末尾的换行不单独算一行 */
export const lineCount = (s: string): number => (s === "" ? 0 : s.split(/\r?\n/).length - (/\r?\n$/.test(s) ? 1 : 0));

/*
 * 写操作的"一行事实"：write_file / edit_file / delete_file 成功时工具结果的第一行。
 * 折叠历史（context_manager）和变更清单（native/memory.ts）都要从工具结果里把它读回来，
 * 所以生成和解析放在一起，改格式时两边一起改。
 */
export function editFact(relPath: string, startLine: number, oldLines: number, newLines: number, totalLines: number): string {
  const delta = newLines - oldLines;
  const where = newLines > 0 ? `新内容在 L${startLine}-L${startLine + newLines - 1}` : `删除位置 L${startLine}`;
  return `已替换 ${relPath}：${oldLines} 行 → ${newLines} 行（${delta >= 0 ? "+" : ""}${delta}），${where}，文件共 ${totalLines} 行`;
}
/** 分组：1 路径、2 原行数、3 新行数、4 新内容区间、5 删除位置 */
export const EDIT_FACT_RE = /已替换 (.+?)：(\d+) 行 → (\d+) 行（[+-]?\d+），(?:新内容在 (L\d+-L\d+)|删除位置 (L\d+))，文件共 \d+ 行/;
export const writeFact = (relPath: string, totalLines: number) => `已写入 ${relPath}（共 ${totalLines} 行）`;
/** 分组：1 路径、2 行数 */
export const WRITE_FACT_RE = /已写入 (.+?)（共 (\d+) 行）/;
export const deleteFact = (relPath: string) => `已删除 ${relPath}`;
/** 分组：1 路径 */
export const DELETE_FACT_RE = /已删除 (.+)/;

/** 结构索引的简短文本（write_file 的结果、折叠后的 write_file 参数共用）；没有结构就是空串 */
export function outlineHint(mem: FileMemory | undefined, max = 15): string {
  if (!mem || mem.outline.size === 0) return "";
  const entries = [...mem.outline.values()];
  const more = entries.length > max ? `\n  …（共 ${entries.length} 项，已截断）` : "";
  return `\n结构索引：\n${entries.slice(0, max).map((s) => `  ${s}`).join("\n")}${more}`;
}

export interface CallMeta {
  name: string;
  filePath?: string;
  searchKey ?: string;
}

export interface SavedSearchEntry {
  collector: SearchHitCollector;
  query: string;
  subPath?: string;
}

export interface FoldStateTracker {
  fileMemories: Map<string, FileMemory>;
  receiptCallIds: Set<string>; // Stores tool_call_ids holding the primary unified Context Receipt for a file
  collapsedCallIds: Set<string>; // Stores tool_call_ids already collapsed into a 1-line pointer or generic fold
  callMeta: Map<string, CallMeta>; // Cached once per tool_call_id
  searchCollectors: Map<string, SavedSearchEntry>; // Structured hits per search query+scope
}

interface ContentHit {
  relPath: string;
  lineIdx: number; // 0-based
  lines: string[];
}

/** 单次 search_code 结果的字符预算（含开头摘要）。超出时逐级降低细节，而不是按命中条数硬切 */
export const SEARCH_OUTPUT_BUDGET = Number(process.env.AGENT_SEARCH_OUTPUT_CHARS ?? 6000);
/** 每个文件最多展示几条命中（其余只计数）：一个嘈杂文件不能占满整个结果 */
export const MAX_HITS_PER_FILE = 5;
/** 总命中数超过它，就明确告诉模型"查询过宽"，并给出按顺序的处理步骤 */
export const BROAD_QUERY_HITS = 100;

export interface FormatOpts {
  /** 搜索范围的可读描述，如"整个项目（含所有子目录）" */
  scopeLabel?: string;
  /** 多个备选关键字时，每个关键字的显示名（与构造时的 tests 一一对应） */
  labels?: string[];
  /** 省略开头的"范围/总数/分布"摘要行（结果由已有搜索推导而来时，调用方自己写说明） */
  omitHeader?: boolean;
  /** 输出字符预算，默认 SEARCH_OUTPUT_BUDGET */
  budget?: number;
  /** 因为是锁文件/压缩文件/生成文件而没有搜索内容的文件个数 */
  noiseSkipped?: number;
}

/**
 * 搜索结果收集器。只保存前 maxResults 条明细（每个文件最多 MAX_HITS_PER_FILE 条）；其余继续"计数"
 * （总数、文件数、按目录的分布、命中最多的文件、每个关键字各命中多少），这样模型能知道"到底还有多少、在哪里"，
 * 而不是靠猜子目录去重复搜索。输出大小由字符预算决定（见 format）。
 */
export class SearchHitCollector {
  private fileMatches: string[] = [];
  private fileMatchRel: string[] = [];
  private contentHits: ContentHit[] = [];
  private extra = 0;
  /** 有命中的文件（内容命中或文件名命中） */
  private fileSet = new Set<string>();
  /** 每个文件的内容命中总数 / 已保存的明细数 */
  private contentCounts = new Map<string, number>();
  private storedPerFile = new Map<string, number>();
  private dirCounts = new Map<string, number>();
  private queryCounts: number[];
  /** 超出明细上限后因为时间预算提前停止计数时置 false：总数只是下限 */
  countExact = true;

  constructor(private readonly maxResults: number, private readonly tests: RegExp[] = []) {
    this.queryCounts = tests.map(() => 0);
  }

  /** 明细已满（调用方据此决定何时开始计时；不再用于提前结束扫描） */
  get isFull(): boolean {
    return this.fileMatches.length + this.contentHits.length >= this.maxResults;
  }

  get hasHits(): boolean {
    return this.total > 0;
  }

  get total(): number {
    return this.fileMatches.length + this.contentHits.length + this.extra;
  }

  /** 已保存的明细条数 */
  get stored(): number {
    return this.fileMatches.length + this.contentHits.length;
  }

  /** 有命中没能显示出来（总数超限，或某个文件的命中超过每文件上限） */
  get truncated(): boolean {
    return this.extra > 0;
  }

  private tally(relPath: string, text: string, content: boolean): void {
    this.fileSet.add(relPath);
    if (content) this.contentCounts.set(relPath, (this.contentCounts.get(relPath) ?? 0) + 1);
    const segs = relPath.split(/[\\/]/);
    const dir = segs.slice(0, Math.min(segs.length - 1, 2)).join("/") || "(根目录)";
    this.dirCounts.set(dir, (this.dirCounts.get(dir) ?? 0) + 1);
    this.tests.forEach((t, i) => { if (t.test(text)) this.queryCounts[i]++; });
  }

  addFileMatch(relPath: string): void {
    this.tally(relPath, relPath.split(/[\\/]/).pop() ?? relPath, false);
    if (this.isFull) { this.extra++; return; }
    this.fileMatches.push(`${relPath}: (文件名匹配)`);
    this.fileMatchRel.push(relPath);
  }

  addContentHit(relPath: string, lineIdx: number, lines: string[]): void {
    this.tally(relPath, lines[lineIdx], true);
    const n = this.storedPerFile.get(relPath) ?? 0;
    if (this.isFull || n >= MAX_HITS_PER_FILE) { this.extra++; return; }
    this.storedPerFile.set(relPath, n + 1);
    this.contentHits.push({ relPath, lineIdx, lines });
  }

  /** 命中最多的几个目录（最多两级），如 "src/auth (23), docs (11)" */
  distribution(limit = 8): string {
    const rows = [...this.dirCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
    const more = this.dirCounts.size - rows.length;
    return rows.map(([d, n]) => `${d} (${n})`).join(", ") + (more > 0 ? ` 等另外 ${more} 个目录` : "");
  }

  /** 内容命中最多的几个文件，如 "src/a.ts (23), docs/b.md (9)" */
  topFiles(limit = 5): string {
    return [...this.contentCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([f, n]) => `${f} (${n})`).join(", ");
  }

  /**
   * 从一个"已完整"的搜索结果里，筛出落在 inScope 内、且满足新条件的命中（不重新扫描磁盘）。
   * 前提由调用方保证：新条件的匹配集合 ⊆ 本次搜索的匹配集合，且本搜索没有被截断。
   */
  derive(inScope: (relPath: string) => boolean, tests: RegExp[], maxResults: number): SearchHitCollector {
    const out = new SearchHitCollector(maxResults, tests);
    this.fileMatchRel.forEach((rel) => {
      const name = rel.split(/[\\/]/).pop() ?? rel;
      if (inScope(rel) && tests.some((t) => t.test(name))) out.addFileMatch(rel);
    });
    for (const h of this.contentHits) {
      if (inScope(h.relPath) && tests.some((t) => t.test(h.lines[h.lineIdx]))) out.addContentHit(h.relPath, h.lineIdx, h.lines);
    }
    return out;
  }

  private countText(): string {
    return this.countExact ? `共 ${this.total} 处` : `至少 ${this.total} 处`;
  }

  /** 开头的摘要：范围、总数、是否完整、（被截断时）命中最多的文件和分布、下一步怎么做；多个关键字时给出各自的命中数 */
  summary(opts: FormatOpts = {}): string {
    const where = opts.scopeLabel ?? "整个项目";
    const lines: string[] = [];
    if (!this.truncated) {
      lines.push(`✔ 范围：${where}｜共 ${this.total} 处匹配（${this.fileSet.size} 个文件）｜结果完整：该范围内没有更多匹配，不需要再换子目录、换大小写或写法重复搜索同一关键词`);
    } else {
      lines.push(
        `⚠ 范围：${where}｜${this.countText()}匹配（${this.fileSet.size}${this.countExact ? "" : "+"} 个文件），仅显示其中 ${this.stored} 条` +
        `（每个文件最多 ${MAX_HITS_PER_FILE} 条，总数最多 ${this.maxResults} 条）` +
        (this.contentCounts.size ? `｜命中最多的文件：${this.topFiles()}` : "") +
        `｜命中分布：${this.distribution()}`,
      );
      if (this.total > BROAD_QUERY_HITS) {
        lines.push(
          `查询过宽（${this.countText()}），不要指望把结果看全。按顺序处理：` +
          `① 对「命中分布」里路径名与你当前任务相关的目录，用 sub_path 搜同一关键字；` +
          `② 或换一个更具体、此前没搜过的关键字（完整的标识符、报错原文）；` +
          `③ 或对「命中最多的文件」里与任务相关的那个直接 read_file。`,
        );
      } else {
        lines.push(
          `想看未显示的部分：① 标有「另有 N 处」的文件，直接 read_file；` +
          `② 其余文件：对「命中分布」里还没出现在下面的目录，用 sub_path 搜同一关键字（不要对已显示的目录重复搜索）。`,
        );
      }
    }
    if (this.tests.length > 1) {
      const labels = opts.labels ?? this.tests.map((_, i) => `#${i + 1}`);
      lines.push(`各关键字命中：${labels.map((l, i) => `${l} ${this.queryCounts[i]}`).join(" ／ ")}`);
    }
    return lines.join("\n");
  }

  private groupByFile(): Map<string, ContentHit[]> {
    const byFile = new Map<string, ContentHit[]>();
    for (const h of this.contentHits) {
      const list = byFile.get(h.relPath) ?? [];
      list.push(h);
      byFile.set(h.relPath, list);
    }
    return byFile;
  }

  /**
   * 按细节档位渲染内容命中：3 / 1 = 上下各 N 行上下文；0 = 每条命中一行；"files" = 每个文件只给命中数和首个命中行。
   * 每个文件被每文件上限隐藏的命中数会标出来。
   */
  private renderTier(tier: 3 | 1 | 0 | "files" | "paths"): string[] {
    const rows: string[] = [];
    const hiddenNote = (rel: string): string[] => {
      const h = (this.contentCounts.get(rel) ?? 0) - (this.storedPerFile.get(rel) ?? 0);
      return h > 0 ? [`  …该文件另有 ${h} 处匹配未显示（read_file 查看）`] : [];
    };

    for (const [relPath, hits] of this.groupByFile().entries()) {
      const total = this.contentCounts.get(relPath) ?? hits.length;
      // 命中所在的函数/类/选择器：模型不用为了"这行属于哪个函数"再去读文件
      const ext = relPath.slice(relPath.lastIndexOf(".") + 1).toLowerCase();
      const labelAt = new Map<number, string>();
      for (const h of hits) {
        const s = tier === "paths" || tier === "files" ? null : enclosingSymbol(h.lines, h.lineIdx, ext);
        if (s) labelAt.set(h.lineIdx, `  [in ${s}]`);
      }
      if (tier === "paths") {
        rows.push(`📄 ${relPath} (${total} 处)`);
        continue;
      }
      if (tier === "files") {
        const f = hits[0];
        rows.push(`📄 ${relPath} (${total} 处) 首个 ${f.lineIdx + 1}: ${f.lines[f.lineIdx].trim().slice(0, 100)}`);
        continue;
      }
      if (tier === 0) {
        rows.push(`📄 ${relPath} (${total} 处匹配):`);
        for (const h of hits) rows.push(`  ${h.lineIdx + 1}: ${h.lines[h.lineIdx].trim().slice(0, 160)}${labelAt.get(h.lineIdx) ?? ""}`);
        rows.push(...hiddenNote(relPath));
        continue;
      }

      // Merge overlapping [start, end] context windows
      const fileLen = hits[0].lines.length;
      const hitSet = new Set(hits.map((h) => h.lineIdx));
      const windows: Array<[number, number]> = [];
      for (const h of hits) {
        const s = Math.max(0, h.lineIdx - tier);
        const e = Math.min(fileLen - 1, h.lineIdx + tier);
        const last = windows[windows.length - 1];
        if (last && s <= last[1] + 1) {
          last[1] = Math.max(last[1], e);
        } else {
          windows.push([s, e]);
        }
      }

      rows.push(`📄 ${relPath}:`);
      for (const [s, e] of windows) {
        for (let i = s; i <= e; i++) {
          const marker = hitSet.has(i) ? ">" : " ";
          rows.push(`${marker} ${i + 1}: ${hits[0].lines[i].slice(0, 180)}${hitSet.has(i) ? labelAt.get(i) ?? "" : ""}`);
        }
        if (windows.length > 1) rows.push("  ---");
      }
      rows.push(...hiddenNote(relPath));
    }
    return rows;
  }

  /**
   * 在字符预算内输出：依次尝试 ±3 行上下文 → ±1 行 → 每条命中一行 → 每个文件一行，取第一个放得下的档位
   * （命中少就给足上下文，命中多就只给定位信息；定位之后再 read_file 看细节）。最后一档仍超出时才截断行。
   */
  format(query: string, skipped: number, opts: FormatOpts = {}): string {
    const notes: string[] = [];
    if (skipped > 0) {
      notes.push(`（另有 ${skipped} 个文件/目录因过大或无法读取被跳过）`);
    }
    if ((opts.noiseSkipped ?? 0) > 0) {
      notes.push(`（已跳过 ${opts.noiseSkipped} 个锁文件/压缩文件/生成文件（package-lock.json、*.min.js、*.generated.* 等）的内容；需要查它们请把具体文件作为 sub_path，或直接 read_file）`);
    }
    const tail = notes.length ? `\n${notes.join("\n")}` : "";

    if (!this.hasHits) {
      return `未找到匹配：${query}｜范围：${opts.scopeLabel ?? "整个项目"}（已搜遍）。大小写、下划线/连字符/驼峰的写法差异已自动兼容，不必再换写法重试；` +
        `若是词形变化，请搜词根（子串匹配）或把候选放进 queries 一次搜完；仍没有就说明这个词不在代码里，改用 list_files / read_file 或向用户确认${tail}`;
    }
    const head = opts.omitHeader ? "" : `${this.summary(opts)}\n`;
    const budget = opts.budget ?? SEARCH_OUTPUT_BUDGET;
    const room = Math.max(budget - head.length - tail.length, 400);

    const tiers = [3, 1, 0, "files", "paths"] as const;
    const noteFor = (t: (typeof tiers)[number]): string =>
      t === 0 ? "（匹配较多，已省略上下文行；请针对目标文件调用 read_file 查看前后代码）"
      : t === "files" ? "（命中太多，只列出每个文件的命中数和首个命中行；请针对目标文件调用 read_file）"
      : t === "paths" ? "（命中文件太多，只列出每个文件的命中数；请针对目标文件调用 read_file，或先缩小范围）"
      : "";

    let rows: string[] = [];
    let note = "";
    for (const t of tiers) {
      rows = [...this.fileMatches, ...this.renderTier(t)];
      note = noteFor(t);
      if (rows.join("\n").length + note.length + 1 <= room) break;
    }

    // 最后一档仍然放不下（文件特别多）：按行截断，并说明（档位说明不能被截掉）
    const notes2: string[] = note ? [note] : [];
    if (rows.join("\n").length + note.length + 1 > room) {
      const limit = room - note.length - 140;
      const kept: string[] = [];
      let used = 0;
      for (const r of rows) {
        if (used + r.length + 1 > limit) break;
        kept.push(r);
        used += r.length + 1;
      }
      notes2.unshift(`…（受输出长度限制，另有 ${rows.length - kept.length} 行未列出；请缩小范围，或对目标文件 read_file）`);
      rows = kept;
    }

    return head + [...rows, ...notes2].join("\n") + tail;
  }

  /** Builds the strict, context-stripped folded summary directly from structured hits (zero string parsing) */
  formatFolded(query: string, subPath?: string, maxLines = 15): string {
    const scope = subPath ?? "整个工作区";
    const state = this.truncated ? "被截断，只保留了部分命中" : "结果完整";
    const header =
      `[已折叠搜索记录 | query="${query}" in ${scope} | ${this.countText()}匹配（${this.fileSet.size} 个文件，${state}）` +
      ` | 上下文行已省略，保留命中索引；请勿重复相同搜索]`;

    if (!this.hasHits) return header;

    const compactRows: string[] = [...this.fileMatches];
    for (const [relPath, hits] of this.groupByFile().entries()) {
      compactRows.push(`📄 ${relPath} (${this.contentCounts.get(relPath) ?? hits.length} 处匹配):`);
      for (const h of hits) {
        compactRows.push(`  ${h.lineIdx + 1}: ${h.lines[h.lineIdx].trim().slice(0, 120)}`);
      }
    }

    const kept = compactRows.slice(0, maxLines);
    const more = compactRows.length > maxLines ? `\n  …（其余 ${compactRows.length - maxLines} 条命中已省略）` : "";
    return `${header}\n${kept.join("\n")}${more}`;
  }
}

const trackerFallback = new WeakMap<object, FoldStateTracker>();

/** Retrieves or initializes the FoldStateTracker bound to `ctx` */
export function getFoldTracker(ctx: ToolCtx): FoldStateTracker {
  if ((ctx as any).foldTracker) return (ctx as any).foldTracker;
  let tracker = trackerFallback.get(ctx);
  if (!tracker) {
    tracker = {
      fileMemories: new Map(),
      receiptCallIds: new Set(),
      collapsedCallIds: new Set(),
      callMeta: new Map(),
      searchCollectors: new Map(),
    };
    trackerFallback.set(ctx, tracker);
  }
  return tracker;
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: LineRange[] = [[...sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const [curStart, curEnd] = sorted[i];
    const last = merged[merged.length - 1];
    if (curStart <= last[1] + 1) {
      last[1] = Math.max(last[1], curEnd);
    } else {
      merged.push([curStart, curEnd]);
    }
  }
  return merged;
}

/** Deterministic, zero-token structural extractor for code, HTML, CSS, logs, JSON/YAML */
function extractStructure(relPath: string, lines: string[], startLine: number, outline: Map<number, string>) {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";

  lines.forEach((rawLine, idx) => {
    const lineNum = startLine + idx;
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    if (["ts", "tsx", "js", "jsx", "py", "go", "java", "rs", "cpp", "c"].includes(ext)) {
      if (/^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|struct|def|func|fn)\s+\w+/.test(trimmed)) {
        outline.set(lineNum, `L${lineNum}: ${trimmed.slice(0, 80)}`);
      }
    } else if (["html", "vue", "svelte"].includes(ext)) {
      if (/<(header|nav|main|section|article|form|footer|table|script|template)\b|id=["'][^"']+["']/.test(trimmed)) {
        outline.set(lineNum, `L${lineNum}: ${trimmed.slice(0, 80)}`);
      }
    } else if (["css", "scss", "less"].includes(ext)) {
      if (/^(@media|@keyframes|:root|[.#a-zA-Z][\w\s,>~+.-]*\{)/.test(trimmed)) {
        outline.set(lineNum, `L${lineNum}: ${trimmed.slice(0, 80)}`);
      }
    } else if (ext === "log" || ext === "txt") {
      if (/\b(ERROR|FATAL|WARN|Exception|Traceback|Failed)\b/i.test(trimmed)) {
        outline.set(lineNum, `L${lineNum}: ${trimmed.slice(0, 100)}`);
      }
    } else if (["json", "yaml", "yml", "toml"].includes(ext)) {
      // Top-level or shallow keys (indentation <= 2 spaces)
      if (/^(\s{0,2}["']?[\w.-]+["']?\s*:|\[[\w.-]+\])/.test(rawLine)) {
        outline.set(lineNum, `L${lineNum}: ${trimmed.slice(0, 80)}`);
      }
    }
  });
}

/** Called by fs.ts -> readFile to record read line ranges and extract structural outline */
export function recordFileRead(
  ctx: ToolCtx,
  relPath: string,
  totalLines: number,
  mtimeMs: number,
  startLine: number,
  endLine: number,
  sliceLines: string[]
): void {
  const tracker = getFoldTracker(ctx);
  let mem = tracker.fileMemories.get(relPath);

  if (!mem || mem.mtimeMs !== mtimeMs) {
    mem = {
      relPath,
      totalLines,
      mtimeMs,
      readRanges: [],
      outline: new Map(),
      stale: mem !== undefined, // 读过之后文件在磁盘上变了：更早的读取输出已过时
    };
    tracker.fileMemories.set(relPath, mem);
  }

  mem.readRanges = mergeRanges([...mem.readRanges, [startLine, endLine]]);
  extractStructure(relPath, sliceLines, startLine, mem.outline);
}

/**
 * Called by fs.ts -> writeFile / editFile to sync FileMemory immediately after disk writes.
 * seen 省略 = write_file：整份内容是模型自己写的，等于全文已读；
 * 传入 = edit_file：模型只看到了编辑结果里展示的那几段，历史里更早的读取输出已过时。
 */
export function recordFileWrite(
  ctx: ToolCtx,
  relPath: string,
  mtimeMs: number,
  fullContent: string,
  seen?: LineRange[]
): void {
  const lines = fullContent.split(/\r?\n/);
  const outline = new Map<number, string>();
  extractStructure(relPath, lines, 1, outline);

  getFoldTracker(ctx).fileMemories.set(relPath, {
    relPath,
    totalLines: lines.length,
    mtimeMs,
    readRanges: seen ? mergeRanges(seen) : [[1, lines.length]],
    outline,
    stale: seen !== undefined,
  });
}

/** Called by fs.ts -> deleteFile to clear stale memory */
export function recordFileDelete(ctx: ToolCtx, relPath: string): void {
  getFoldTracker(ctx).fileMemories.delete(relPath);
}

/** include / regex 参数的标识（没用就是空串）：同样的关键字换了过滤条件就是另一次搜索 */
export function searchOptTag(include: unknown, regex: unknown): string {
  const inc = includePatterns(include).join(",");
  return `${regex === true ? "re" : ""}${inc ? `@${inc}` : ""}`;
}

/** search_code 一次调用的标识（折叠历史时用它找回结构化命中）：主关键字 + 备选关键字 + 子路径 + include/regex */
export function searchKeyOf(query: unknown, queries: unknown, subPath: unknown, optTag = ""): string {
  const all = [query, ...(Array.isArray(queries) ? queries : [])].filter((x) => typeof x === "string");
  return `${all.join("|")}::${typeof subPath === "string" ? subPath : ""}${optTag ? `::${optTag}` : ""}`;
}

export function recordSearchCollector(
  ctx: ToolCtx,
  query: string,
  queries: unknown,
  subPath: string | undefined,
  collector: SearchHitCollector,
  optTag = ""
): void {
  const label = [query, ...(Array.isArray(queries) ? queries : [])].filter((x) => typeof x === "string").join(" | ");
  getFoldTracker(ctx).searchCollectors.set(searchKeyOf(query, queries, subPath, optTag), { collector, query: label, subPath });
}

/** Helper to map tool_call_id -> { name, filePath } from assistant messages */
/** Incrementally parses only unseen `tool_call_id`s and caches them on `tracker.callMeta` */
export function getOrBuildCallMeta(messages: Msg[], tracker?: FoldStateTracker): Map<string, CallMeta> {
  const callMeta = tracker?.callMeta ?? new Map<string, CallMeta>();

  for (const m of messages as any[]) {
    if (!Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (!tc.id || callMeta.has(tc.id)) continue;

      const name = tc.function?.name;
      if (!name) continue;
      let filePath: string | undefined;
      let searchKey: string | undefined;

      if (typeof tc.function?.arguments === "string") {
        try {
          const args = JSON.parse(tc.function.arguments);
          if (name === "read_file") {
            filePath = args.path ?? args.file_path ?? args.p;
          } else if (name === "search_code") {
            searchKey = searchKeyOf(args.query ?? "", args.queries, args.sub_path, searchOptTag(args.include, args.regex));
          }
        } catch { /* ignore malformed JSON */ }
      }
      callMeta.set(tc.id, { name, filePath, searchKey });
    }
  }
  return callMeta;
}