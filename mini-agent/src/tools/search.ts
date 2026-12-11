import fs from "node:fs/promises";
import path from "node:path";
import { IGNORE, TEXT_EXT } from "../config/config.js";
import { isSensitivePath } from "../guard.js";
import { ToolCtx } from "./context.js";
import { SearchHitCollector, recordSearchCollector, searchOptTag } from "./util.js";
import { makeIncludeMatcher, includePatterns } from "./glob.js";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MAX_FILE_BYTES = 1024 * 1024;
/** 一次调用最多合并多少个备选关键字 */
export const MAX_QUERIES = 6;
/** 明细已满之后，为了统计总数/分布还会继续扫描，但最多再扫这么久（毫秒） */
const COUNT_BUDGET_MS = Number(process.env.AGENT_SEARCH_COUNT_MS ?? 1000);
/** 同一目录下最多同时读多少个文件 */
const READ_CONCURRENCY = 32;
/** max_results 的上限：工具自己控制输出规模，不依赖模型自觉 */
export const MAX_RESULTS_CAP = 100;

/**
 * 几乎只会制造噪音的文件：锁文件、压缩产物、生成文件。它们体积大、命中多，却几乎从不是用户要找的东西。
 * 不搜它们的【内容】（文件名仍可被匹配；用户把具体文件作为 sub_path 时照常搜索）。
 */
const NOISE_NAMES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "composer.lock", "bun.lock", "cargo.lock",
]);
export const isNoiseFile = (name: string): boolean =>
  NOISE_NAMES.has(name.toLowerCase()) || /\.min\.(js|css|mjs)$/i.test(name) || /\.bundle\.js$/i.test(name) || /\.generated\.[a-z0-9]+$/i.test(name);

// ---------------------------------------------------------------------------
// 关键字解析：标识符写法差异（userId / user_id / user-id / USER_ID）视为同一个词
// ---------------------------------------------------------------------------

export interface ParsedQuery {
  text: string;
  /** 规整后的键：写法不同但等价的关键字键相同 */
  key: string;
  /** true = 纯字面量子串（没有做标识符展开）：只有这种才能用"包含关系"推导覆盖 */
  plain: boolean;
  re: RegExp;
}

const IDENT = /^[A-Za-z0-9]+(?:[_\-\s][A-Za-z0-9]+)*$/;

export function parseQuery(text: string): ParsedQuery {
  if (IDENT.test(text)) {
    const tokens = text
      .split(/[_\-\s]+/)
      .flatMap((t) => t.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" "))
      .filter(Boolean);
    if (tokens.length >= 2) {
      return {
        text,
        key: tokens.map((t) => t.toLowerCase()).join("_"),
        plain: false,
        re: new RegExp(tokens.map(esc).join("[_\\-\\s]?"), "i"),
      };
    }
  }
  return { text, key: text.toLowerCase(), plain: true, re: new RegExp(esc(text), "i") };
}

/** regex 模式：query 原样当正则（忽略大小写，逐行匹配）。无效的正则抛 SyntaxError，由调用方转成错误信息 */
const MAX_REGEX_LEN = 300;
export function parseRegexQuery(text: string): ParsedQuery {
  if (text.length > MAX_REGEX_LEN) throw new SyntaxError(`正则过长（${text.length} > ${MAX_REGEX_LEN} 字符）`);
  // 带量词的分组再被量词修饰（(a+)+、(.*)*、(\w+\s?)+）是灾难性回溯的典型形态：在一行很长的文本上会卡死整个进程，直接拒绝
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(text)) throw new SyntaxError("含嵌套量词（如 (a+)+），可能导致灾难性回溯，请改写");
  return { text, key: `re:${text}`, plain: false, re: new RegExp(text, "im") };
}

function parseQueries(query: unknown, extra: unknown, regex = false): { list: ParsedQuery[]; dropped: number } {
  const raw = [query, ...(Array.isArray(extra) ? extra : [])].filter((x): x is string => typeof x === "string" && x.trim() !== "");
  const seen = new Set<string>();
  const list: ParsedQuery[] = [];
  let dropped = 0;
  for (const t of raw) {
    const p = regex ? parseRegexQuery(t) : parseQuery(t);
    if (seen.has(p.key)) continue;
    seen.add(p.key);
    if (list.length >= MAX_QUERIES) { dropped++; continue; }
    list.push(p);
  }
  return { list, dropped };
}

// ---------------------------------------------------------------------------
// 本轮搜索账本：识别"已经搜过"的范围/关键字，不再让模型重复扫描、重复读结果
// ---------------------------------------------------------------------------

interface SearchRecord {
  queries: ParsedQuery[];
  label: string;
  /** 相对项目根的目录/文件（"/" 分隔）；"" = 整个项目 */
  scope: string;
  scopeLabel: string;
  /** include 过滤（规整后的模式串）；"" = 不过滤。只有"没过滤"或"过滤条件相同"的旧搜索才能覆盖新搜索 */
  include: string;
  /** 扫描结束且没有被截断：该范围内的匹配全部在 collector 里 */
  complete: boolean;
  collector?: SearchHitCollector;
  /** 扫描进行中时 await 它（同一轮并行发出的多个 search_code 也能互相识别） */
  ready: Promise<void>;
}

const ledgers = new WeakMap<ToolCtx, SearchRecord[]>();
const ledgerOf = (ctx: ToolCtx): SearchRecord[] => {
  let l = ledgers.get(ctx);
  if (!l) { l = []; ledgers.set(ctx, l); }
  return l;
};

/** 文件被改动后（写文件 / 跑命令 等），之前的搜索结果可能已过期：清空账本，之后的搜索都重新扫描 */
export function resetSearchLedger(ctx: ToolCtx): void {
  ledgers.delete(ctx);
}

const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
const scopeContains = (outer: string, inner: string): boolean =>
  outer === "" || norm(inner) === norm(outer) || norm(inner).startsWith(norm(outer) + "/");

/** prior 的匹配集合是否包含 next 的匹配集合：每个新关键字，要么与旧关键字等价，要么是某个旧的纯字面量关键字的超串 */
const covers = (prior: ParsedQuery[], next: ParsedQuery[]): boolean =>
  next.every((n) => prior.some((p) => p.key === n.key || (p.plain && n.plain && n.key.includes(p.key))));

const commonPrefix = (a: string, b: string): number => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

/** 与之前某次搜索是"同一词根的不同词形"（summary / summarize）：提示改搜词根 */
function siblingHint(prior: SearchRecord[], next: ParsedQuery[]): string | undefined {
  for (const n of next) {
    if (!n.plain || !/^[a-z]+$/.test(n.key)) continue;
    for (const r of prior) {
      for (const q of r.queries) {
        if (!q.plain || !/^[a-z]+$/.test(q.key) || q.key === n.key) continue;
        if (n.key.includes(q.key) || q.key.includes(n.key)) continue;
        const lcp = commonPrefix(n.key, q.key);
        if (lcp >= 5 && lcp >= 0.6 * Math.min(n.key.length, q.key.length)) {
          const stem = n.key.slice(0, lcp);
          return `[提示] 「${q.text}」和「${n.text}」是同一词根的不同词形，不必分开搜：直接搜词根「${stem}」（子串匹配，会同时命中 ${q.text}、${n.text} 等），或把它们放进 queries 一次搜完。`;
        }
      }
    }
  }
  return undefined;
}

/** 沿线索追踪一个问题（HTML → JS → CSS → 接口 → 服务端）正常就要搜好几个不同的目标，所以阈值放宽；重复搜同一目标由账本的"已覆盖"逻辑拦截 */
export const BUDGET_SOFT = 8;
export const BUDGET_HARD = 12;
function budgetHint(seq: number): string | undefined {
  if (seq >= BUDGET_HARD) return `[提示] 本轮已是第 ${seq} 次 search_code，信息应当已经足够：下一步用 read_file 读已有命中的文件，或直接向用户说明已找到什么、没找到什么，不要再继续搜。`;
  if (seq >= BUDGET_SOFT) return `[提示] 本轮已调用 search_code ${seq} 次。如果是顺着线索在追踪不同的目标，可以继续；如果是在反复搜同一个目标，请停止：先 read_file 读已有命中处，再决定下一步。`;
  return undefined;
}

// ---------------------------------------------------------------------------

export async function searchCode(
  ctx: ToolCtx,
  query: string,
  maxResults = 40,
  subPath?: string,
  extraQueries?: unknown,
  opts: { include?: unknown; regex?: unknown } = {}
): Promise<string> {
  const regexMode = opts.regex === true;
  let parsed: ReturnType<typeof parseQueries>;
  try {
    parsed = parseQueries(query, extraQueries, regexMode);
  } catch (e: any) {
    return `[参数错误] 正则无效：${e?.message ?? e}。把特殊字符转义（如 \\. \\( \\[），或去掉 regex=true 按字面量搜索。`;
  }
  const { list: queries, dropped } = parsed;
  if (!queries.length) return "query 不能为空";
  const patterns = includePatterns(opts.include);
  const include = patterns.join(",");
  const inc = makeIncludeMatcher(patterns);
  const optTag = searchOptTag(opts.include, opts.regex);
  const label = queries.map((q) => q.text).join(" | ") + (include ? `  （仅 ${include}）` : "");
  const asked = Number(maxResults);
  maxResults = Number.isFinite(asked) && asked >= 1 ? Math.floor(asked) : 40;
  const clampedNote = maxResults > MAX_RESULTS_CAP ? `\n（max_results=${maxResults} 超过上限，已按 ${MAX_RESULTS_CAP} 处理）` : "";
  if (clampedNote) maxResults = MAX_RESULTS_CAP;
  const droppedNote = (dropped > 0 ? `\n（最多合并 ${MAX_QUERIES} 个关键字，多出的 ${dropped} 个被忽略；请缩成更少、更有代表性的词根）` : "") + clampedNote;

  const searchPath = subPath ? path.resolve(ctx.root, subPath) : ctx.root;
  const relCheck = path.relative(ctx.root, searchPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return `非法搜索路径：${subPath} 超出工作区范围`;
  }
  const scope = relCheck.split(path.sep).filter(Boolean).join("/");

  // —— 先在账本登记（此时还没有任何 await：同一轮并行发出的调用能看到它）——
  const ledger = ledgerOf(ctx);
  const prior = ledger.slice();
  let finish!: () => void;
  const rec: SearchRecord = {
    queries, label, scope, scopeLabel: (scope === "" ? "整个项目（含所有子目录）" : `${scope}/（含子目录）`) + (include ? `，仅 ${include} 文件` : ""),
    include,
    complete: false,
    ready: new Promise<void>((r) => { finish = r; }),
  };
  ledger.push(rec);
  const seq = ledger.length;
  const hints = (): string => {
    const hs = [siblingHint(prior, queries), budgetHint(seq)].filter(Boolean);
    return hs.length ? "\n" + hs.join("\n") : "";
  };

  try {
    // —— 已有搜索已经完整覆盖了本次请求：不再扫描，直接给出其中符合条件的子集 ——
    // 点名搜索某个锁文件/压缩文件/生成文件时，之前的整体搜索并没有搜它的内容，不能当作覆盖依据
    const explicitNoise = isNoiseFile(path.basename(searchPath));
    for (const p of prior) {
      if (explicitNoise || !scopeContains(p.scope, scope) || !covers(p.queries, queries)) continue;
      // 旧搜索自己带了 include 过滤：它没看过的文件类型不能当作"已搜过"
      if (p.include !== "" && p.include !== include) continue;
      await p.ready;
      if (!p.complete || !p.collector) continue;
      const derived = p.collector.derive((rel) => {
        const r = rel.split(path.sep).join("/");
        return scopeContains(scope, r) && (!inc || inc(r));
      }, queries.map((q) => q.re), maxResults);
      rec.collector = derived;
      rec.complete = !derived.truncated;
      recordSearchCollector(ctx, query, extraQueries, subPath, derived, optTag);
      const why =
        `♻ 本次请求已被先前的搜索覆盖：search_code("${p.label}")（范围：${p.scopeLabel}）当时已完整搜遍，不存在遗漏；` +
        `这次只是它的子集，所以没有重新扫描，也不会有新命中。下面是其中符合本次条件的 ${derived.total} 处——请直接 read_file，不要再换子目录/子串重复搜索。`;
      if (!derived.hasHits) return `${why}\n（该范围内没有符合本次条件的匹配）${hints()}`;
      return `${why}\n${derived.format(label, 0, { omitHeader: true, labels: queries.map((q) => q.text) })}${hints()}`;
    }

    const collector = new SearchHitCollector(maxResults, queries.map((q) => q.re));
    let skipped = 0;
    let noiseSkipped = 0;
    let deadline = Infinity;
    const markFull = () => { if (deadline === Infinity && collector.isFull) deadline = Date.now() + COUNT_BUDGET_MS; };
    const timedOut = () => {
      if (Date.now() <= deadline) return false;
      collector.countExact = false;
      return true;
    };
    // 多个关键字合成一个正则：每一行只扫一遍，而不是每个关键字扫一遍
    let any: RegExp | null = queries[0].re;
    if (queries.length > 1) {
      try { any = new RegExp(queries.map((q) => `(?:${q.re.source})`).join("|"), regexMode ? "im" : "i"); }
      catch { any = null; }   // 用户写的几个正则合不到一起（如反向引用编号冲突）：退回逐个匹配
    }
    const test = any ? (s: string) => any!.test(s) : (s: string) => queries.some((q) => q.re.test(s));
    // 用户写的正则可能很慢：超长行（压缩代码、数据文件）只看前 LINE_CAP 个字符
    const LINE_CAP = 2000;
    const matches = regexMode ? (s: string) => test(s.length > LINE_CAP ? s.slice(0, LINE_CAP) : s) : test;

    /** 读文件并找出命中的行号（纯计算，没有副作用：可以多个文件并发做，再按目录顺序依次登记结果） */
    interface Loaded { relPath: string; lines: string[]; idxs: number[] }
    async function loadHits(absPath: string, relPath: string): Promise<Loaded | null> {
      if (!TEXT_EXT.has(path.extname(absPath))) return null;
      let text: string;
      try {
        const st = await fs.stat(absPath);
        if (st.size > MAX_FILE_BYTES) {
          skipped++;
          return null;
        }
        text = await fs.readFile(absPath, "utf8");
      } catch {
        skipped++;
        return null;
      }
      // 整个文件先扫一遍：绝大多数文件根本不含关键字，不必切行。
      // （是行匹配的超集——标识符展开里的 \s 可能跨行——所以只会多放行，不会漏掉）
      // 正则模式不做整文件预筛：用户的正则在整个大字符串上回溯代价不可控，逐行（有长度上限）更稳
      if (!regexMode && !matches(text)) return null;
      const lines = text.split(/\r?\n/);
      const idxs: number[] = [];
      for (let i = 0; i < lines.length; i++) if (matches(lines[i])) idxs.push(i);
      return idxs.length ? { relPath, lines, idxs } : null;
    }

    function record(h: Loaded | null) {
      if (!h) return;
      for (const i of h.idxs) {
        collector.addContentHit(h.relPath, i, h.lines);
        markFull();
        if (timedOut()) return;
      }
    }

    async function searchContent(absPath: string, relPath: string) {
      record(await loadHits(absPath, relPath));
    }

    async function walk(dir: string) {
      if (timedOut()) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        skipped++; // 权限不足 / 目录被删：跳过，不要让整个搜索失败
        return;
      }

      // 连续的文件成批并发读取（磁盘/网络盘的延迟是主要耗时），但结果仍按目录顺序登记：
      // 超出上限时"显示哪前 N 条"保持确定，不会因为并发而每次不同
      let batch: Array<{ e: string; rel: string; p: Promise<Loaded | null> }> = [];
      const flush = async () => {
        const cur = batch;
        batch = [];
        for (const f of cur) {
          if (timedOut()) return;
          // 文件名匹配：用户常按文件名（如 mlp.py）定位文件，内容里不一定出现这个字符串
          if (matches(f.e)) {
            collector.addFileMatch(f.rel);
            markFull();
          }
          record(await f.p);
        }
      };

      for (const e of entries) {
        if (timedOut()) return;
        if (IGNORE.has(e.name)) continue;

        const absPath = path.join(dir, e.name);
        if (e.isDirectory()) {
          await flush();
          await walk(absPath);
          continue;
        }

        const relPath = path.relative(ctx.root, absPath);
        if (isSensitivePath(relPath)) continue;
        if (inc && !inc(relPath.split(path.sep).join("/"))) continue;

        const noise = isNoiseFile(e.name) && TEXT_EXT.has(path.extname(e.name));
        if (noise) noiseSkipped++;
        batch.push({ e: e.name, rel: relPath, p: noise ? Promise.resolve(null) : loadHits(absPath, relPath) });
        if (batch.length >= READ_CONCURRENCY) await flush();
      }
      await flush();
    }

    const rootStat = await fs.stat(searchPath).catch(() => null);
    if (!rootStat) return `路径不存在：${subPath}`;
    if (rootStat.isFile()) rec.scopeLabel = scope;
    if (rootStat.isFile()) {
      const relPath = path.relative(ctx.root, searchPath);
      if (!isSensitivePath(relPath)) {
        await searchContent(searchPath, relPath);
      }
    } else {
      await walk(searchPath);
    }

    rec.collector = collector;
    rec.complete = !collector.truncated && collector.countExact;
    recordSearchCollector(ctx, query, extraQueries, subPath, collector, optTag);

    return collector.format(label, skipped, { scopeLabel: rec.scopeLabel, labels: queries.map((q) => q.text), noiseSkipped }) + droppedNote + hints();
  } finally {
    finish();
  }
}
