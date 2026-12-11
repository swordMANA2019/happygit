import fs from "node:fs/promises";
import path from "node:path";
import { IGNORE } from "../config/config.js";
import { resolvePath, isSensitivePath, isUnderAny, type ResolveResult } from "../guard.js";
import { classify, decide, type FileOp } from "../policy.js";
import { autoAllowed } from "../ui/confirm.js";
import type { ToolCtx } from "./context.js";
import {
  OMITTED_TAG_PREFIX, recordFileRead, recordFileWrite, recordFileDelete, getFoldTracker, lineCount, outlineHint, type LineRange,
  editFact, writeFact, deleteFact,
} from "./util.js"
import { hasOutline, outlineOf } from "./outline.js";

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 2000;

const looksBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

function hint(r: Pick<ResolveResult, "note" | "candidates">, op: string): string {
  const head = `无法${op}：${r.note}`;
  if (r.candidates.length === 1) {
    return `${head}\n你是不是想操作这个文件？→ ${r.candidates[0]}（请用该相对路径重试）`;
  }
  if (r.candidates.length > 1) {
    return `${head}\n候选：\n${r.candidates.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n请用上述准确路径重试，或用 list_files 进一步确认。`;
  }
  return `${head}\n请先用 list_files / search_code 确认真实路径后再操作。`;
}

/** 读类工具可以使用的解析结果 */
export const isReadable = (r: ResolveResult) => r.status === "exact" || r.status === "converged" || r.status === "external";

/**
 * 读类工具（read_file / list_files / read_document / view_image）的统一解析：
 * 项目内照常；项目外已存在的路径 → 首次需要用户授权，授权后整个所在目录在本会话内可读（只读）。
 * 写操作不走这里，仍然只能在项目内。
 */
export async function resolveForRead(ctx: ToolCtx, p: unknown): Promise<ResolveResult> {
  const r = resolvePath(ctx.root, p, { external: true });
  if (r.status !== "external") return r;
  if (isUnderAny(r.abs, ctx.extraRoots)) return r;

  let dir = r.abs;
  try { if (!(await fs.stat(r.abs)).isDirectory()) dir = path.dirname(r.abs); } catch { /* 按原路径处理 */ }

  const ok = autoAllowed() ? true : ctx.askExternal ? await ctx.askExternal(dir) : false;
  if (!ok) {
    return {
      status: "outside", abs: r.abs, candidates: [],
      note: `${r.abs} 在工作目录外，需要用户授权才能读取${ctx.askExternal ? "（用户未同意）" : "（当前是非交互环境，可用 --yes 启动，或 /cd 切换到该目录）"}。不要重复尝试；请在回复里说明这一点。`,
    };
  }
  ctx.extraRoots.add(dir);
  console.error(`[audit] EXTERNAL READ GRANTED ${dir}`);
  return r;
}

/**
 * 写操作的统一闸门：风险评估 → 必要时请用户确认。
 * 返回 null 表示放行；返回字符串则是"拒绝原因"，作为观察交还给模型。
 */
async function gate(ctx: ToolCtx, op: FileOp): Promise<string | null> {
  // 图引擎的审批节点可能已经就这次操作问过用户：把一次性授权交给 decide()，
  // 由 decide() 在 deny 判定之后决定是否放行（deny 永远优先，不会被授权越过）。
  const d = decide(op, ctx.approved, ctx.preApproved);
  // 一次性授权用完即删，避免变成永久放行
  ctx.preApproved?.delete(op.resolved.abs);
  if (d.verdict === "allow") return null;
  if (d.verdict === "deny") return `[已拒绝] ${d.why}`;

  if (autoAllowed()) {
    console.error(`[audit] AUTO-APPROVED ${op.action} ${op.path}（${d.why}）`);
    return null;
  }
  if (!ctx.approve) {
    return `[需要用户确认，但当前是非交互环境，未执行] ${op.action} ${op.path}（${d.why}）。请换一种不需要该操作的方案，或在总结里说明，让用户手动处理（也可用 --yes 启动）。`;
  }
  const ans = await ctx.approve([{ ...op, reason: d.why }]);
  if (ans === "no") {
    return `[用户拒绝] 用户不同意对 ${op.path} 执行 ${op.action}。不要重复尝试同一操作；换一种方案，或在总结中说明。`;
  }
  if (ans === "always") ctx.approved.add(op.resolved.abs);
  return null;
}

/** start/end 为 1-based 闭区间 */
export async function readFile(ctx: ToolCtx, p: unknown, start?: number, end?: number): Promise<string> {
  const r = await resolveForRead(ctx, p);
  if (!isReadable(r)) return hint(r, "读取");

  const st = await fs.stat(r.abs);
  if (st.isDirectory()) return `${String(p)} 是目录，请用 list_files`;
  const ranged = start !== undefined || end !== undefined;
  if (st.size > MAX_READ_BYTES && !ranged) {
    return `文件过大（${(st.size / 1024 / 1024).toFixed(1)}MB），请用 start_line/end_line 分段读取，或用 search_code 定位`;
  }
  const buf = await fs.readFile(r.abs);
  if (looksBinary(buf)) return `${String(p)} 是二进制文件，无法按文本读取`;

  const lines = buf.toString("utf-8").split(/\r?\n/);
  const s = Math.max(start ?? 1, 1);
  let e = Math.min(end ?? lines.length, lines.length);
  let note = "";
  if (!ranged && e - s + 1 > MAX_READ_LINES) {
    e = s + MAX_READ_LINES - 1;
    note = `\n…（共 ${lines.length} 行，仅显示前 ${MAX_READ_LINES} 行，用 start_line 继续读取）`;
  }
  if (s > lines.length) return `文件只有 ${lines.length} 行`;

  const slice = lines.slice(s - 1, e);
  recordFileRead(ctx, String(p), lines.length, st.mtimeMs, s, e, slice);
  return slice.map((l, i) => `${s + i}: ${l}`).join("\n") + note;
}

export async function writeFile(ctx: ToolCtx, p: unknown, content: string): Promise<string> {
  if (content.includes(OMITTED_TAG_PREFIX)) {
    return `错误：content 包含历史省略标记（${OMITTED_TAG_PREFIX}... />），已拦截写入。请先调用 read_file 获取完整代码后再写入。`;
  }
  const r = resolvePath(ctx.root, p, { intent: "write", create: true });
  if (r.status !== "exact" && r.status !== "converged" && r.status !== "new") return hint(r, "写入");

  const exists = r.status !== "new";
  const before = exists ? await fs.readFile(r.abs, "utf-8").catch(() => "") : "";
  const op = classify(
    { path: String(p), action: exists ? "edit" : "create", before, after: content, reason: "write_file", resolved: r },
    ctx.task,
  );
  const refused = await gate(ctx, op);
  if (refused) return refused;

  await ctx.workspace.record(r.abs);
  await fs.mkdir(path.dirname(r.abs), { recursive: true });
  await fs.writeFile(r.abs, content, "utf-8");

  const st = await fs.stat(r.abs).catch(() => null);
  if (st) recordFileWrite(ctx, String(p), st.mtimeMs, content);

  console.error(`[audit] WRITE ${r.abs}`);
  const total = content.split(/\r?\n/).length;
  const outline = total >= 30 ? outlineHint(getFoldTracker(ctx).fileMemories.get(String(p))) : "";
  return `${writeFact(String(p), total)}${outline}`;
}

/** 编辑结果里新内容前后各带几行上下文 */
const EDIT_CONTEXT = 3;
/** 新内容不超过这么多行就整段展示；更长的只展示头尾（各 EDIT_CONTEXT 行） */
const EDIT_SHOW_MAX = 12;

/** edit_file 结果里的代码片段（行号格式与 read_file 相同），以及模型因此"看过"的行区间 */
function editSnippet(lines: string[], start: number, newLines: number): { snippet: string; seen: LineRange[] } {
  const end = start + Math.max(newLines, 1) - 1;          // 纯删除：以删除位置那一行为中心
  const from = Math.max(1, start - EDIT_CONTEXT);
  const to = Math.min(lines.length, end + EDIT_CONTEXT);
  const show = (a: number, b: number) => lines.slice(a - 1, b).map((l, i) => `${a + i}: ${l}`).join("\n");
  if (newLines <= EDIT_SHOW_MAX) return { snippet: show(from, to), seen: [[from, to]] };

  const headEnd = start + EDIT_CONTEXT - 1;
  const tailStart = end - EDIT_CONTEXT + 1;
  return {
    snippet: `${show(from, headEnd)}\n…（中间 ${tailStart - headEnd - 1} 行未展示，需要时 read_file L${headEnd + 1}-L${tailStart - 1}）\n${show(tailStart, to)}`,
    seen: [[from, headEnd], [tailStart, to]],
  };
}

export async function editFile(ctx: ToolCtx, p: unknown, oldText: string, newText: string): Promise<string> {
  if (!oldText) return "old_text 不能为空；新建文件请用 write_file";
  if (oldText.includes(OMITTED_TAG_PREFIX) || newText.includes(OMITTED_TAG_PREFIX)) {
    return `错误：old_text 或 new_text 包含历史省略标记（${OMITTED_TAG_PREFIX}... />），已拦截编辑。请先调用 read_file 获取真实代码行后再修改。`;
  }
  const r = resolvePath(ctx.root, p, { intent: "write" });
  if (r.status !== "exact" && r.status !== "converged") return hint(r, "编辑");

  const src = await fs.readFile(r.abs, "utf-8");

  // Windows 上文件常是 CRLF，而模型输出的是 LF，直接比较永远匹配不上
  const crlf = src.includes("\r\n");
  const norm = (s: string) => (crlf ? s.replace(/\r?\n/g, "\r\n") : s.replace(/\r\n/g, "\n"));
  const o = norm(oldText);
  const n = norm(newText);

  const count = src.split(o).length - 1;
  if (count === 0) {
    const firstLine = oldText.split(/\r?\n/).find((l) => l.trim());
    const at = firstLine ? src.split(/\r?\n/).findIndex((l) => l.includes(firstLine.trim())) : -1;
    return at >= 0
      ? `未找到完全匹配的文本。old_text 的首行大致出现在第 ${at + 1} 行，请 read_file 核对缩进/空白后重试`
      : `未找到匹配文本，请先 read_file 获取最新内容`;
  }
  if (count > 1) return `匹配到 ${count} 处，old_text 不够唯一，请扩大上下文`;

  // 必须用函数替换：字符串形式的 new_text 里若含 $& $1 $$ 会被 replace 当作特殊模式解释
  const next = src.replace(o, () => n);
  const op = classify({ path: String(p), action: "edit", before: src, after: next, reason: "edit_file", resolved: r }, ctx.task);
  const refused = await gate(ctx, op);
  if (refused) return refused;

  await ctx.workspace.record(r.abs);
  await fs.writeFile(r.abs, next, "utf-8");

  const lines = next.split(/\r?\n/);
  const start = src.slice(0, src.indexOf(o)).split(/\r?\n/).length;
  const newLines = lineCount(n);
  const { snippet, seen } = editSnippet(lines, start, newLines);

  const st = await fs.stat(r.abs).catch(() => null);
  if (st) recordFileWrite(ctx, String(p), st.mtimeMs, next, seen);

  console.error(`[audit] EDIT ${r.abs}`);
  return `${editFact(String(p), start, lineCount(o), newLines, lines.length)}\n${snippet}`;
}

/** 删除一律需要确认；journal 里保留了原内容，所以可以 /undo */
export async function deleteFile(ctx: ToolCtx, p: unknown): Promise<string> {
  const r = resolvePath(ctx.root, p, { intent: "write" });
  if (r.status !== "exact" && r.status !== "converged") return hint(r, "删除");
  const st = await fs.stat(r.abs);
  if (st.isDirectory()) return `${String(p)} 是目录；出于安全考虑只允许删除单个文件`;

  const before = st.size <= MAX_READ_BYTES ? await fs.readFile(r.abs, "utf-8").catch(() => "") : "";
  const op = classify({ path: String(p), action: "delete", before, after: "", reason: "delete_file", resolved: r }, ctx.task);
  const refused = await gate(ctx, op);
  if (refused) return refused;

  await ctx.workspace.record(r.abs);
  await fs.unlink(r.abs);

  recordFileDelete(ctx, String(p));
  
  console.error(`[audit] DELETE ${r.abs}`);
  return deleteFact(String(p));
}

/** symbols=true 时：最多读多少个文件、每个文件最大多大、符号概览总共最多多少字符（超出的文件只列名字） */
const SYMBOL_FILES = 150;
const SYMBOL_MAX_BYTES = 200 * 1024;
const SYMBOL_BUDGET_CHARS = 12000;

export async function listFiles(ctx: ToolCtx, p: unknown, depth = 3, symbols = false): Promise<string> {
  const r = await resolveForRead(ctx, p ?? ".");
  if (!isReadable(r)) return hint(r, "列出");
  const parts: string[] = [];
  const LIMIT = 500;
  let truncated = false;
  let symFiles = 0;
  let symChars = 0;
  let symCut = false;

  /** 文件后面附的符号概览；读不了/不是源码/超出预算就返回空串 */
  async function symbolsOf(abs: string, name: string): Promise<string> {
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!hasOutline(ext) || /\.(min|bundle|generated)\./i.test(name)) return "";   // 压缩/生成文件的符号没有意义
    if (symFiles >= SYMBOL_FILES || symChars >= SYMBOL_BUDGET_CHARS) { symCut = true; return ""; }
    try {
      const st = await fs.stat(abs);
      if (st.size > SYMBOL_MAX_BYTES) return "";
      symFiles++;
      const o = outlineOf(await fs.readFile(abs, "utf8"), ext);
      symChars += o.length;
      return o ? `  — ${o}` : "";
    } catch { return ""; }
  }

  async function walk(dir: string, d: number, prefix = "") {
    if (d < 0 || truncated) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e: any) {
      parts.push(`${prefix}(无法读取：${e.code ?? e.message})`);
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (IGNORE.has(e.name)) continue;
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      if (isSensitivePath(path.relative(ctx.root, path.join(dir, e.name)))) continue;
      if (parts.length >= LIMIT) { truncated = true; return; }
      const sym = symbols && !e.isDirectory() ? await symbolsOf(path.join(dir, e.name), e.name) : "";
      parts.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}${sym}`);
      if (e.isDirectory()) await walk(path.join(dir, e.name), d - 1, `${prefix}  `);
    }
  }
  await walk(r.abs, depth);
  if (truncated) parts.push(`…（超过 ${LIMIT} 项已截断，请指定子目录或减小 depth）`);
  if (symCut) parts.push("…（符号概览已达上限，后面的文件只列了名字；指定子目录再用 symbols=true 看其余）");
  return parts.join("\n") || `(空目录：${r.status === "external" ? r.abs : path.relative(ctx.root, r.abs) || "."})`;
}
