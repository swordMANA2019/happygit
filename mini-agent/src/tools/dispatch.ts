import { TOOLS, PPT_TOOLS, WRITE_TOOL_NAMES, AGENT_ONLY_NAMES } from "../llm.js";
import { runPptTool } from "./ppt.js";
import { readFile, writeFile, editFile, deleteFile, listFiles } from "./fs.js";
import { searchCode, resetSearchLedger } from "./search.js";
import { runCommandJob, jobOutput, stopJob, listJobs } from "./jobs.js";
import { readDocument, loadImage } from "./docs.js";
import { discoverSkills, loadSkillText } from "../skills.js";
import { isMcpToolName } from "../mcp.js";
import { resolveCwd } from "../guard.js";
import { updatePlan, saveNotes } from "../taskstate.js";
import { projectKey, recallMemory, type RecallScope } from "../memory-store.js";
import { emitTrace } from "../trace.js";
import type { ToolCtx } from "./context.js";

/**
 * 工具分发：把一次工具调用（名字 + 参数）按 ctx 执行并返回"观察"文本。
 * 永不抛异常——任何失败都变成文本回给模型。
 *
 * 这里不依赖 agent.ts：子 Agent（delegate）由调用方通过 ctx.delegate 提供，
 * 所以任何持有 ToolCtx 的组件（主循环、子 Agent、以后的工作流节点等）都可以直接调用 dispatchTool。
 */

export const WRITE_SET = new Set<string>(WRITE_TOOL_NAMES);
export const AGENT_ONLY_SET = new Set<string>(AGENT_ONLY_NAMES);
/** 会改动演示文稿/文件的 PPT 工具：ask 模式拒绝（ppt_lint 的 fix 在处理函数里单独拦） */
export const PPT_WRITE_SET = new Set<string>(["ppt_edit", "ppt_open", "ppt_save"]);

/** 同时运行的子 Agent 数量上限（防止一次 10 个 delegate 把接口限流） */
const MAX_PARALLEL_SUBAGENTS = 3;
let activeSubs = 0;
const subQueue: Array<() => void> = [];
async function withSubSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSubs >= MAX_PARALLEL_SUBAGENTS) await new Promise<void>((r) => subQueue.push(r));
  activeSubs++;
  try { return await fn(); } finally { activeSubs--; subQueue.shift()?.(); }
}

function validateArgs(name: string, args: any): string | null {
  const def = (TOOLS.find((t) => (t as any).function.name === name) ?? PPT_TOOLS.find((t) => (t as any).function.name === name)) as any;
  if (!def) return null;
  const schema = def.function.parameters;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "参数必须是 JSON 对象";
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) return `缺少必填参数 ${key}`;
  }
  for (const [key, spec] of Object.entries<any>(schema.properties ?? {})) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    if (spec.type === "string" && typeof v !== "string") return `参数 ${key} 必须是字符串`;
    if (spec.type === "number" && typeof v !== "number") return `参数 ${key} 必须是数字`;
  }
  return null;
}

function explainFsError(name: string, args: any, e: any): string {
  const p = args?.path ?? "";
  switch (e?.code) {
    case "ENOENT": return `[工具错误] 路径不存在：${p}。请先用 list_files / search_code 确认正确路径。`;
    case "EISDIR": return `[工具错误] ${p} 是目录，不是文件。`;
    case "EACCES":
    case "EPERM":  return `[工具错误] 没有权限访问 ${p}（${e.code}）。这是环境限制，请换其它文件或在总结中说明。`;
    case "ENOSPC": return `[工具错误] 磁盘空间不足，无法写入。这是环境问题，请停止写入并在总结中说明。`;
    default:       return `[工具错误] ${name} 失败：${e?.message ?? e}`;
  }
}

export async function dispatchTool(name: string, args: any, ctx: ToolCtx): Promise<string> {
  if (ctx.mode === "ask" && (WRITE_SET.has(name) || AGENT_ONLY_SET.has(name) || PPT_WRITE_SET.has(name) || isMcpToolName(name))) {
    return "[已拒绝] 当前为只读模式，没有写文件/执行命令/调用外部工具的权限。";
  }
  const bad = validateArgs(name, args);
  if (bad) return `[参数错误] ${name}：${bad}。请按工具 schema 重新调用。`;

  // 可能改动磁盘的工具：之前的搜索结果（本轮搜索账本）从此作废，之后的 search_code 必须重新扫描
  if (WRITE_SET.has(name) || AGENT_ONLY_SET.has(name) || PPT_WRITE_SET.has(name) || isMcpToolName(name)) resetSearchLedger(ctx);

  try {
    // 第一次写入前的钩子（基线验证）；钩子自己保证只执行一次，且失败不能阻止写入
    let note = "";
    if (WRITE_SET.has(name) && ctx.beforeWrite) {
      try { note = (await ctx.beforeWrite()) || ""; } catch { /* 附加信息，失败就没有 */ }
    }
    const withNote = (s: string) => (note ? `${s}\n\n${note}` : s);
    switch (name) {
      case "read_file":   return await readFile(ctx, args.path, args.start_line, args.end_line);
      case "write_file":  return withNote(await writeFile(ctx, args.path, args.content));
      case "edit_file":   return withNote(await editFile(ctx, args.path, args.old_text, args.new_text));
      case "delete_file": return withNote(await deleteFile(ctx, args.path));
      case "update_plan": {
        const out = updatePlan(ctx.state, args);
        if (ctx.depth === 0) emitTrace({ kind: "plan", text: out });
        return out;
      }
      case "save_notes":  return saveNotes(ctx.state, args);
      case "recall_memory": {
        const key = await projectKey(ctx.root);
        const scope = (["project", "sessions", "all"].includes(args.scope) ? args.scope : "project") as RecallScope;
        return await recallMemory(key, String(args.query ?? ""), scope, args.cross_project === true);
      }
      case "list_files":  return await listFiles(ctx, args.path ?? ".", args.depth ?? 3, args.symbols === true);
      case "search_code": return await searchCode(ctx, args.query, args.max_results ?? 40, args.sub_path, args.queries, { include: args.include, regex: args.regex });
      case "read_document": return await readDocument(ctx, args.path, args.start_page, args.end_page);
      case "view_image":  return await loadImage(ctx, args.path);
      case "ppt_read": case "ppt_edit": case "ppt_lint": case "ppt_look":
      case "asset_search": case "ppt_open": case "ppt_save":
        return await runPptTool(ctx, name, args);   // 实现在 @mini-agent/ppt-sdk，见 tools/ppt.ts 的适配
      case "use_skill": {
        const { text, skill } = await loadSkillText(await discoverSkills(ctx.root), args.name);
        if (skill) ctx.usedSkills.add(skill.name);
        return text;
      }
      case "run_command": {
        const cwd = resolveCwd(ctx.root, args.cwd);
        ctx.commandRuns++;
        return await runCommandJob(ctx.jobs, args.command, {
          cwd, timeoutMs: args.timeout_ms, background: args.background === true, signal: ctx.signal,
        });
      }
      case "job_output":  return await jobOutput(ctx.jobs, args.job_id, args.wait_ms, ctx.signal);
      case "stop_job":    return stopJob(ctx.jobs, args.job_id);
      case "list_jobs":   return listJobs(ctx.jobs);
      case "delegate": {
        if (ctx.depth > 0) return "[已拒绝] 子 Agent 不能再创建子 Agent，请自己直接完成。";
        const run = ctx.delegate;
        if (!run) return "[工具错误] 当前环境没有提供子 Agent，delegate 不可用，请自己直接完成。";
        return await withSubSlot(() => run(String(args.task)));
      }
      default:
        if (ctx.mcp && isMcpToolName(name)) {
          if (name === "mcp_search_tools") return ctx.mcp.search(args.query);
          if (name === "mcp_call") return await ctx.mcp.call(String(args.name), args.arguments, ctx.signal);
          return await ctx.mcp.call(name, args, ctx.signal);
        }
        return `[未知工具] ${name}。可用工具：${TOOLS.map((t) => (t as any).function.name).join(", ")}`;
    }
  } catch (e: any) {
    return explainFsError(name, args, e);
  }
}
