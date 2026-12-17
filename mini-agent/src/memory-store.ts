import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { SESSION_DISTILL_MIN_CHARS, SESSION_DISTILL_WINDOW_MS, SUMMARY_MAX_TOKENS, getSummaryModel } from "./config/config.js";

/**
 * 跨会话记忆（cross-session memory）：存在全局目录 ~/.mini-agent/memory/，跨项目共享。
 *
 * 为什么是全局目录：用户偏好（"不要 git commit"、"回答用中文"）跨项目成立，
 * 存在项目内的话换个项目就丢了。但"项目事实"必须按项目隔离，否则无关项目的记忆
 * 会被注入到当前上下文里——那是纯浪费（每步重发 + 破坏前缀缓存）。
 *
 * 三层结构：
 *   signals.jsonl          原始行为证据（只追加，永不注入）
 *   profile.md             提炼后的用户画像（≤500 字符，永远注入）
 *   projects/<key>/facts.md 项目事实（≤2000 字符，仅当前项目注入）
 *   projects/<key>/decisions.md 项目决策（不注入，recall_memory 按需检索）
 *   sessions/<id>.md       单次会话沉淀（不注入，recall_memory 按需检索）
 *
 * 画像不是"一次会话结束就提炼"，而是"证据累积到阈值才提炼"：
 * 单次会话的样本太少，从 15 条消息里归纳"用户长期偏好"必然过度概括。
 */

/** 全局数据目录：AGENT_UI_DATA > ~/.mini-agent（与 logs/、repos.json 同级） */
export function dataDir(): string {
  return process.env.AGENT_UI_DATA || path.join(os.homedir(), ".mini-agent");
}

export function memoryDir(): string {
  return path.join(dataDir(), "memory");
}

export const PROFILE_CAP = 500;
export const FACTS_CAP = 2000;
/** 置信度低于此值的画像条目不注入（衰减后自动淡出） */
export const CONFIDENCE_FLOOR = 0.5;
/** 每天衰减 5%：三个月没被再次验证的偏好会淡出 */
const DECAY_PER_DAY = 0.95;

export type SignalKind = "correction" | "reject" | "preference" | "praise";

export type Signal = {
  ts: number;
  kind: SignalKind;
  /** 证据原文（截断到 200 字符） */
  text: string;
  /** 项目 key，用于"跨项目出现"判定 */
  project: string;
};

export type ProfileItem = {
  text: string;
  /** 支撑这条偏好的证据在 signals.jsonl 里的行号（1-based） */
  evidence: number[];
  confidence: number;
  lastSeen: number;
  /** 用户手动固定：不衰减、不被自动覆盖 */
  pinned?: boolean;
};

export type ProfileMeta = {
  updatedAt: number;
  signalCount: number;
  projects: string[];
  items: ProfileItem[];
};

/* ------------------------------------------------------------------ */
/* 项目 key                                                            */
/* ------------------------------------------------------------------ */

/** 归一化 git remote：去掉协议、认证信息、.git 后缀，让同一仓库在不同机器/不同路径下得到同一个 key */
export function normalizeRemote(remote: string): string {
  return remote
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")          // https:// git:// ssh://
    .replace(/^[^@/]+@/, "")                // git@github.com:
    .replace(/^([^/:]+):(?!\d)/, "$1/")     // git@host:owner/repo → host/owner/repo
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function sha12(s: string): string {
  return crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);
}

function gitRemote(root: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", root, "remote", "get-url", "origin"], { timeout: 3000 }, (err, stdout) => {
      const out = (stdout ?? "").trim();
      resolve(err || !out ? null : out);
    });
  });
}

/**
 * 项目 key：有 git remote 用 remote（跨机器、跨路径稳定），否则退化成绝对路径。
 * 前缀区分两种来源，避免 hash 撞车时语义混淆。
 */
export async function projectKey(root: string): Promise<string> {
  const remote = await gitRemote(root).catch(() => null);
  if (remote) return "git-" + sha12(normalizeRemote(remote));
  return "path-" + sha12(path.resolve(root));
}

/* ------------------------------------------------------------------ */
/* 信号采集                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从用户消息里判断是不是一条行为证据。纯规则、不调模型：
 * 每回合多一次模型请求会破坏前缀缓存（实测缓存命中率 94.8%），而否定词/偏好词都是固定模式。
 *
 * 只做"中等"激进的采集：reject（工具被拒，在工具层单独记）+ correction + preference + praise。
 * 不做 habit 统计——"这次任务恰好都用中文"很容易被误判成"用户偏好中文"。
 */
export function classifySignal(input: string): SignalKind | null {
  const t = input.trim();
  if (!t || t.length > 300) return null;                       // 长消息是任务描述，不是偏好声明
  // 否定词不要求出现在句首：用户常说"这个文件别改""以后不要用 npm"，
  // 旧实现只认句首，导致绝大多数纠正信号被漏采（signals.jsonl 长期为空）。
  if (/(不要|别|不用|禁止|停止|never|don't|do not|stop)\s*(用|写|改|动|执行|加|删|碰|提交|commit)/i.test(t)) return "correction";
  if (/^(不要|别|不用|禁止|停止|never|don't|do not|stop)\b/i.test(t)) return "correction";
  if (/(我喜欢|我要|我习惯|以后都|记住|always|prefer|from now on)/i.test(t)) return "preference";
  if (t.length < 20 && /^(好的|可以|不错|谢谢|对|great|thanks|ok|perfect)/i.test(t)) return "praise";
  return null;
}

async function ensureDir(d: string): Promise<void> {
  await fs.mkdir(d, { recursive: true });
}

/** 追加一条证据。失败不影响主流程（记忆是增强，不是必需） */
export async function appendSignal(sig: Signal): Promise<void> {
  try {
    await ensureDir(memoryDir());
    await fs.appendFile(path.join(memoryDir(), "signals.jsonl"), JSON.stringify(sig) + "\n", "utf-8");
  } catch { /* 存不下不影响使用 */ }
}

/** 读全部证据（带行号，行号用于画像条目追溯来源） */
export async function readSignals(): Promise<Array<Signal & { line: number }>> {
  let raw = "";
  try { raw = await fs.readFile(path.join(memoryDir(), "signals.jsonl"), "utf-8"); } catch { return []; }
  const out: Array<Signal & { line: number }> = [];
  raw.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const s = JSON.parse(line) as Signal;
      if (s && typeof s.ts === "number" && typeof s.text === "string") out.push({ ...s, line: i + 1 });
    } catch { /* 坏行跳过 */ }
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* 画像提炼                                                            */
/* ------------------------------------------------------------------ */

/** 提炼触发条件：四个同时满足。单次会话、单项目短期都不够格 */
export const PROFILE_TRIGGER = {
  minSignals: 20,
  minProjects: 2,
  minDays: 7,
  minNewSignals: 10,
};

export type TriggerCheck = { ready: boolean; reason: string; signals: number; projects: number; days: number; fresh: number };

export async function checkTrigger(now = Date.now()): Promise<TriggerCheck> {
  const all = await readSignals();
  const meta = await readProfileMeta();
  const projects = new Set(all.map((s) => s.project));
  const days = all.length ? (now - Math.min(...all.map((s) => s.ts))) / 86_400_000 : 0;
  const fresh = all.length - (meta?.signalCount ?? 0);
  const base = { signals: all.length, projects: projects.size, days: Math.round(days), fresh };
  if (all.length < PROFILE_TRIGGER.minSignals) return { ready: false, reason: `证据不足（${all.length}/${PROFILE_TRIGGER.minSignals}）`, ...base };
  if (projects.size < PROFILE_TRIGGER.minProjects) return { ready: false, reason: `只跨了 ${projects.size} 个项目（需 ${PROFILE_TRIGGER.minProjects}）`, ...base };
  if (days < PROFILE_TRIGGER.minDays) return { ready: false, reason: `跨度 ${Math.round(days)} 天（需 ${PROFILE_TRIGGER.minDays}）`, ...base };
  if (fresh < PROFILE_TRIGGER.minNewSignals) return { ready: false, reason: `新增证据 ${fresh} 条（需 ${PROFILE_TRIGGER.minNewSignals}）`, ...base };
  return { ready: true, reason: "满足提炼条件", ...base };
}

export async function readProfileMeta(): Promise<ProfileMeta | null> {
  try {
    const raw = await fs.readFile(path.join(memoryDir(), "profile.meta.json"), "utf-8");
    const m = JSON.parse(raw) as ProfileMeta;
    return Array.isArray(m?.items) ? m : null;
  } catch { return null; }
}

/** 置信度衰减：距上次被验证越久越低 */
export function decayed(item: ProfileItem, now = Date.now()): number {
  if (item.pinned) return item.confidence;
  const days = Math.max(0, (now - item.lastSeen) / 86_400_000);
  return item.confidence * Math.pow(DECAY_PER_DAY, days);
}

/** 按置信度裁剪到 cap 字符：超限时砍掉置信度最低的条目 */
export function trimToCap(items: ProfileItem[], cap: number, now = Date.now()): ProfileItem[] {
  const alive = items
    .filter((i) => i.pinned || decayed(i, now) >= CONFIDENCE_FLOOR)
    .sort((a, b) => decayed(b, now) - decayed(a, now));
  const out: ProfileItem[] = [];
  let len = 0;
  for (const it of alive) {
    const cost = it.text.length + 3;   // "- " + "\n"
    if (len + cost > cap) continue;
    out.push(it);
    len += cost;
  }
  return out;
}

/** 渲染注入用的画像文本（不含手动段——手动段由 renderProfileFile 保留在文件里） */
export function renderProfile(items: ProfileItem[], now = Date.now()): string {
  const kept = trimToCap(items, PROFILE_CAP, now);
  if (!kept.length) return "";
  return kept.map((i) => `- ${i.text} [${decayed(i, now).toFixed(2)}]`).join("\n");
}

const MANUAL_MARK = "## 手动添加";

/** 从 profile.md 里取出用户手写的段落（永不自动覆盖） */
export function extractManual(text: string): string {
  const i = text.indexOf(MANUAL_MARK);
  return i < 0 ? "" : text.slice(i + MANUAL_MARK.length).trim();
}

/** 生成 profile.md 全文：自动段 + 保留的手动段 */
export function renderProfileFile(items: ProfileItem[], manual: string, now = Date.now()): string {
  const auto = renderProfile(items, now);
  const head = [
    "<!-- 此文件由系统自动生成。# 用户偏好 段会被重写；## 手动添加 段永不触碰。 -->",
    "",
    "# 用户偏好",
    "",
    auto || "（证据不足，尚未提炼出稳定偏好）",
  ].join("\n");
  return manual ? `${head}\n\n${MANUAL_MARK}\n\n${manual}\n` : `${head}\n`;
}

export async function writeProfile(items: ProfileItem[], signalCount: number, projects: string[], now = Date.now()): Promise<void> {
  await ensureDir(memoryDir());
  const file = path.join(memoryDir(), "profile.md");
  let manual = "";
  try { manual = extractManual(await fs.readFile(file, "utf-8")); } catch { /* 首次写入 */ }
  const meta: ProfileMeta = { updatedAt: now, signalCount, projects, items };
  await fs.writeFile(file, renderProfileFile(items, manual, now), "utf-8");
  await fs.writeFile(path.join(memoryDir(), "profile.meta.json"), JSON.stringify(meta, null, 2), "utf-8");
}

/* ------------------------------------------------------------------ */
/* 项目事实 / 决策                                                     */
/* ------------------------------------------------------------------ */

function projectDir(key: string): string {
  return path.join(memoryDir(), "projects", key);
}

export async function readFacts(key: string): Promise<string> {
  try {
    const t = (await fs.readFile(path.join(projectDir(key), "facts.md"), "utf-8")).trim();
    return t.length > FACTS_CAP ? t.slice(0, FACTS_CAP) + "\n…（已截断）" : t;
  } catch { return ""; }
}

export async function writeFacts(key: string, text: string): Promise<void> {
  await ensureDir(projectDir(key));
  await fs.writeFile(path.join(projectDir(key), "facts.md"), text.trim().slice(0, FACTS_CAP) + "\n", "utf-8");
}

/** 把 facts 文本拆成条目（每行一条，去掉 "- " 前缀与空行） */
function factItems(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()).filter(Boolean);
}

/**
 * 合并写入 facts：旧条目 + 新条目，按内容去重，旧的在前（保持稳定顺序，减少前缀缓存抖动）。
 *
 * 为什么要在代码层合并：refineProject 的 prompt 里虽然要求模型"输出合并后的完整列表"，
 * 但模型经常只输出本次新提炼的几条。旧实现是纯覆盖写入，模型一不遵守历史事实就永久丢失。
 * 这里做兜底：模型漏掉的旧条目由代码补回来。
 *
 * 去重按"去掉标点/空白后的归一化文本"比较，避免模型把同一条事实换个标点就重复堆积。
 */
export async function mergeFacts(key: string, incoming: string): Promise<boolean> {
  const old = await readFacts(key);
  const norm = (s: string) => s.replace(/[\s，。、；：,.;:!?！？"'“”‘’()（）\[\]【】]/g, "").toLowerCase();
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...factItems(old), ...factItems(incoming)]) {
    const k = norm(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    merged.push(item);
  }
  const next = merged.map((i) => `- ${i}`).join("\n");
  if (next.trim() === old.trim()) return false;   // 内容没变就不落盘（避免无谓断前缀缓存）
  await writeFacts(key, next);
  return true;
}

export async function readDecisions(key: string): Promise<string> {
  try { return (await fs.readFile(path.join(projectDir(key), "decisions.md"), "utf-8")).trim(); } catch { return ""; }
}

export async function appendDecision(key: string, text: string): Promise<void> {
  await ensureDir(projectDir(key));
  await fs.appendFile(path.join(projectDir(key), "decisions.md"), `\n- ${text.trim()}\n`, "utf-8");
}

/* ------------------------------------------------------------------ */
/* 会话沉淀 + 检索                                                     */
/* ------------------------------------------------------------------ */

function sessionsDir(): string {
  return path.join(memoryDir(), "sessions");
}

function indexPath(): string {
  return path.join(sessionsDir(), "index.json");
}

/** 一条会话索引：按 projectKey 归属，检索时先查索引再读文件，避免全目录扫描 */
export type SessionEntry = {
  id: string;          // 文件名（不含 .md）
  project: string;     // projectKey
  updated: number;     // 最后写入时间
  title: string;       // 一句话摘要，供检索时快速判断相关性
};

export type SessionIndex = { version: 1; sessions: SessionEntry[] };

export async function readSessionIndex(): Promise<SessionIndex> {
  try {
    const raw = await fs.readFile(indexPath(), "utf-8");
    const parsed = JSON.parse(raw) as SessionIndex;
    if (Array.isArray(parsed?.sessions)) return { version: 1, sessions: parsed.sessions };
  } catch { /* 索引不存在或损坏：当作空索引，下次写入时重建 */ }
  return { version: 1, sessions: [] };
}

async function writeSessionIndex(idx: SessionIndex): Promise<void> {
  await ensureDir(sessionsDir());
  await fs.writeFile(indexPath(), JSON.stringify(idx, null, 2) + "\n", "utf-8");
}

/** 按 projectKey 取会话索引（默认只取本项目） */
export async function sessionsOf(project: string, crossProject = false): Promise<SessionEntry[]> {
  const idx = await readSessionIndex();
  const list = crossProject ? idx.sessions : idx.sessions.filter((s) => s.project === project);
  return list.sort((a, b) => b.updated - a.updated);
}

/** 单个 session 文件的大小上限：超过就只保留最近的部分（sessions 不注入，但检索要读全文） */
export const SESSION_FILE_CAP = 32 * 1024;

/**
 * 从摘要里挑一行当标题：跳过无信息量的分段标记。
 *
 * 分段标记有两种形态，都要跳过：
 *   【第 1/3 段】            —— summarize() 拼接多段摘要时加的
 *   摘要（第 1/3 段）        —— 模型自己写的变体（旧实现只认前者，导致 title 存成垃圾值）
 */
const SEGMENT_MARK = /^(?:【\s*第\s*\d+\s*\/\s*\d+\s*段\s*】|摘要?\s*[（(]\s*第\s*\d+\s*\/\s*\d+\s*段\s*[）)])$/;

function pickTitle(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) => !SEGMENT_MARK.test(l) && !/^#{1,6}\s*$/.test(l));
  return (meaningful ?? lines[0] ?? "").replace(/^#{1,6}\s*/, "").slice(0, 120);
}

export async function appendSessionNote(
  sessionId: string,
  project: string,
  text: string,
  root = "",
): Promise<void> {
  await ensureDir(sessionsDir());
  const file = path.join(sessionsDir(), `${sessionId}.md`);
  const header = `<!-- project: ${project} -->\n`;
  try { await fs.access(file); } catch { await fs.writeFile(file, header, "utf-8"); }

  const body = text.trim();
  let existing = await fs.readFile(file, "utf-8").catch(() => "");
  // 补标题行：append 路径此前不写 "# 标题"（只有 distill 路径有），检索命中的段落缺会话上下文。
  // 旧文件（无标题行）在下一次追加时自愈；title 暂时取不到就先占位。
  if (!existing.startsWith("# ")) {
    const title = await firstUserTitle(sessionId, root);
    const rest = existing.startsWith(header) ? existing.slice(header.length) : existing;
    existing = `${header}# ${title || "（未命名会话）"}\n${rest}`;
    await fs.writeFile(file, existing, "utf-8");
  }
  // 同一份摘要重复追加没有意义（每回合都会调一次，摘要没变时不该再写一遍）。
  // 不能用全文子串匹配：多段摘要的段落顺序/组合会变，旧实现会把变化误判成"新摘要"
  // 反复追加（d6b1/7fac 两条 3 分钟内的重复记录就是这么来的）。按"最新段"比较即可。
  const lastSection = existing.split(/\n(?=## )/).pop() ?? "";
  const already = lastSection.includes(body.slice(0, 200));
  if (!already) {
    await fs.appendFile(file, `\n## ${new Date().toISOString().slice(0, 16).replace("T", " ")}\n${body}\n`, "utf-8");
    // 超过上限就截断到最近的部分（保留文件头），避免单个 session 无限膨胀
    const now = await fs.readFile(file, "utf-8");
    if (now.length > SESSION_FILE_CAP) {
      const keep = now.slice(now.length - SESSION_FILE_CAP);
      // 从下一个段落边界开始，避免把一条记录切成半截
      const cut = keep.indexOf("\n## ");
      await fs.writeFile(file, header + (cut >= 0 ? keep.slice(cut) : keep), "utf-8");
    }
  }

  // 同步更新索引：同一 session 只保留一条（title 取用户第一条真实输入，见 refreshSessionIndex）
  await refreshSessionIndex(sessionId, project, root);
}

/* ------------------------------------------------------------------ */
/* 短会话滚动提炼（无 compactor 摘要时的 sessions 沉淀）                  */
/* ------------------------------------------------------------------ */

/** note 固定段标记：代码维护、不进 LLM（LLM 只产出正文） */
const LEDGER_MARK = "【本会话改动】";
/** 暂存段的时间戳前缀：超窗判断靠它，不靠文件 mtime（mtime 每回合都刷新，永远等不到超窗） */
const CHUNK_TS = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\n?/;
/** 暂存增量的过期时间：废弃会话的残留文件顺手清理 */
const INC_TTL_MS = 7 * 24 * 3600 * 1000;
/** note 正文硬上限：会话再长，单份沉淀也不膨胀（远小于 SESSION_FILE_CAP） */
export const NOTE_BODY_CAP = 1500;

/**
 * 敏感信息脱敏：进 LLM 前的硬保证（prompt 约束是第二道）。
 * 只留"误报率低、后果严重"的 4 类——OpenAI 风格 key、赋值行、Bearer 头、AWS AKID。宁漏勿滥。
 */
const REDACT_RULES: [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{16,}/g, "[已脱敏]"],
  [/\b(api[_-]?key|token|secret|password|passwd|pwd)\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi, "$1=[已脱敏]"],
  [/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer [已脱敏]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[已脱敏]"],
];

export function redact(text: string): string {
  let t = text;
  for (const [re, rep] of REDACT_RULES) t = t.replace(re, rep);
  return t;
}

const incFile = (sessionId: string) => path.join(sessionsDir(), `${sessionId}.inc`);

/**
 * 把本回合增量追加进暂存（纯 IO，不调模型）——「每回合调度」与「每回合调模型」分离：
 * 连续小回合自动合并成一次精炼，成本 = O(信息量) 而不是 O(回合数)。
 */
async function stageIncrement(sessionId: string, incText: string, incFiles: string[]): Promise<void> {
  await ensureDir(sessionsDir());
  const f = incFile(sessionId);
  try {
    if (Date.now() - (await fs.stat(f)).mtimeMs > INC_TTL_MS) await fs.rm(f);   // 废弃会话残留清理
  } catch { /* 不存在，无需清理 */ }
  const text = redact(incText.trim());
  if (!text && !incFiles.length) return;
  let chunk = `[${new Date().toISOString()}]\n${text}`;
  if (incFiles.length) chunk += `\n\n${LEDGER_MARK}\n${incFiles.join("\n")}`;
  await fs.appendFile(f, `\n---\n${chunk}\n`, "utf-8");
}

/** 解析暂存文件：对话片段（进 LLM）、文件清单行（并入固定段）、首段时间戳（超窗判断） */
export function parseStaged(raw: string): { chunks: string[]; ledger: string[]; firstTs: number } {
  const chunks: string[] = [];
  const ledger: string[] = [];
  let firstTs = Number.POSITIVE_INFINITY;
  for (const part of raw.split("\n---\n")) {
    const t = part.trim();
    if (!t) continue;
    let rest = t;
    const m = CHUNK_TS.exec(rest);
    if (m) {
      const ts = Date.parse(m[1]);
      if (!Number.isNaN(ts)) firstTs = Math.min(firstTs, ts);
      rest = rest.slice(m[0].length);
    }
    const at = rest.indexOf(LEDGER_MARK);
    const text = (at >= 0 ? rest.slice(0, at) : rest).trim();
    if (text) chunks.push(text);
    if (at >= 0) {
      ledger.push(...rest.slice(at + LEDGER_MARK.length).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")));
    }
  }
  return { chunks, ledger, firstTs };
}

/** 模式切换收尾：会话首次产出 compactor 摘要时，把暂存增量原文并入追加（老路径不调模型，零成本），并清空暂存 */
async function consumeStagedIncrement(sessionId: string): Promise<string> {
  const raw = await fs.readFile(incFile(sessionId), "utf-8").catch(() => "");
  if (!raw.trim()) return "";
  const { chunks } = parseStaged(raw);
  await fs.rm(incFile(sessionId)).catch(() => { /* 已不存在 */ });
  return chunks.length ? "\n\n" + chunks.join("\n\n") : "";
}

/** 把暂存重写为只剩对话片段（ledger 已并入固定段）：保留首条时间戳，超窗判断不受影响 */
async function rewriteIncWithoutLedger(sessionId: string, staged: { chunks: string[]; firstTs: number }): Promise<void> {
  if (!staged.chunks.length) { await fs.rm(incFile(sessionId)).catch(() => { /* 已不存在 */ }); return; }
  const ts = Number.isFinite(staged.firstTs) ? new Date(staged.firstTs).toISOString() : new Date().toISOString();
  const body = staged.chunks.map((c) => `[${ts}]\n${c}`).join("\n---\n");
  await fs.writeFile(incFile(sessionId), `\n---\n${body}\n`, "utf-8");
}

/** 解析 note 文件（renderNote 的固定结构）：# 标题 / 正文 /【本会话改动】固定段 */
export function parseNote(raw: string): { title: string; body: string; ledger: string[] } {
  const lines = raw.split("\n");
  const title = lines[0]?.startsWith("# ") ? lines[0].slice(2).trim() : "";
  const rest = lines.slice(title ? 1 : 0).join("\n");
  const at = rest.indexOf(`\n${LEDGER_MARK}`);
  let body = (at >= 0 ? rest.slice(0, at) : rest).trim();
  if (body === "（尚未提炼出正文）") body = "";
  const ledger = at >= 0
    ? rest.slice(at).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "))
    : [];
  return { title, body, ledger };
}

function renderNote(title: string, body: string, ledger: string[]): string {
  const parts = [`# ${title || "（未命名会话）"}`, "", body || "（尚未提炼出正文）"];
  if (ledger.length) parts.push("", LEDGER_MARK, ...ledger);
  return parts.join("\n") + "\n";
}

/**
 * 固定段合并：同一路径以新条目为准（每次统计的都是"该路径至今"的事实），其余原样保留；
 * 超过 30 条丢最早的（与 ledger.ts 的 MAX_ENTRIES 同量级）。
 */
export function mergeLedger(oldLines: string[], newLines: string[]): string[] {
  const pathOf = (l: string) => l.replace(/^- /, "").split("：")[0].trim();
  const map = new Map<string, string>();
  for (const l of oldLines) if (l.startsWith("- ") && pathOf(l)) map.set(pathOf(l), l);
  // 新条目 delete+set：同一路径挪到最后（与 ledger.ts 的 touch 一致，顺序 = 最后活动先后）
  for (const l of newLines) if (l.startsWith("- ") && pathOf(l)) { map.delete(pathOf(l)); map.set(pathOf(l), l); }
  const all = [...map.values()];
  return all.length > 30 ? all.slice(all.length - 30) : all;
}

/** 从用户第一条真实输入取会话标题（两条沉淀路径共用，保证 title 口径一致） */
async function firstUserTitle(sessionId: string, root: string): Promise<string> {
  // 优先读本会话的专属历史（native/memory.ts 的 historyFile：.agent/conversations/<清洗后的 id>.json，
  // 清洗规则必须一致）。旧会话退回共享 conversation.json，但必须校验 sessionId 匹配——共享文件是
  // "任一会话最后落盘的内容"，不校验就会把别的会话的提问存成本会话标题（title 一旦写入 index
  // 就不再改写，错位无法自愈）。
  const readConv = async (file: string): Promise<{ sessionId?: string; messages?: Array<{ role: string; content: unknown }> } | null> => {
    try { return JSON.parse(await fs.readFile(file, "utf-8")); } catch { return null; }
  };
  const id = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  let conv = root && id ? await readConv(path.join(root, ".agent", "conversations", `${id}.json`)) : null;
  if (!conv && root) {
    const shared = await readConv(path.join(root, ".agent", "conversation.json"));
    if (shared && (!shared.sessionId || shared.sessionId === sessionId)) conv = shared;
  }
  for (const m of conv?.messages ?? []) {
    if (m.role !== "user" || typeof m.content !== "string") continue;
    if (m.content.startsWith("[此前对话的摘要") || m.content.startsWith("[系统") || m.content.startsWith("【提示】")) continue;
    return m.content.trim().replace(/\s+/g, " ").slice(0, 80);
  }
  return "";
}

/** 索引维护：同一 session 只保留一条（title 一旦取到就不再改写，只刷新 updated/project） */
async function refreshSessionIndex(sessionId: string, project: string, root: string): Promise<void> {
  const idx = await readSessionIndex();
  const hit = idx.sessions.find((s) => s.id === sessionId);
  if (hit && hit.title) {
    hit.updated = Date.now();
    hit.project = project;
  } else {
    const title = await firstUserTitle(sessionId, root);
    if (hit) {
      hit.title = title;
      hit.updated = Date.now();
      hit.project = project;
    } else {
      idx.sessions.push({ id: sessionId, project, updated: Date.now(), title });
    }
  }
  await writeSessionIndex(idx);
}

const DISTILL_PROMPT = `你在维护一份编程会话的滚动记忆笔记。下面是笔记的现有内容，以及其后新增的对话片段。
请输出合并提炼后的完整笔记正文，要求：
1. 保留：用户目标、明确的要求/约束/偏好、已做的决策、结论与发现（含 文件:行号）、未完成事项。
2. 新信息与旧内容冲突时以新信息为准；仍然成立的旧条目不要丢。
3. 密钥/token/密码一律写成 [已脱敏]；不记录工具长输出与实现细节，只留结论。
4. 总长不超过 ${NOTE_BODY_CAP} 字符；只输出正文本身，不要标题、不要解释。`;

/**
 * 短会话滚动提炼：没有 compactor 摘要时的 sessions 沉淀路径。
 *
 * 节流：增量先落暂存（每回合纯 IO），攒够 SESSION_DISTILL_MIN_CHARS 或距首条增量超过
 * SESSION_DISTILL_WINDOW_MS 才调一次模型——成本 = O(信息量)。
 *
 * 结构：note = # 标题 + 精炼正文（≤NOTE_BODY_CAP）+【本会话改动】固定段（代码合并，LLM 不碰）。
 * 失败语义：LLM 失败/空输出 → 暂存保留待重试、固定段照常落盘（检索不断档）；成功才清空暂存。
 */
export async function distillSessionNote(
  sessionId: string,
  project: string,
  model: string,
  incText: string,
  incFiles: string[],
  root = "",
): Promise<void> {
  await stageIncrement(sessionId, incText, incFiles);
  const staged = parseStaged(await fs.readFile(incFile(sessionId), "utf-8").catch(() => ""));
  // 蒸馏预算只看对话增量（chunks）：文件改动清单（ledger）是代码统计的固定段，不该消耗阈值——
  // 否则"只改文件、没说话"的回合攒够 800 字符就白调一次 LLM（此时【新增片段】是空的）。
  const stagedChars = staged.chunks.join("").length;
  const overWindow = staged.chunks.length > 0 && Date.now() - staged.firstTs > SESSION_DISTILL_WINDOW_MS;
  const distill = stagedChars >= SESSION_DISTILL_MIN_CHARS || overWindow;
  if (!distill && !staged.ledger.length) return;   // 只暂存，不调模型、零副作用

  const noteFile = path.join(sessionsDir(), `${sessionId}.md`);
  const noteRaw = await fs.readFile(noteFile, "utf-8").catch(() => "");
  const old = parseNote(noteRaw);
  const mergedLedger = mergeLedger(old.ledger, staged.ledger);
  const title = old.title || (await firstUserTitle(sessionId, root));

  let body = "";
  if (distill) {
    try {
      const { clientFor } = await import("./llm.js");
      const m = getSummaryModel() || model;
      // 必须用 clientFor(m)：client 代理绑定主模型的客户端（baseURL/apiKey），
      // 却发 summary_model 的模型名 → 请求打到主模型厂商端点，报"400 模型不存在"
      const resp = await clientFor(m).chat.completions.create({
        model: m, temperature: 0, max_tokens: SUMMARY_MAX_TOKENS,
        messages: [
          { role: "system", content: DISTILL_PROMPT },
          { role: "user", content: `【现有笔记】\n${old.body || "（空）"}\n\n【新增片段】\n${staged.chunks.join("\n\n")}` },
        ],
      } as any);
      body = String((resp as any).choices?.[0]?.message?.content ?? "").trim();
    } catch (err) {
      console.error("[memory] 会话提炼失败，增量保留待重试:", (err as Error)?.message ?? err);
    }
  }

  if (body) {
    const next = renderNote(title, body.slice(0, NOTE_BODY_CAP), mergedLedger);
    if (next !== noteRaw) await fs.writeFile(noteFile, next, "utf-8");
    await fs.rm(incFile(sessionId)).catch(() => { /* 已不存在 */ });
  } else {
    // 没蒸馏出正文：固定段照常落盘（可检索、不断档）。未达蒸馏阈值时 ledger 已并入固定段，
    // 从暂存清掉（只留对话片段继续攒），避免每次调度都重复并入同一段清单；
    // 到阈值才失败的（distill=true）暂存全保留，下次整体重试。
    const fallback = renderNote(title, old.body, mergedLedger);
    if (fallback !== noteRaw) await fs.writeFile(noteFile, fallback, "utf-8");
    if (!distill) await rewriteIncWithoutLedger(sessionId, staged);
  }
  await refreshSessionIndex(sessionId, project, root);
}

export type RecallScope = "project" | "sessions" | "all";

/**
 * 按关键词检索记忆。先用最笨的办法（段落级子串匹配）：
 * 单项目几十个会话的规模下，关键词足够；向量检索的复杂度不值得。
 */
export async function recallMemory(
  key: string,
  query: string,
  scope: RecallScope = "project",
  crossProject = false,
  limit = 10,
): Promise<string> {
  const q = query.trim().toLowerCase();
  if (!q) return "[参数错误] query 不能为空。";
  const hits: string[] = [];

  const scan = (label: string, text: string) => {
    for (const para of text.split(/\n{2,}/)) {
      const p = para.trim();
      if (p && p.toLowerCase().includes(q)) hits.push(`[${label}] ${p}`);
    }
  };

  if (scope === "project" || scope === "all") {
    scan("项目事实", await readFacts(key));
    scan("项目决策", await readDecisions(key));
  }

  if (scope === "sessions" || scope === "all") {
    // 先查 index.json 按 projectKey 定位，避免扫描整个 sessions 目录
    const entries = await sessionsOf(key, crossProject);
    for (const e of entries) {
      let text = "";
      try { text = await fs.readFile(path.join(sessionsDir(), `${e.id}.md`), "utf-8"); } catch { continue; }
      scan(`会话 ${e.id}`, text);
    }
  }

  if (!hits.length) return `没有找到与「${query}」相关的记忆。`;
  return hits.slice(0, limit).join("\n\n") + (hits.length > limit ? `\n\n…（还有 ${hits.length - limit} 条，请缩小关键词）` : "");
}

/* ------------------------------------------------------------------ */
/* 注入                                                                */
/* ------------------------------------------------------------------ */

/**
 * 拼出注入系统提示的记忆块。只取两份：
 *   profile.md（全局偏好，永远）
 *   projects/<key>/facts.md（仅当前项目）
 * 历史会话永不自动注入——那是"无关 session 全量注入"的浪费来源。
 */
export async function loadMemoryBlock(root: string): Promise<string> {
  const key = await projectKey(root);
  const [profile, facts] = await Promise.all([
    fs.readFile(path.join(memoryDir(), "profile.md"), "utf-8").catch(() => ""),
    readFacts(key),
  ]);
  const auto = extractAuto(profile);
  const parts: string[] = [];
  if (auto) parts.push(`## 用户偏好（跨项目，自动提炼；方括号是置信度）\n${auto}`);
  // 标题里写明优先级：facts 是模型提炼的，可能与上方"本项目验证环境"（客观探测）冲突
  if (facts) parts.push(`## 本项目历史经验（模型提炼，仅供参考；与上方"验证环境"冲突时以上方为准）\n${facts}`);
  return parts.join("\n\n");
}

/** 从 profile.md 取出自动段（# 用户偏好 到 ## 手动添加 之间） */
export function extractAuto(text: string): string {
  const start = text.indexOf("# 用户偏好");
  if (start < 0) return "";
  const body = text.slice(start + "# 用户偏好".length);
  const end = body.indexOf(MANUAL_MARK);
  const seg = (end < 0 ? body : body.slice(0, end)).trim();
  return seg.startsWith("（证据不足") ? "" : seg;
}

/* ------------------------------------------------------------------ */
/* 提炼：调一次模型，把证据归纳成偏好                                   */
/* ------------------------------------------------------------------ */

/**
 * 解析模型输出成画像条目。
 * 关键约束：每条偏好必须能追溯到证据行号——模型编造的条目（行号对不上）直接丢弃。
 */
export function parseProfileItems(
  text: string,
  signals: Array<Signal & { line: number }>,
  prev: ProfileMeta | null,
  now = Date.now(),
): ProfileItem[] {
  const valid = new Set(signals.map((s) => s.line));
  const byLine = new Map(signals.map((s) => [s.line, s]));
  const prevByText = new Map((prev?.items ?? []).map((i) => [i.text, i]));
  const out: ProfileItem[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("- ")) continue;
    const body = line.slice(2).trim();
    if (!body) continue;
    // 抽出（证据：#3,#7）里的行号
    const m = /证据[:：]\s*((?:#\d+[,\s]*)+)/.exec(body);
    const cited = m ? [...m[1].matchAll(/#(\d+)/g)].map((x) => Number(x[1])) : [];
    const evidence = cited.filter((n) => valid.has(n));
    if (!evidence.length) continue;                       // 追溯不到证据 → 丢弃（防编造）
    const clean = body.replace(/（证据[:：][^）]*）|\(证据[:：][^)]*\)/g, "").trim();
    if (!clean) continue;
    // 跨项目约束：证据必须来自 ≥2 个项目
    const projects = new Set(evidence.map((n) => byLine.get(n)!.project));
    if (projects.size < 2) continue;
    const old = prevByText.get(clean);
    out.push({
      text: clean,
      evidence,
      confidence: Math.min(0.95, 0.5 + 0.1 * evidence.length),
      lastSeen: now,
      pinned: old?.pinned,
    });
  }
  return out;
}

/** 调一次模型做归纳（独立请求，不进对话历史） */
export async function refineProfile(model: string): Promise<ProfileItem[] | null> {
  const t = await checkTrigger();
  if (!t.ready) return null;
  const all = await readSignals();
  const cutoff = Date.now() - 90 * 86_400_000;
  const recent = all.filter((s) => s.ts >= cutoff);
  if (!recent.length) return null;
  const list = recent.map((s) => `#${s.line} [${s.kind}] ${s.text}`).join("\n");
  const prompt = [
    "以下是用户在过去一段时间、多个项目中的行为证据（按时间排序，方括号是类型）：",
    "",
    list,
    "",
    "请提炼出【跨项目稳定】的用户偏好。规则：",
    "1. 只提炼在 ≥2 个项目中出现的模式；只在一个项目里出现的，不要写",
    "2. 每条偏好必须能追溯到具体证据，在末尾标注证据行号，如（证据：#3,#7）",
    "3. 不确定的不要写；证据不足以支撑任何偏好就返回空",
    "4. 最多 8 条，每条一行，以 \"- \" 开头，总长不超过 500 字符",
    "5. 只输出偏好列表本身，不要解释、不要标题",
  ].join("\n");
  const { clientFor } = await import("./llm.js");
  // client 代理绑定主模型的客户端，这里发的是调用方传入的模型名（可能 ≠ 主模型），
  // 必须 clientFor(model) 按 model 解析 baseURL/apiKey，否则请求会打到错误端点
  const resp = await clientFor(model).chat.completions.create({
    model, messages: [{ role: "user", content: prompt }], temperature: 0,
  } as any);
  const text = (resp as any).choices?.[0]?.message?.content ?? "";
  const items = parseProfileItems(String(text), recent, await readProfileMeta());
  if (!items.length) return null;
  await writeProfile(items, all.length, [...new Set(all.map((s) => s.project))]);
  return items;
}

/* ------------------------------------------------------------------ */
/* 项目层提炼（facts / decisions，按 projectKey 隔离）                  */
/* ------------------------------------------------------------------ */

/** 项目层提炼的最小证据量：比画像低得多，因为只服务一个项目，不需要跨项目验证 */
export const PROJECT_TRIGGER = { signals: 3 };

/**
 * 项目层提炼的最小间隔（毫秒）。
 * facts.md 会注入系统提示（前缀），每次改写都会让前缀缓存失效一次；
 * 一次会话里反复触发等于反复断缓存，所以按时间节流。
 */
export const PROJECT_MIN_INTERVAL_MS = 30 * 60 * 1000;

/** facts.md 的最后写入时间（不存在返回 0） */
async function factsMtime(key: string): Promise<number> {
  try { return (await fs.stat(path.join(projectDir(key), "facts.md"))).mtimeMs; } catch { return 0; }
}

/**
 * 从本项目的信号里提炼 facts.md 与 decisions.md。
 *
 * 与 refineProfile 的分工：
 *   refineProfile 看【全部项目】的证据，产出跨项目稳定的用户偏好（长期、慢节奏）
 *   refineProject 只看【本项目】的证据，产出本项目的事实与决策（快节奏、项目隔离）
 * 两者互不依赖，各自有各自的触发条件。
 */
export async function refineProject(model: string, root: string): Promise<boolean> {
  const key = await projectKey(root);
  const all = await readSignals();
  const mine = all.filter((s) => s.project === key);
  if (mine.length < PROJECT_TRIGGER.signals) return false;
  // 节流：距上次写 facts.md 不足间隔就跳过（facts 注入系统提示，频繁改写会反复断前缀缓存）
  if (Date.now() - (await factsMtime(key)) < PROJECT_MIN_INTERVAL_MS) return false;

  const list = mine.map((s) => `#${s.line} [${s.kind}] ${s.text}`).join("\n");
  // 旧 facts 一起喂进去：让模型输出"合并后的完整列表"，而不是每次从证据重新提炼。
  // 否则这次没被提到的旧事实会被覆盖式写入直接丢掉。
  const oldFacts = await readFacts(key);
  const prompt = [
    "以下是用户在当前项目中的行为证据（方括号是类型：correction=纠正、reject=拒绝、preference=偏好、praise=认可）：",
    "",
    list,
    "",
    ...(oldFacts ? ["已有的项目事实（请在此基础上增补/修正，不要丢掉仍然成立的条目）：", oldFacts, ""] : []),
    "请提炼出【本项目】的两类信息，严格按下面的格式输出：",
    "",
    "FACTS:",
    "- 关于本项目的经验性事实：业务约定、踩坑记录、架构约束、非显然的操作步骤",
    "- 每条一行，以 \"- \" 开头；没有就留空",
    "",
    "DECISIONS:",
    "- 用户明确做出的技术决策或否决（\"不要用 X\"、\"改用 Y\"、\"这个方案不行\"）",
    "- 每条一行，以 \"- \" 开头；没有就留空",
    "",
    "【不要写】以下内容（系统提示里已有客观来源，重复写会与它冲突）：",
    "- 语言、构建/测试/验证命令（由项目探测自动生成，是权威来源）",
    "- 目录结构、文件清单（list_files 可查）",
    "- 当前代码状态（\"类型检查通过\"、\"有 3 个测试失败\"等，会过期且与基线验证冲突）",
    "",
    "规则：只写证据能支撑的内容，不要推测、不要编造；总长不超过 2000 字符。",
  ].join("\n");

  const { clientFor } = await import("./llm.js");
  // 同 refineProfile：按调用方传入的模型名解析客户端，不能借用主模型的 client 代理
  const resp = await clientFor(model).chat.completions.create({
    model, messages: [{ role: "user", content: prompt }], temperature: 0,
  } as any);
  const text = String((resp as any).choices?.[0]?.message?.content ?? "");
  if (!text.trim()) return false;

  const facts = sectionOf(text, "FACTS");
  const decisions = sectionOf(text, "DECISIONS");
  let wrote = false;
  if (facts) {
    // 代码层合并（旧条目 + 新条目去重）：模型漏掉的旧事实由这里补回来，不依赖它自觉
    if (await mergeFacts(key, facts)) wrote = true;
  }
  if (decisions) {
    // decisions 是追加式的：只写还没记过的条目，避免重复堆积
    const old = await readDecisions(key);
    for (const line of decisions.split("\n")) {
      const item = line.replace(/^-\s*/, "").trim();
      if (item && !old.includes(item)) { await appendDecision(key, item); wrote = true; }
    }
  }
  return wrote;
}

/** 提炼输出里允许出现的段落名（前瞻只认这些，避免正文里的 "API:" 之类误截断） */
const SECTION_NAMES = ["FACTS", "DECISIONS"];

/**
 * 从模型输出里取出 FACTS: / DECISIONS: 段落。
 *
 * 模型不会严格照 prompt 的格式输出，实测常见变体都要容忍：
 *   FACTS:            （标准）
 *   **FACTS:**        （markdown 粗体——最常见，旧实现直接返回空，整次提炼静默丢失）
 *   ### FACTS         （markdown 标题，无冒号）
 *   FACTS：           （全角冒号）
 * 段落结束的判定只认 SECTION_NAMES 里的名字，不再用 [A-Z]+: ——
 * 否则正文里出现 "NOTE:" / "API:" 就会提前截断，后面的条目静默丢失。
 */
function sectionOf(text: string, name: string): string {
  const names = SECTION_NAMES.join("|");
  // 段落头：可选的 markdown 装饰（#、*、_）+ 段落名 + 可选冒号（半角/全角）
  const head = new RegExp(`^[\\s#*_>]*(${names})[\\s*_]*[:：]?[\\s*_]*$`, "i");
  const lines = text.split("\n");
  const start = lines.findIndex((l) => {
    const m = head.exec(l.trim());
    return !!m && m[1].toUpperCase() === name.toUpperCase();
  });
  if (start < 0) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    // 遇到下一个段落头就结束
    const m = head.exec(t);
    if (m && m[1].toUpperCase() !== name.toUpperCase()) break;
    body.push(t);
  }
  return body.filter((l) => l.startsWith("- ")).join("\n").trim();
}

/* ------------------------------------------------------------------ */
/* 后台分层调度                                                        */
/* ------------------------------------------------------------------ */

/**
 * 记忆写入的后台调度器。
 *
 * 为什么需要它：三层记忆的节奏完全不同——
 *   profile  要长期证据累积（四条件，可能几周才触发一次）
 *   facts    本项目攒够几条信号就该更新（快）
 *   sessions 每次会话结束都该沉淀一条（最快）
 * 如果 finally 里只裸调 refineProfile，后两层永远不会被写。
 *
 * 所有任务都在后台跑、失败静默：记忆是增强功能，不能影响主流程。
 */
export const memoryWriter = {
  /** 正在跑的任务，避免同一层重复并发（上一轮还没跑完就不要再起一个） */
  _running: new Set<string>(),
  /**
   * sessions 层任务链：串行排队而不是丢弃。
   * 会话可能在一回合内切换沉淀模式（暂存中 → 首次出现 compactor 摘要），
   * 若上一轮提炼还没跑完就丢掉本次调度，切换收尾（并入暂存增量）会静默丢失。
   */
  _sessionsQ: Promise.resolve() as Promise<unknown>,

  /**
   * 会话结束时调用：把三层写入都排进后台。
   * @param model  当前模型
   * @param root   工作目录（用于算 projectKey）
   * @param sessionId 会话 id（sessions 沉淀用）
   * @param summary   compactor 摘要（有→追加式沉淀；无→短会话滚动提炼）
   * @param incText   本回合对话增量（短会话提炼的语料）
   * @param incFiles  本回合改动文件清单（固定段，代码统计）
   */
  schedule(model: string, root: string, sessionId: string, summary?: string, incText = "", incFiles: string[] = []): void {
    const run = (name: string, fn: () => Promise<unknown>) => {
      if (this._running.has(name)) return;
      this._running.add(name);
      void fn()
        .catch(() => { /* 记忆是增强，失败不影响主流程 */ })
        .finally(() => { this._running.delete(name); });
    };

    // 第一层：会话沉淀（最快，每次都做）。两态单向切换，互不覆盖：
    //   有 compactor 摘要 → appendSessionNote（追加式；切换回合把暂存增量一并收尾）
    //   没有摘要 → 短会话滚动提炼（增量暂存 + 节流精炼）
    // 串行排队（不并发、不丢弃）：保证"暂存中的增量"与"切换收尾"按回合顺序执行
    const sessionsWork = summary && summary.trim()
      ? async () => {
          const key = await projectKey(root);
          await appendSessionNote(sessionId, key, summary + (await consumeStagedIncrement(sessionId)), root);
        }
      : (incText.trim() || incFiles.length)
        ? async () => {
            const key = await projectKey(root);
            await distillSessionNote(sessionId, key, model, incText, incFiles, root);
          }
        : null;
    if (sessionsWork) this._sessionsQ = this._sessionsQ.then(sessionsWork, () => { /* 失败不阻断后续 */ });

    // 第二层：本项目 facts / decisions（攒够几条信号就更新）
    run("project", () => refineProject(model, root));

    // 第三层：跨项目用户画像（四条件同时满足才触发，长期慢节奏）
    run("profile", () => refineProfile(model));
  },
};
