import type { ToolCtx } from "./context.js";
import type { Msg } from "../util.js";

export const OMITTED_TAG_PREFIX = "<omitted ";
// ============================================================================
// 1. STATE TYPES & HELPERS (Attach `fileMemories` to your ToolCtx or session)
// ============================================================================

export type LineRange = [number, number]; // [startLine, endLine] (1-indexed, inclusive)

export interface FileMemory {
  relPath: string;
  totalLines: number;
  mtimeMs: number; // Used to detect if the file changed on disk since last read
  readRanges: LineRange[];
  outline: Map<number, string>; // lineNum -> structural signature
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

export class SearchHitCollector {
  private fileMatches: string[] = [];
  private contentHits: ContentHit[] = [];

  constructor(private readonly maxResults: number) {}

  get isFull(): boolean {
    return this.fileMatches.length + this.contentHits.length >= this.maxResults;
  }

  get hasHits(): boolean {
    return this.fileMatches.length > 0 || this.contentHits.length > 0;
  }

  addFileMatch(relPath: string): void {
    if (!this.isFull) {
      this.fileMatches.push(`${relPath}: (文件名匹配)`);
    }
  }

  addContentHit(relPath: string, lineIdx: number, lines: string[]): void {
    if (!this.isFull) {
      this.contentHits.push({ relPath, lineIdx, lines });
    }
  }

  /** Dynamically chooses ±3, ±1, or 0 context lines based on hit density and groups by file */
  format(query: string, skipped: number, requestedContext?: number): string {
    const notes: string[] = [];
    if (this.isFull) {
      notes.push(`（结果已达上限 ${this.maxResults} 条，可能还有更多匹配；可传入更精确的关键词或指定 sub_path）`);
    }
    if (skipped > 0) {
      notes.push(`（另有 ${skipped} 个文件/目录因过大或无法读取被跳过）`);
    }
    const tail = notes.length ? `\n${notes.join("\n")}` : "";

    if (!this.hasHits) {
      return `未找到匹配：${query}${tail}`;
    }

    const adaptiveCtx =
      this.contentHits.length <= 5 ? 3 :
      this.contentHits.length <= 12 ? 1 : 0;

    const ctxLines =
      requestedContext !== undefined
        ? Math.min(Math.max(0, requestedContext), this.contentHits.length > 10 ? 2 : 10)
        : adaptiveCtx;

    const out: string[] = [...this.fileMatches];
    const byFile = new Map<string, ContentHit[]>();

    for (const h of this.contentHits) {
      const list = byFile.get(h.relPath) ?? [];
      list.push(h);
      byFile.set(h.relPath, list);
    }

    for (const [relPath, hits] of byFile.entries()) {
      if (ctxLines === 0) {
        out.push(`📄 ${relPath} (${hits.length} 处匹配):`);
        for (const h of hits) {
          out.push(`  ${h.lineIdx + 1}: ${h.lines[h.lineIdx].trim().slice(0, 160)}`);
        }
        continue;
      }

      // Merge overlapping [start, end] context windows
      const fileLen = hits[0].lines.length;
      const hitSet = new Set(hits.map((h) => h.lineIdx));
      const windows: Array<[number, number]> = [];

      for (const h of hits) {
        const s = Math.max(0, h.lineIdx - ctxLines);
        const e = Math.min(fileLen - 1, h.lineIdx + ctxLines);
        const last = windows[windows.length - 1];
        if (last && s <= last[1] + 1) {
          last[1] = Math.max(last[1], e);
        } else {
          windows.push([s, e]);
        }
      }

      out.push(`📄 ${relPath}:`);
      for (const [s, e] of windows) {
        for (let i = s; i <= e; i++) {
          const marker = hitSet.has(i) ? ">" : " ";
          out.push(`${marker} ${i + 1}: ${hits[0].lines[i].slice(0, 180)}`);
        }
        if (windows.length > 1) out.push("  ---");
      }
    }

    if (ctxLines === 0 && this.contentHits.length > 0) {
      out.push(`（匹配较多，已省略上下文行；请针对目标文件调用 read_file 查看前后代码，或传入 sub_path 缩小范围）`);
    }

    return out.join("\n") + tail;
  }

  /** Builds the strict, context-stripped folded summary directly from structured hits (zero string parsing) */
  formatFolded(query: string, subPath?: string, maxLines = 15): string {
    const scope = subPath ?? "整个工作区";
    const header = `[已折叠搜索记录 | query="${query}" in ${scope} | 上下文行已省略，保留命中索引；请勿重复相同搜索]`;

    if (!this.hasHits) return header;

    const compactRows: string[] = [...this.fileMatches];
    const byFile = new Map<string, ContentHit[]>();

    for (const h of this.contentHits) {
      const list = byFile.get(h.relPath) ?? [];
      list.push(h);
      byFile.set(h.relPath, list);
    }

    for (const [relPath, hits] of byFile.entries()) {
      compactRows.push(`📄 ${relPath} (${hits.length} 处匹配):`);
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
    };
    tracker.fileMemories.set(relPath, mem);
  }

  mem.readRanges = mergeRanges([...mem.readRanges, [startLine, endLine]]);
  extractStructure(relPath, sliceLines, startLine, mem.outline);
}

/** Called by fs.ts -> writeFile / editFile to sync FileMemory immediately after disk writes */
export function recordFileWrite(
  ctx: ToolCtx,
  relPath: string,
  mtimeMs: number,
  fullContent: string
): void {
  const lines = fullContent.split(/\r?\n/);
  const outline = new Map<number, string>();
  extractStructure(relPath, lines, 1, outline);

  const tracker = getFoldTracker(ctx);
  tracker.fileMemories.set(relPath, {
    relPath,
    totalLines: lines.length,
    mtimeMs,
    readRanges: [[1, lines.length]],
    outline,
  });
}

/** Called by fs.ts -> deleteFile to clear stale memory */
export function recordFileDelete(ctx: ToolCtx, relPath: string): void {
  getFoldTracker(ctx).fileMemories.delete(relPath);
}

export function recordSearchCollector(
  ctx: ToolCtx,
  query: string,
  subPath: string | undefined,
  collector: SearchHitCollector
): void {
  const key = `${query}::${subPath ?? ""}`;
  getFoldTracker(ctx).searchCollectors.set(key, { collector, query, subPath });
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
            searchKey = `${args.query ?? ""}::${args.sub_path ?? ""}`;
          }
        } catch { /* ignore malformed JSON */ }
      }
      callMeta.set(tc.id, { name, filePath, searchKey });
    }
  }
  return callMeta;
}