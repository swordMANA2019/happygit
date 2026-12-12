import OpenAI from "openai";
import path from "node:path";
import { runAgentTask } from "./agent-engine.js";
import { buildContext } from "./context.js";
import crypto from "node:crypto";
import { MODEL, MAX_RETRIES, ERROR_DIGEST, VERIFY_TIMEOUT_MS, VERIFY_STEPS } from "./config/config.js";
import type { ApproveFn } from "./tools/context.js";
import { ensureManifest, type Manifest } from "./probe.js";
import { runCritic, shouldSkipCritic } from "./critic.js";
import { classifyCommand, changeRisk } from "./checks.js";
import { execCommand } from "./tools/shell.js";
import { Workspace, gitInfo, untrackedSideEffects } from "./workspace.js";
import { stripAnsi, truncateMiddle, fmtSecs, withHeartbeat } from "./util.js";
import type { FailureKind } from "./errors.js";
import type { TaskState } from "./taskstate.js";
import type { JobManager } from "./tools/jobs.js";
import type { McpManager } from "./mcp.js";
import type { PptBridge } from "@mini-agent/ppt-sdk";
import { snapshotTree, producedFiles } from "./snapshot.js";
import { resetStats, stats } from "./stats.js";
import { discoverSkills, skillVerifiers, type Skill } from "./skills.js";
import {AGENT_KEEP_ON_FAIL} from "./config/env.js";

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/* =========================================================================
 * 验证
 * ========================================================================= */

export type VerifyResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
  cmd: string;
  /** ok=false 时：code=代码有问题；env/timeout=验证器本身没跑起来（结论不可信） */
  kind: "ok" | FailureKind;
  reason: string;
  code: number | null;
};

export async function runVerify(root: string, cmd: string, signal?: AbortSignal): Promise<VerifyResult> {
  // 验证可能跑很久（pytest / 编译 / 导入 torch）：先说明在跑什么，期间周期性提示，结束后给出结论和用时
  // 多个验证器是并发跑的，所以每一行输出都带上命令，避免交错后分不清谁是谁
  const shown = cmd.length > 120 ? `${cmd.slice(0, 120)} …` : cmd;
  const short = cmd.length > 40 ? `${cmd.slice(0, 40)}…` : cmd;
  console.log(`\n🔍 验证：${shown}（超时 ${fmtSecs(VERIFY_TIMEOUT_MS)}）`);
  const t0 = Date.now();
  const r = await withHeartbeat(`验证运行中：${short}`, () => execCommand(cmd, { cwd: root, timeoutMs: VERIFY_TIMEOUT_MS, signal }));
  console.log(`${r.ok ? "✅ 验证通过" : r.kind === "code" ? "❌ 验证失败" : `⚠️  验证无法判定（${r.reason}）`}：${short}（用时 ${fmtSecs(Date.now() - t0)}）`);
  return { ok: r.ok, stdout: r.stdout, stderr: r.stderr, cmd, kind: r.kind, reason: r.reason, code: r.code };
}

/**
 * 行为验证的指令（原来 15 步的"黑盒自测"）。触发条件：改动不是低风险，而且还没有任何"行为性"证据
 * （验证器只有 tsc / lint / build，或没有验证器）。关键约束：检查必须"改动若有错就会失败"、必须真正运行、
 * 结论行格式固定；engine 会核对"这一轮是否真的跑过行为性命令"（tsc / lint 不算）。方法细节在 blackbox-testing 技能里。
 */
const VERIFY_PROMPT = `【行为验证】静态检查（tsc / lint / build）只能证明"能编译、风格对"，证明不了逻辑对。现在请用一个"改动若有错就会失败"的检查，亲眼确认刚才的改动：

1. 先用一句话写下：这次改动让什么【可观察的行为】变了？
2. 选最便宜、且错了就会失败的一种，真正用 run_command 跑：
   · 项目已有测试覆盖这块逻辑 → 只跑相关的那几个，不跑全量；
   · 没有 → 写一个最小的复现/回归脚本（期望值先写下来再运行；项目有测试框架就写成测试文件，否则放 .agent/scratch/）；
   · 必须依赖外部服务（HTTP / LLM 接口 / 数据库）才临时搭几十行的桩服务（见 blackbox-testing 技能）；不要为小改动搭大环境；
   · 界面改动：能用无头浏览器截图/导出 DOM 就用（见 frontend-debug 技能）；做不到就写 SKIPPED 并说明。
   1~2 个能说明问题的场景（含一个失败/边界路径更好），不要走过场地凑 4 个。互相独立的检查在【同一轮】发出多条 run_command（会并发执行）。
3. 发现缺陷：修复项目代码并重跑同一检查；不要为了通过而改测试、阈值、异常处理。
4. 你的最后一条回复就是给用户的【最终报告】，按这个结构（每节简短，要点式）：
   ## 原因   —— 问题/需求的根因，一两句
   ## 改动   —— 改了哪些文件、各做了什么
   ## 验证   —— 静态检查与行为验证分开写：检查 → 命令 → 实际结果 → 结论；哪些没法测以及原因
   ## 注意事项 —— 局限、假设、需要用户决定或手动处理的事、后续建议
5. 报告的最后一行必须是下面三种之一（不要加别的字）：
   SELFTEST: PASS
   SELFTEST: FAIL（一句话原因）
   SELFTEST: SKIPPED（无法测试的原因）
只有"这一轮真的运行了行为性命令且最后一次成功"才允许写 PASS——tsc / lint / build / cat / grep 不算，系统会核对。`;

function digest(text: string, max = ERROR_DIGEST): string {
  return truncateMiddle(stripAnsi(text), max);
}

const outputOf = (v: VerifyResult) => digest(`${v.stderr}\n${v.stdout}`.trim(), ERROR_DIGEST);

/* =========================================================================
 * 主流程
 * ========================================================================= */

/**
 * 任务描述里带“故障信号”（报错 / 失败 / 崩溃 / 贴了异常名……）：值得在模型动手前先跑一遍验证，
 * 把真实报错当作证据交给它（原来的 /fix 干的事，现在由任务描述自动触发，不再需要用户选模式）。
 * 宁可多跑一次验证（“加个错误处理”也会命中），也不要漏掉用户明确描述了故障的情况。
 */
export const FAILURE_HINT = /失败|报错|出错|错误|异常|崩溃|不通过|跑不起来|无法运行|不工作|没反应|bug|traceback|exception|error|crash|fail|broken|not working/i;
export const wantsUpfrontBaseline = (task: string): boolean => FAILURE_HINT.test(task);

export type FixOpts = {
  autoRetry?: boolean;
  signal?: AbortSignal;
  /** 失败时也保留 Agent 的改动（默认回滚）。也可用环境变量 AGENT_KEEP_ON_FAIL=1 */
  keepOnFail?: boolean;
  sessionId?: string;
  model?: string;
  /** 高风险写操作的交互确认；缺省 = 非交互（这类操作会被拒绝并告知模型） */
  approve?: ApproveFn;
  /** 本会话已授权的文件集合（跨多次任务共享） */
  approved?: Set<string>;
  /** 没有自动验证器时是否让模型做黑盒自测（默认开；也可用 AGENT_SELFTEST=0 关闭） */
  selfTest?: boolean;
  /** 项目外只读目录的授权（Session 持有） */
  extraRoots?: Set<string>;
  askExternal?: (dir: string) => Promise<boolean>;
  /**
   * 会话历史（由 Session 持有，会被原地追加）。传入后本次任务就是这段连续对话的一个回合：
   * 模型能看到之前所有回合的提问、工具调用与回答。不传则只在本次任务内保持上下文。
   */
  messages?: Msg[];
  /** 计划与笔记（由 Session 持有，跨回合保留） */
  state?: TaskState;
  /**
   * 基线验证什么时候跑：
   *   默认：延后到模型第一次真正要写文件之前（此时文件仍是原样）——用户的话可能只是提问/分析，不该白跑一遍测试；
   *   upfrontBaseline=true，或不传且任务描述带故障信号（wantsUpfrontBaseline）：模型开始前就跑，真实报错放进第一轮 prompt。
   * 两种情况下流程都一样：没改文件的回合是问答（no_change），不进验证 / 评审。
   */
  upfrontBaseline?: boolean;
  /** 思考研究：见 type.ts 的 AgentOpts.deepThink */
  deepThink?: boolean;
  /** 后台任务管理器 / 外部工具（MCP）/ 技能清单等：由 Session 持有并传入 */
  jobs?: JobManager;
  mcp?: McpManager;
  /** PowerPoint 桥接（传了就给模型 PPT 工具） */
  ppt?: PptBridge;
  /** 拼进系统提示的额外段落（技能清单、MCP 说明） */
  extraContext?: string;
};

/**
 * fixed       验证器全部通过（且评审没有否决），其中至少一个是"行为性"的（跑测试/脚本）；低风险改动（文档/样式/纯注释）通过静态检查也算
 * selftested  没有行为性验证器，但模型自己运行了行为性命令（测试/复现脚本）并成功——证据在回答里，强度低于 fixed
 * unverified  改动已完成，但没有行为性证据（没有验证器 / 只有 tsc、lint 这类静态检查，行为验证没做成/没被采信）——如实标注，不假装通过
 * no_change   模型没有做任何文件改动（无需修改 / 无法修改）
 * failed      多轮后仍未通过；已回滚（除非 keepOnFail）
 * aborted     用户中断；改动保留，可用 /undo 撤销
 */
export type FixStatus = "fixed" | "selftested" | "unverified" | "no_change" | "failed" | "aborted";

export type FixResult = {
  status: FixStatus;
  attempts: number;
  log: string;
  changedFiles: string[];
  /** 由 run_command（脚本）产出或修改的文件：不在检查点里，/undo 还原不了，但值得告诉用户（如生成的 .pptx） */
  produced: string[];
  rolledBack: boolean;
  /** 回滚时被还原的文件（rolledBack 为 false 时为空） */
  revertedFiles?: string[];
  warnings: string[];
  /** Agent 最后一次的文字回答（问答类回合里，这就是给用户的答案） */
  answer: string;
  /** 保留着的检查点；上层可调用 workspace.rollback() 实现 /undo */
  workspace: Workspace;
  /** 耗时统计（多行文本）：总用时、各阶段、模型调用次数/耗时、工具耗时 */
  timing: string;
  elapsedMs: number;
};

export async function runFixTask(task: string, rootDir: string, opts: FixOpts = {}): Promise<FixResult> {
  const root = path.resolve(rootDir);
  const { autoRetry = true, signal } = opts;
  const model = opts.model ?? MODEL;
  const sessionId = opts.sessionId ?? crypto.randomBytes(8).toString("hex");
  const approved = opts.approved ?? new Set<string>();
  const keepOnFail = opts.keepOnFail ?? AGENT_KEEP_ON_FAIL;
  const maxRetriesCfg = autoRetry ? MAX_RETRIES : 1;

  const ws = new Workspace(root);
  const warnings: string[] = [];
  const roundLogs: string[] = [];
  let attempts = 0;
  let lastAnswer = "";
  let produced: string[] = [];
  let hasDynamicVerifier = false;
  const usedSkills = new Set<string>();
  let gitBefore: Awaited<ReturnType<typeof gitInfo>> = { state: "not_repo" };

  resetStats();

  const finish = async (status: FixStatus, extra?: string): Promise<FixResult> => {
    stats().enter("收尾");
    const touched = await ws.changedFiles().catch(() => [] as string[]);
    let rolledBack = false;
    if (status === "failed" && !keepOnFail) {
      await ws.rollback();
      rolledBack = true;
    }
    // run_command 的副作用无法进 journal（也就无法回滚）——有 git 就尽力提醒，没有就算了
    try {
      const after = await gitInfo(root);
      const side = await untrackedSideEffects(gitBefore, after, touched);
      if (side.length) warnings.push(`run_command 可能产生了未纳入检查点、无法自动回滚的改动：${side.slice(0, 8).join(", ")}`);
    } catch { /* 附加提示，失败就不提示 */ }

    const log = [...roundLogs, extra, warnings.length ? `[warnings]\n- ${warnings.join("\n- ")}` : ""].filter(Boolean).join("\n");
    return { status, attempts, log, changedFiles: rolledBack ? [] : touched, revertedFiles: rolledBack ? touched : [], produced, rolledBack, warnings, answer: lastAnswer || extra || "", workspace: ws, timing: stats().render(), elapsedMs: stats().total() };
  };

  try {
    /* ---- 1. 环境探测：任何一步失败都降级，而不是崩溃 ---- */
    let manifest: Manifest;
    try {
      manifest = await ensureManifest(root, model);
    } catch (e: any) {
      warnings.push(`项目探测失败（${e?.message ?? e}），将在没有预置验证器的情况下继续`);
      manifest = { lang: "unknown", verifyCommands: [], probedAt: Date.now(), mtimes: {} };
    }

    gitBefore = await gitInfo(root);
    if (gitBefore.state === "unavailable") {
      warnings.push(`git 不可用（${gitBefore.detail}）：不影响修复与回滚——检查点由内置的文件日志负责，仅缺少 git 辅助信息`);
    }

    const override = process.env.AGENT_VERIFY_CMD;
    let cmds = override ? [override] : [...manifest.verifyCommands];
    for (const r of manifest.rejected ?? []) warnings.push(`验证命令已排除：${r.cmd}（${r.reason}）`);

    /* ---- 2. 基线验证：在模型动手前拿到客观事实 ----
     *   - 验证器本身跑不起来（env/timeout）→ 现在就剔除，别等到烧完重试次数才发现
     *   - 验证器报代码错误 → 原文作为第一轮的证据直接喂给模型
     */
    let baselineDone = false;
    const runBaseline = async (): Promise<string> => {
      if (baselineDone) return "";
      baselineDone = true;
      let evidence = "";
      const usable: string[] = [];
      // 验证器彼此独立（lint / 类型检查 / 测试），并发跑：总用时 = 最慢的那个，而不是全部相加
      const prevPhase = stats().enter("验证");
      const results = signal?.aborted ? [] : await Promise.all(cmds.map((cmd) => runVerify(root, cmd, signal)));
      stats().enter(prevPhase);
      for (const v of results) {
        const cmd = v.cmd;
        if (!v.ok && v.kind !== "code") {
          warnings.push(`验证器不可用：${cmd}（${v.reason}）`);
          continue;
        }
        usable.push(cmd);
        if (!v.ok) evidence += `\n[${cmd}]（退出码 ${v.code}）\n${outputOf(v)}\n`;
      }
      cmds = usable;
      if (cmds.length === 0) {
        warnings.push("没有任何可用的验证器：本次修改将由模型黑盒自测 + 评审把关（自测没做成则标记为“未验证”）");
      }
      console.error(`[fix] lang=${manifest.lang} verifiers=[${cmds.join(", ") || "无"}]`);
      return evidence;
    };
    // 无法验证时重试没有意义（没有新证据可喂）；延后基线时，这个值要等基线跑完才准确，所以每轮重算
    const selfTestEnabled = opts.selfTest !== false && process.env.AGENT_SELFTEST !== "0";
    // 自测发现问题时也要能回头修，所以开启自测时同样给足轮数
    const maxRetries = () => (cmds.length > 0 || hasDynamicVerifier || selfTestEnabled ? maxRetriesCfg : 1);

    /* ---- 3. 主循环（同一会话持续，而不是每轮重建上下文） ---- */
    // 构建上下文 / 目录快照 / 技能清单互不依赖，并发做
    // （快照：任务后对比，找出脚本（run_command）产出的文件；技能清单用于查找技能声明的验证器）
    let ctx = "";
    const [ctxRes, snapBefore, skills] = await Promise.all([
      buildContext(root, model, opts.extraContext).then((c) => ({ ok: true as const, c }), (e: any) => ({ ok: false as const, e })),
      snapshotTree(root),
      discoverSkills(root).catch(() => [] as Skill[]),
    ]);
    if (ctxRes.ok) ctx = ctxRes.c; else warnings.push(`构建上下文失败：${ctxRes.e?.message ?? ctxRes.e}`);

    // 历史由 Session 传入并原地追加；单独调用时用一个本地数组，同样能跨重试保持上下文
    const convo: Msg[] = opts.messages ?? [];

    let prompt = task;
    if (opts.upfrontBaseline ?? wantsUpfrontBaseline(task)) {
      const evidence = await runBaseline();
      if (signal?.aborted) return finish("aborted");
      prompt += evidence
        ? `\n\n【修改前的真实验证输出（客观证据，请据此定位）】${evidence}`
        : cmds.length > 0 ? "\n\n（修改前验证命令全部通过。）" : "";
    }

    // 基线已经在开始前跑过就什么都不做；否则在第一次写文件前补跑
    const beforeWrite = async () => {
      if (baselineDone) return;
      const evidence = await runBaseline();
      if (evidence) return `[修改前基线验证——以下失败在你动手之前就存在，请据此判断是否与本任务有关]${evidence}`;
      if (cmds.length > 0) return "[修改前基线验证：全部通过]";
    };

    let lastFp = "";
    let lastSig = "";
    let lastFailure = "";

    for (let attempt = 1; attempt <= maxRetries(); attempt++) {
      attempts = attempt;
      if (signal?.aborted) return finish("aborted");

      stats().enter("主循环");
      const r = await runAgentTask(prompt, ctx, {
        root, sessionId, model, mode: "agent", stage: "编码阶段", workspace: ws, signal, messages: convo,
        task, approve: opts.approve, approved, beforeWrite, state: opts.state,
        jobs: opts.jobs, mcp: opts.mcp, ppt: opts.ppt, usedSkills,
        extraRoots: opts.extraRoots, askExternal: opts.askExternal, deepThink: opts.deepThink,
      });
      if (r.text) lastAnswer = r.text;
      const roundLog: string[] = [`--- attempt ${attempt} ---`, `agent: [${r.status}] steps=${r.steps} tools=${r.toolCalls} | ${r.text.slice(0, 200).replace(/\s+/g, " ")}`];
      roundLogs.push(roundLog.join("\n"));

      if (r.status === "aborted") return finish("aborted", "用户中断，已保留当前改动（可 /undo 撤销）");
      if (r.status === "llm_error") {
        // 模型都不可用了，不要在半成品上继续验证；让 finish 回滚
        return finish("failed", `LLM 不可用，已停止：${r.text}`);
      }

      /* -- 本回合到底产出了什么：检查点里的改动 + 脚本生成的文件 -- */
      const changedNow = await ws.changedFiles();
      produced = producedFiles(snapBefore, await snapshotTree(root), changedNow);

      /* -- 统一入口下的纯问答/分析回合：没改/没产出任何文件就不需要验证，答案本身就是结果 -- */
      if (changedNow.length === 0 && produced.length === 0) {
        return finish("no_change");
      }
      /* -- 本回合只是在 PowerPoint 里操作（改动是实时的，不在项目文件里；ppt_save 另存的 .pptx 也只是交付物）：
       *    没有代码可验证，也不需要黑盒自测——质量由 ppt_lint / ppt_look 把关。项目文件真的被改了才走下面的验证 -- */
      if ((r.pptEdits ?? 0) > 0 && changedNow.length === 0) {
        return finish("no_change");
      }

      /* -- 验证：项目自带的验证器 + 本任务用过的技能声明的验证器（针对产出的文件）。
       *    只产出了文件（如脚本生成的 pptx）而没改代码时，跑项目测试没有意义，只跑技能验证器。 -- */
      const dyn = await skillVerifiers(skills, usedSkills, [...changedNow, ...produced]);
      if (dyn.length) hasDynamicVerifier = true;

      /* -- 统一入口下没改任何文件、也没有技能验证器要跑：这是一次问答/查看回合，不进验证/评审/"未验证"流程。
       *    （snapshot 里的"产出文件"可能只是上一回合起的后台训练还在写日志/checkpoint、或 __pycache__，
       *      不能因此把一句提问当成"已完成修改但未能验证"）。产出文件仍会随结果展示。 -- */
      if (changedNow.length === 0 && dyn.length === 0) {
        return finish("no_change");
      }
      const toRun = changedNow.length > 0 ? [...cmds, ...dyn] : dyn;

      /* -- 改动风险 + 评审：评审只依赖 diff，不依赖验证结果，所以和验证器【并行】跑（验证失败就丢弃它的结论）。
       *    预计会进入行为验证（没有行为性验证器、改动又不是低风险）时不开评审——那一轮有真实运行的证据，评审只是多等一次模型调用 -- */
      const diff = await ws.diff();
      const risk = changeRisk(changedNow, diff);
      const hasBehavioralVerifier = toRun.some((c) => classifyCommand(c) === "behavioral");
      const criticEligible = !shouldSkipCritic(diff) && (hasBehavioralVerifier || risk === "low" || !selfTestEnabled);
      const tCritic = Date.now();
      const criticP = criticEligible ? runCritic({ task, rubric: manifest.rubric ?? "", diff, lastShellOutput: "" }, model) : null;

      /* -- 验证：只有 kind=code 的失败才算"代码没改对" -- */
      let failed: VerifyResult | null = null;
      let passedCount = 0;
      let behavioralPassed = 0;
      let lastOutput = "";
      stats().enter("验证");   // 评审与验证并行，用时一并记在"验证"里
      const vResults = await Promise.all(toRun.map((cmd) => runVerify(root, cmd, signal)));   // 并发：总用时 = 最慢的一个
      for (const v of vResults) {
        const cmd = v.cmd;
        const line = `[${v.ok ? "PASS" : v.kind === "code" ? "FAIL" : "INCONCLUSIVE"}] ${v.cmd}${v.ok ? "" : `（${v.reason}）`}`;
        roundLogs.push(`${line}\n${v.ok ? "" : digest(`${v.stderr}\n${v.stdout}`.trim(), 2000)}`.trimEnd());
        lastOutput = `${v.stderr}\n${v.stdout}`;
        if (v.ok) { passedCount++; if (classifyCommand(cmd) === "behavioral") behavioralPassed++; continue; }
        if (v.kind === "code") { failed = v; break; }
        // 验证器在本轮突然跑不起来了（超时 / 被删 / 环境变化）：既不能算过也不能算错
        warnings.push(`验证器本轮不可用：${v.cmd}（${v.reason}）`);
        cmds = cmds.filter((c) => c !== cmd);
      }

      if (failed) {
        lastFailure = `[${failed.cmd}]\n${outputOf(failed)}`;
        // 进展检测：改动指纹和报错都和上一轮一样 = 模型在原地打转，继续烧钱没有意义
        const fp = await ws.fingerprint();
        const sig = digest(`${failed.stderr}${failed.stdout}`, 400);
        if (attempt > 1 && fp === lastFp && sig === lastSig) {
          roundLogs.push("连续两轮改动与报错完全相同，判定无进展，提前终止");
          break;
        }
        lastFp = fp; lastSig = sig;
        prompt =
          `上一轮修改未通过验证，请根据以下错误原文重新修复（只改相关行，不要注释或删除测试、不要吞错误）：\n${lastFailure}\n\n` +
          `如果你判断这是环境问题而不是代码问题，请直接说明原因并停止修改。`;
        continue;
      }

      /* -- 到这里：没有"代码层失败" -- */
      const changed = changedNow;
      if (changed.length === 0 && produced.length === 0) {
        return finish("no_change", `模型未修改任何文件：${r.text.slice(0, 300)}`);
      }

      /* -- LLM 评审：只有否决权，不能单方面放行 -- */
      // 还没有任何"行为性"证据（验证器只有 tsc / lint / build，或没有验证器）、改动又不是低风险：要追加行为验证
      const selfTestWillRun = behavioralPassed === 0 && selfTestEnabled && changedNow.length > 0 && risk === "normal";
      if (criticP && !selfTestWillRun) {
        stats().enter("评审");
        const c = await withHeartbeat("评审改动", () => criticP);
        console.log(`${c.pass ? "✅ 评审通过" : c.fatal ? "❌ 评审否决" : "⚠️  评审有保留意见"}（与验证并行，共用时 ${fmtSecs(Date.now() - tCritic)}）`);
        roundLogs.push(`[critic] ${c.pass ? "PASS" : "FAIL"} score=${c.score} fatal=${c.fatal}\n${c.detail.slice(0, 600)}`);
        if (!c.pass && c.fatal) {
          lastFailure = `评审否决：${c.detail}`;
          prompt = `评审发现严重问题，必须修复：${c.detail}\n请不要绕过检查，重新修改。`;
          continue;
        }
      }

      /* -- 没有行为性证据：不能就此宣布"完成"。让模型亲自做一个"错了就会失败"的检查，并用硬证据约束它 -- */
      if (selfTestWillRun) {
        // 快速通道：模型在最后一次改动【之后】自己已经真正运行过行为性命令（测试 / 脚本 / 程序；tsc、lint、cat、grep 不算），
        // 且最后一条成功——并且它的最终回复里已有"验证"一节（规则 17）。再开一整轮只是把同样的事重做一遍。
        const ev = r.evidence;
        if (r.status === "done" && (ev.behavioralRuns ?? 0) > 0 && ev.behavioralOk === true && /验证/.test(r.text)) {
          const cmdShown = ev.lastCmd.length > 100 ? `${ev.lastCmd.slice(0, 100)} …` : ev.lastCmd;
          console.log(`\n✅ 模型在改完之后已自行运行行为验证（${ev.behavioralRuns} 条，最后一条成功），跳过单独的验证轮`);
          roundLogs.push(`[selftest] 快速通道：改动后模型自己运行了 ${ev.behavioralRuns} 条行为性命令，最后一条成功：${ev.lastCmd.slice(0, 200)}`);
          warnings.push(`验证依据：改完文件后模型自己运行了行为性命令（最后一条 \`${cmdShown}\`）并成功（没有单独的验证轮；证据强度取决于该命令是否真的覆盖了改动，请看回复里的“验证”一节）`);
          return finish("selftested");
        }
        stats().enter("自测");
        console.log(`\n🧪 ${passedCount > 0 ? "验证器只有静态检查" : "没有可用的自动验证器"}，进入行为验证（模型自己设计检查并真正运行，最多 ${VERIFY_STEPS} 步）…`);
        const st = await runAgentTask(VERIFY_PROMPT, ctx, {
          root, sessionId, model, mode: "agent", stage: "行为验证阶段", workspace: ws, signal, messages: convo, maxSteps: VERIFY_STEPS,
          task, approve: opts.approve, approved, state: opts.state,
          jobs: opts.jobs, mcp: opts.mcp, ppt: opts.ppt, usedSkills,
          extraRoots: opts.extraRoots, askExternal: opts.askExternal,
        });
        // 自测这一轮的最后回复就是最终报告（含"验证"一节）；结论行是给程序看的，展示时去掉
        if (st.text) lastAnswer = st.text.replace(/\n*SELFTEST:[^\n]*\s*$/i, "").trim();
        const verdictMatches = [...st.text.matchAll(/SELFTEST:\s*(PASS|FAIL|SKIPPED)\b([^\n]*)/gi)];
        const last = verdictMatches[verdictMatches.length - 1];
        const verdict = last?.[1].toUpperCase() ?? "NONE";
        const why = (last?.[2] ?? "").replace(/^[\s:：（(-]+|[)）\s]+$/g, "");
        const stBehavioral = st.evidence.behavioralRuns ?? 0;
        roundLogs.push(`[selftest] ${verdict} behavioral=${stBehavioral} commands=${st.commandRuns} status=${st.status}${why ? ` | ${why}` : ""}`);

        if (st.status === "aborted") return finish("aborted", "用户中断，已保留当前改动（可 /undo 撤销）");
        if (st.status === "llm_error") { warnings.push(`行为验证没有完成：${st.text}`); return finish("unverified"); }

        if (verdict === "PASS") {
          // 防止"没跑就说通过"：必须在最后一次改动之后真的运行过行为性命令且最后一条成功（tsc / lint / build 不算）
          if (stBehavioral === 0 || st.evidence.behavioralOk !== true) {
            warnings.push(`模型声称行为验证通过，但最后一次改动之后没有成功运行过行为性命令（只有静态检查或没有命令，共执行 ${st.commandRuns} 条），不予采信（结果标记为未验证）`);
            console.log("⚠️  验证结论不予采信：没有成功运行过行为性命令");
            return finish("unverified");
          }
          console.log(`✅ 行为验证通过（实际运行了 ${stBehavioral} 条行为性命令）`);
          return finish("selftested");
        }
        if (verdict === "FAIL") {
          console.log(`❌ 行为验证发现问题${why ? `：${why}` : ""}`);
          lastFailure = `行为验证发现问题：${why || st.text.slice(-600)}`;
          if (attempt < maxRetries()) {
            prompt = `行为验证发现了问题（见上文的测试输出）。请修复项目代码——不要改测试去迁就它——然后重新运行同一个检查确认，最后再按格式给出 SELFTEST 结论。`;
            continue;
          }
          break;
        }
        const noVerdict = st.status === "max_steps"
          ? `${VERIFY_STEPS} 步用完时检查还没做完，不代表改动有错；可设 AGENT_VERIFY_STEPS 调大`
          : verdict === "SKIPPED" ? "模型选择跳过" : "没有给出 SELFTEST 结论行";
        warnings.push(`行为验证没有得出结论（${noVerdict}）${why ? `：${why}` : ""}${passedCount > 0 ? "；验证器只通过了静态检查，逻辑正确性未经验证" : ""}`);
        return finish("unverified");
      }

      /* -- 不需要（或不能）追加行为验证：行为性验证器通过、或低风险改动（文档/样式/纯注释）通过了静态检查 → fixed；
       *    其余（静态检查通过但逻辑没验证，且自测被关掉）如实标为 unverified -- */
      if (behavioralPassed === 0 && passedCount > 0 && risk === "normal") {
        warnings.push("验证器只通过了静态检查（tsc / lint / build 一类），逻辑正确性未经验证");
      }
      return finish(behavioralPassed > 0 || (passedCount > 0 && risk === "low") ? "fixed" : "unverified");
    }

    return finish("failed", lastFailure ? `最后一次失败：\n${lastFailure}` : undefined);
  } catch (e: any) {
    // 兜底：未预料的异常也要回滚，并且作为结果返回而不是抛给 REPL
    roundLogs.push(`[内部错误] ${e?.stack ?? e}`);
    return finish("failed", `内部错误：${e?.message ?? e}`);
  }
}
