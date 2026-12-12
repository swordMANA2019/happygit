import type { Msg } from "./util.js";
import type { AgentMode } from "./llm.js";
import type { Workspace } from "./workspace.js";
import type { ApproveFn } from "./tools/context.js";
import type { FileOp } from "./policy.js";
import type { TaskState } from "./taskstate.js";
import type { PptBridge } from "@mini-agent/ppt-sdk";
import type { McpManager } from "./mcp.js";
import { JobManager } from "./tools/jobs.js";

/**
 * 多引擎架构的公共契约。
 *
 *   src/type.ts        ← 这里：所有引擎共用的"一次任务怎么描述、结果长什么样"（只有类型，没有运行时代码）
 *   src/engine.ts      验证闭环（原 fix.ts）：基线 → 调用引擎 → 验证 → 评审 → 重试/回滚；顶层编排之一
 *   src/native/        自研 ReAct 循环（agent.ts 的 runAgent）及只有它用的历史折叠 / 会话记忆（context_manager / foldlog / memory）
 *   src/workflow/      LangGraph 工作流引擎
 *   src/backend/       外部 Agent 后端（目前是 Cursor）
 *   src/*.ts           各引擎共用的基础设施（config / util / trace / guard / workspace / llm / tools/ …）
 *                      和顶层编排（session / engine / server / commands …）
 *
 * 依赖方向：引擎 → 基础设施 → 无；引擎之间互不依赖；只有顶层编排（session / engine）可以选择并调用引擎。
 * 这条规则由 test/architecture.test.ts 守着。
 */

export type AgentStatus =
  | "done"       // 模型给出最终回答
  | "max_steps"  // 步数耗尽
  | "stuck"      // 反复做同一件事，强制终止
  | "llm_error"  // LLM 不可用（鉴权/额度/网络，重试后仍失败）
  | "aborted"    // 用户中断
  | "awaiting_approval"; // 图在审批节点挂起，等调用方用 resumeAgent(threadId, verdict) 恢复

/**
 * 审批挂起时交给调用方的载荷：哪些写操作在等确认。
 * 调用方据此展示审批 UI，拿到决定后调 resumeAgent(threadId, verdict) 让图继续。
 */
export type ApprovalRequest = {
  kind: "approval";
  /** 待确认的工具调用（name + 原始参数） */
  tools: Array<{ name: string; args: unknown }>;
  /**
   * 与 native 完全同源的待审批文件操作（policy.classify 的产物）。
   * 调用方可以直接把它交给 ApproveFn 展示 diff / 风险，无需自己再解析工具参数。
   */
  ops: FileOp[];
  /** 给用户看的一句话说明 */
  message: string;
};

/** 用户对审批的决定（与 native 的 Approval 语义一致） */
export type ApprovalVerdict = "approved" | "rejected" | "always";

/**
 * 最近一次写入之后模型自己运行过的"有意义的命令"（排除 cat/ls 之类）：数量、最后一条是否成功、命令文本。
 * behavioralRuns / behavioralOk 只统计"行为性"命令（运行测试、脚本、程序；tsc / lint / build 这类静态检查不算，见 checks.ts）；
 * 不提供这两个字段的引擎视为"没有行为性证据"。
 */
export type AgentEvidence = { runs: number; lastOk: boolean | null; lastCmd: string; behavioralRuns?: number; behavioralOk?: boolean | null };

export type AgentResult = {
  status: AgentStatus;
  text: string;
  /** 完整对话；可作为下一次 runAgent 的 opts.messages 以保持会话连续 */
  messages: Msg[];
  steps: number;
  toolCalls: number;
  /** 本次真正执行了多少次 run_command（自测验证用它判断"模型是不是真的跑过命令"） */
  commandRuns: number;
  evidence: AgentEvidence;
  workspace: Workspace;
  /** 本次成功改动 PowerPoint 的次数（ppt_edit / ppt_open / ppt_save / ppt_lint fix）；改动在 PowerPoint 里，不在项目文件里 */
  pptEdits?: number;
  /**
   * 本次运行的图线程 id。status === "awaiting_approval" 时用它调 resumeAgent(threadId, verdict) 恢复。
   * 只有支持挂起/恢复的引擎（workflow）会填。
   */
  threadId?: string;
  /** status === "awaiting_approval" 时：等确认的写操作 */
  approval?: ApprovalRequest;
};

/** 引擎无关的运行参数；各引擎在此基础上加自己的（例如 native 的 jobs / mcp / ppt / sub） */
export type AgentOpts = {
  /** 会话的工作目录 —— 不再有全局 ROOT/process.cwd() */
  root: string;
  sessionId: string;
  /** 会话级模型 —— 不再有全局可变的模型配置 */
  model: string;
  mode?: AgentMode;
  maxSteps?: number;
  /** 这一轮属于哪个阶段（如"编码阶段""行为验证阶段"），步数用完时的提示里会写出来 */
  stage?: string;
  signal?: AbortSignal;
  /** 会话历史（会被原地追加）。不传则新开一个会话；system 消息每回合都会按当前 mode 刷新 */
  messages?: Msg[];
  workspace?: Workspace;
  /** 原始任务描述（风险评分用），默认取 userContent */
  task?: string;
  approve?: ApproveFn;
  approved?: Set<string>;
  /** 用户授权过只读访问的项目外目录（Session 持有，跨回合保留） */
  extraRoots?: Set<string>;
  /** 首次读取项目外目录时征求同意 */
  askExternal?: (dir: string) => Promise<boolean>;
  beforeWrite?: () => Promise<string | void>;
  /** 计划与笔记（由 Session 持有，跨回合保留）；不传则只在本次调用内有效 */
  state?: TaskState;
  /** 本次任务用过的技能会被记在这里（fix 用它决定要跑哪些技能声明的验证） */
  usedSkills?: Set<string>;
  /**
   * 思考研究（界面上的“思考研究”按钮）：强制开启模型的深度思考，并让模型按“先查证、再下结论”的研究方式工作。
   * 各引擎各自落实：native 改请求参数 + 系统提示，workflow 用它的 deepThink，cursor 后端只能在提示里要求。
   */
  deepThink?: boolean;
};

export type NativeOpts = AgentOpts & {
  /** 后台任务管理器（Session 持有，跨回合保留）；不传则用进程级的共享实例 */
  jobs?: JobManager;
  /** 外部工具（MCP）；仅 agent 模式生效 */
  mcp?: McpManager;
  /** PowerPoint 桥接（Session 持有）；传了才会给模型 PPT 工具。子 Agent 不用 */
  ppt?: PptBridge;
  /** 子 Agent：只读、不能再 delegate、不向终端打印过程 */
  sub?: boolean;
};