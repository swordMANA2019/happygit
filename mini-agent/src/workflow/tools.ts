import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { DynamicStructuredTool } from "@langchain/core/tools";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { ROOT, READONLY_TOOLS } from "./config.js";

/* ---------------- 路径安全 ---------------- */
export const safePath = (p: string): string => {
  const abs = resolve(ROOT, p);
  if (!abs.startsWith(ROOT)) throw new Error(`路径越界：${p}`);
  return abs;
};

/* ---------------- 后台任务管理（run_command 转后台） ---------------- */
type Job = { id: string; cmd: string; child: ChildProcess; out: string[]; done: boolean; code: number | null };

export class JobStore {
  private jobs = new Map<string, Job>();

  start(cmd: string, cwd = ROOT): string {
    const id = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const child = spawn(cmd, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    const job: Job = { id, cmd, child, out: [], done: false, code: null };
    child.stdout?.on("data", (d) => job.out.push(d.toString()));
    child.stderr?.on("data", (d) => job.out.push(d.toString()));
    child.on("close", (code) => { job.done = true; job.code = code; });
    this.jobs.set(id, job);
    return id;
  }

  async output(id: string, waitMs = 30_000): Promise<string> {
    const job = this.jobs.get(id);
    if (!job) return `[错误] 任务不存在：${id}`;
    const deadline = Date.now() + waitMs;
    while (!job.done && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    const tail = job.out.join("").slice(-8000);
    return `[${job.done ? `已结束 code=${job.code}` : "仍在运行"}]\n${tail}`;
  }

  stop(id: string): string {
    const job = this.jobs.get(id);
    if (!job) return `[错误] 任务不存在：${id}`;
    job.child.kill("SIGTERM");
    return `已终止 ${id}`;
  }

  list(): string {
    if (!this.jobs.size) return "无后台任务";
    return [...this.jobs.values()]
      .map((j) => `${j.id} | ${j.done ? `done(${j.code})` : "running"} | ${j.cmd}`)
      .join("\n");
  }
}

/* ---------------- 工具定义 ---------------- */
const readFile = tool(
  async ({ path, start_line, end_line }) => {
    const lines = readFileSync(safePath(path), "utf8").split("\n");
    const s = Math.max(0, (start_line ?? 1) - 1);
    const e = end_line ?? lines.length;
    return lines.slice(s, e).join("\n") || "(空)";
  },
  {
    name: "read_file",
    description: "读取文件内容。start_line/end_line 为 1-based 闭区间，大文件请分段读取",
    schema: z.object({ path: z.string(), start_line: z.number().optional(), end_line: z.number().optional() }),
  }
);

const listFiles = tool(
  async ({ path = ".", depth = 3 }) => {
    const hits: string[] = [];
    const walk = (dir: string, d: number) => {
      if (d > depth || hits.length > 200) return;
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", "dist", "build"].includes(f.name)) continue;
        const abs = join(dir, f.name);
        hits.push(relative(ROOT, abs) + (f.isDirectory() ? "/" : ""));
        if (f.isDirectory()) walk(abs, d + 1);
      }
    };
    walk(safePath(path), 0);
    return hits.join("\n") || "(空目录)";
  },
  { name: "list_files", description: "列出目录树（忽略 node_modules/.git 等）", schema: z.object({ path: z.string().optional(), depth: z.number().optional() }) }
);

const searchFiles = tool(
  async ({ query, sub_path = "." }) => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (hits.length > 60) return;
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", "dist"].includes(f.name)) continue;
        const abs = join(dir, f.name);
        if (f.isDirectory()) walk(abs);
        else if (/\.(ts|tsx|js|jsx|json|md|py|sh|yaml|yml|css|html)$/.test(f.name)) {
          const txt = readFileSync(abs, "utf8");
          const idx = txt.toLowerCase().indexOf(query.toLowerCase());
          if (idx >= 0) hits.push(`${relative(ROOT, abs)}:${txt.slice(0, idx).split("\n").length}: ${txt.split("\n")[idx.split("\n").length - 1]?.trim().slice(0, 120)}`);
        }
      }
    };
    walk(safePath(sub_path));
    return hits.length ? `共 ${hits.length} 处匹配\n${hits.join("\n")}` : "未命中";
  },
  { name: "search_files", description: "按字面量搜索文件名与文件内容（子串、忽略大小写）", schema: z.object({ query: z.string(), sub_path: z.string().optional() }) }
);

const writeFile = tool(
  async ({ path, content }) => { writeFileSync(safePath(path), content, "utf8"); return `已写入 ${path}（${content.length} 字符）`; },
  { name: "write_file", description: "创建或整体覆盖文件", schema: z.object({ path: z.string(), content: z.string() }) }
);

const editFile = tool(
  async ({ path, old_text, new_text }) => {
    const abs = safePath(path);
    const txt = readFileSync(abs, "utf8");
    const count = txt.split(old_text).length - 1;
    if (count === 0) return `[错误] old_text 未找到`;
    if (count > 1) return `[错误] old_text 匹配 ${count} 处，请扩大上下文使其唯一`;
    writeFileSync(abs, txt.replace(old_text, new_text), "utf8");
    return `已编辑 ${path}`;
  },
  { name: "edit_file", description: "精确文本替换（old_text 必须唯一匹配）", schema: z.object({ path: z.string(), old_text: z.string(), new_text: z.string() }) }
);

const deleteFile = tool(
  async ({ path }) => { const abs = safePath(path); if (!existsSync(abs)) return `[错误] 不存在`; rmSync(abs); return `已删除 ${path}`; },
  { name: "delete_file", description: "删除单个文件（不可删目录）", schema: z.object({ path: z.string() }) }
);

const runCommand = tool(
  async ({ command, cwd = ".", background = false }, config) => {
    const store: JobStore = config.configurable.jobs;
    const workdir = safePath(cwd);
    if (background) {
      const id = store.start(command, workdir);
      return `[已在后台] job_id=${id}，用 job_output 查看进度`;
    }
    try {
      const out = execSync(command, { cwd: workdir, timeout: 60_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return out.slice(-8000) || "(无输出)";
    } catch (e: any) {
      return `[命令失败] ${e.message?.slice(0, 2000)}`;
    }
  },
  {
    name: "run_command",
    description: "在项目目录执行 shell 命令；预计很久的命令设 background=true 转后台",
    schema: z.object({ command: z.string(), cwd: z.string().optional(), background: z.boolean().optional() }),
  }
);

const jobOutput = tool(
  async ({ job_id, wait_ms = 30000 }, config) => config.configurable.jobs.output(job_id, wait_ms),
  { name: "job_output", description: "查看后台任务输出与状态", schema: z.object({ job_id: z.string(), wait_ms: z.number().optional() }) }
);

const listJobs = tool(
  async (_args, config) => config.configurable.jobs.list(),
  { name: "list_jobs", description: "列出后台任务", schema: z.object({}) }
);

const stopJob = tool(
  async ({ job_id }, config) => config.configurable.jobs.stop(job_id),
  { name: "stop_job", description: "终止后台任务", schema: z.object({ job_id: z.string() }) }
);

/** 多模态：直接返回带 image_url 的内容数组，无需再走 pendingImages 那套 hack */
const viewImage = tool(
  async ({ path }) => {
    const buf = readFileSync(safePath(path));
    const mime = path.endsWith(".png") ? "image/png" : "image/jpeg";
    return {
      content: [
        { type: "text", text: `已读取图片：${path}` },
        { type: "image_url", image_url: { url: `data:${mime};base64,${buf.toString("base64")}` } },
      ],
    };
  },
  { name: "view_image", description: "查看图片内容（多模态）", schema: z.object({ path: z.string() }) }
);

export const ALL_TOOLS = [
  readFile, listFiles, searchFiles, writeFile, editFile, deleteFile,
  runCommand, jobOutput, listJobs, stopJob, viewImage,
];

export const READONLY_TOOL_ARRAY = ALL_TOOLS.filter((t) => READONLY_TOOLS.has(t.name));


/**
 * OpenAI 格式工具定义 → LangChain 可执行工具（兼容 LangGraph ToolNode）
 * @param openAiTools OpenAI 标准工具定义数组
 * @param implMap 工具名 → 实际执行函数的映射，入参为解析后的参数对象
 */
export function toLangChainTools(
  openAiTools: ChatCompletionTool[],
  implMap: Record<string, (args: Record<string, any>) => Promise<string> | string>
): DynamicStructuredTool[] {
  return openAiTools.map((tool) => {
    const fn = tool.function;
    return new DynamicStructuredTool({
      name: fn.name,
      description: fn.description ?? "",
      // 直接复用现有 JSON Schema，运行时完全兼容
      schema: fn.parameters as any,
      // 执行逻辑：参数已自动解析为对象
      func: async (args: Record<string, any>) => {
        const handler = implMap[fn.name];
        if (!handler) throw new Error(`工具未实现: ${fn.name}`);
        const result = await handler(args);
        // 统一返回字符串，符合 ToolNode 预期
        return typeof result === "string" ? result : JSON.stringify(result);
      },
    });
  });
}
