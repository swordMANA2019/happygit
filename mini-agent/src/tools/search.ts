import fs from "node:fs/promises";
import path from "node:path";
import { IGNORE, TEXT_EXT } from "../config.js";
import { isSensitivePath } from "../guard.js";
import { ToolCtx } from "./context.js";
import { SearchHitCollector, recordSearchCollector } from "./util.js";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MAX_FILE_BYTES = 1024 * 1024;

export async function searchCode(
  ctx: ToolCtx,
  query: string,
  maxResults = 40,
  subPath?: string
): Promise<string> {
  if (!query) return "query 不能为空";
  const re = new RegExp(esc(query), "i");

  const searchPath = subPath ? path.resolve(ctx.root, subPath) : ctx.root;
  const relCheck = path.relative(ctx.root, searchPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return `非法搜索路径：${subPath} 超出工作区范围`;
  }

  const collector = new SearchHitCollector(maxResults);
  let skipped = 0;

  async function searchContent(absPath: string, relPath: string) {
    if (!TEXT_EXT.has(path.extname(absPath))) return;
    let text: string;
    try {
      const st = await fs.stat(absPath);
      if (st.size > MAX_FILE_BYTES) {
        skipped++;
        return;
      }
      text = await fs.readFile(absPath, "utf8");
    } catch {
      skipped++;
      return;
    }

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        collector.addContentHit(relPath, i, lines);
        if (collector.isFull) break;
      }
    }
  }

  async function walk(dir: string) {
    if (collector.isFull) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      skipped++; // 权限不足 / 目录被删：跳过，不要让整个搜索失败
      return;
    }

    for (const e of entries) {
      if (collector.isFull) return;
      if (IGNORE.has(e.name)) continue;

      const absPath = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(absPath);
        continue;
      }

      const relPath = path.relative(ctx.root, absPath);
      if (isSensitivePath(relPath)) continue;

      // 文件名匹配：用户常按文件名（如 mlp.py）定位文件，内容里不一定出现这个字符串
      if (re.test(e.name)) {
        collector.addFileMatch(relPath);
        if (collector.isFull) return;
      }

      await searchContent(absPath, relPath);
    }
  }

  const rootStat = await fs.stat(searchPath).catch(() => null);
  if (!rootStat) return `路径不存在：${subPath}`;
  if (rootStat.isFile()) {
    const relPath = path.relative(ctx.root, searchPath);
    if (!isSensitivePath(relPath)) {
      await searchContent(searchPath, relPath);
    }
  } else {
    await walk(searchPath);
  }

  recordSearchCollector(ctx, query, subPath, collector);

  return collector.format(query, skipped);
}
