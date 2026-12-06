import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

/**
 * 聊天框“＋”按钮附带的文件 / 图片。
 *
 * 流程：界面选文件 → POST /api/upload 存进项目的 .agent/attachments/（agent 的读类工具可读、写类工具不可写）→
 *       发送消息时带上这些路径 → 这里把它们写成一段说明接在用户消息后面，agent 用 read_file / read_document / view_image 去读。
 * 不把文件内容直接塞进消息：文档可能很大，该怎么读（分页、分段、delegate）由 agent 自己决定。
 */

export const ATTACH_DIR = ".agent/attachments";
export const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
export const ATTACH_MAX_FILES = 8;

export type AttachKind = "image" | "document" | "text" | "other";
export type Attachment = { name: string; path: string; kind: AttachKind; size: number };

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const DOC_EXT = new Set([".docx", ".pptx", ".xlsx", ".pdf"]);
const TEXT_EXT = new Set([
  ".txt", ".md", ".json", ".csv", ".tsv", ".log", ".yaml", ".yml", ".xml", ".html", ".css", ".js", ".ts", ".tsx", ".jsx",
  ".py", ".java", ".c", ".cpp", ".h", ".hpp", ".go", ".rs", ".sh", ".ps1", ".bat", ".sql", ".ini", ".toml", ".cfg", ".env",
]);

export function kindOf(name: string): AttachKind {
  const ext = path.extname(name).toLowerCase();
  return IMAGE_EXT.has(ext) ? "image" : DOC_EXT.has(ext) ? "document" : TEXT_EXT.has(ext) ? "text" : "other";
}

/** 只留文件名、去掉路径与危险字符（保留中文、字母数字、. - _ 空格和括号），限制长度但保留扩展名 */
export function safeName(name: string): string {
  const base = path.basename(String(name).replace(/\\/g, "/")).replace(/[^\w.\-\u4e00-\u9fa5 ()（）]/g, "_").replace(/^\.+/, "").trim();
  if (!base) return "file";
  if (base.length <= 80) return base;
  const ext = path.extname(base).slice(0, 12);
  return base.slice(0, 80 - ext.length) + ext;
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

/** 把上传的内容存进 <cwd>/.agent/attachments/，返回相对路径等信息。超过大小限制会抛错（调用方负责回 413） */
export async function saveAttachment(cwd: string, name: string, data: Buffer): Promise<Attachment> {
  if (data.length === 0) throw new Error("文件是空的");
  if (data.length > ATTACH_MAX_BYTES) throw new Error(`文件超过 ${ATTACH_MAX_BYTES / 1024 / 1024} MB 的上限`);
  const clean = safeName(name);
  const rel = `${ATTACH_DIR}/${stamp()}-${crypto.randomBytes(2).toString("hex")}-${clean}`;
  await fs.mkdir(path.resolve(cwd, ATTACH_DIR), { recursive: true });
  await fs.writeFile(path.resolve(cwd, rel), data);
  return { name: String(name).slice(0, 120) || clean, path: rel, kind: kindOf(clean), size: data.length };
}

/**
 * 校验界面随消息发来的附件列表：只接受 .agent/attachments/ 下已存在的文件（不能借这个入口让 agent 去读任意路径），
 * 数量有上限。返回整理后的列表；不合法的整体拒绝（抛错），而不是悄悄丢掉一部分。
 */
export async function resolveAttachments(cwd: string, raw: unknown): Promise<Attachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("files 必须是数组");
  if (raw.length > ATTACH_MAX_FILES) throw new Error(`一次最多附带 ${ATTACH_MAX_FILES} 个文件`);
  const out: Attachment[] = [];
  for (const item of raw) {
    const rel = String((item as any)?.path ?? "").replace(/\\/g, "/");
    if (!new RegExp(`^${ATTACH_DIR.replace(".", "\\.")}/[^/]+$`).test(rel) || rel.includes("..")) throw new Error(`不是有效的附件路径：${rel}`);
    let st;
    try { st = await fs.stat(path.resolve(cwd, rel)); } catch { throw new Error(`附件不存在（可能已被删除）：${rel}`); }
    if (!st.isFile()) throw new Error(`不是有效的附件路径：${rel}`);
    const name = String((item as any)?.name ?? "").slice(0, 120) || path.basename(rel);
    out.push({ name, path: rel, kind: kindOf(rel), size: st.size });
  }
  return out;
}

const HOW: Record<AttachKind, string> = {
  image: "图片：用 view_image 查看；没有这个工具说明当前模型不能看图，请如实告诉用户",
  document: "文档：用 read_document 读取（长文档分页/分段读完）",
  text: "文本：用 read_file 读取",
  other: "未知格式：先判断是不是文本，能读就用 read_file，读不了就如实告诉用户",
};

/** 接在用户消息后面的说明：告诉 agent 有哪些附件、怎么读，并要求先读完再回答 */
export function attachmentNote(files: Attachment[]): string {
  if (!files.length) return "";
  const lines = files.map((f) => `- ${f.path}（原文件名：${f.name}；${HOW[f.kind]}）`);
  return `\n\n【用户附带的文件】已保存在项目里，请先读取并分析这些文件，再完成上面的要求；没读过的文件不要凭文件名猜内容：\n${lines.join("\n")}`;
}

/** 用户只上传了文件、没写字时的默认请求 */
export const DEFAULT_ATTACH_TASK = "请分析我附带的文件，告诉我它们的内容、要点和值得注意的问题。";
