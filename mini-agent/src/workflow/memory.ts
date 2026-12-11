/**
 * workflow 引擎的上下文治理：限流重试、摘要压缩、回合边界切分。
 *
 * 从 graph.ts 抽出来的原因：graph.ts 只该负责"节点怎么连"，而"历史怎么压"是一套
 * 独立的算法（渲染 → 分段 → 并行摘要 → 合并 → 兜底裁剪），混在节点里既难读也难测。
 *
 * 与 native（src/native/memory.ts）的关系：
 * - 算法思路对齐 native 的 compactConversation：按角色差异化截断、分段并行摘要、
 *   摘要失败降级为直接裁剪、摘要作为消息注入而不是拼进 system prompt；
 * - 但**不复用** native 的 BackgroundCompactor 类：它原地 splice messages 并用对象引用
 *   做快照校验，依赖 native 的"回合开始/结束"边界；而 workflow 的节点是纯函数，
 *   返回 Partial<State> 由 reducer 合并，messages 每轮都是新数组，引用校验必然失败。
 *   这里改为纯函数式的 planCompaction + 提前预生成（P2 轻量版）。
 */
import { AIMessage, HumanMessage, type BaseMessage, type ToolCall } from "@langchain/core/messages";
import { summaryModel, SUMMARY_RETRIES, SUMMARY_CHUNK_TARGET, SUMMARY_PARALLEL, SUMMARY_MAX_CHARS } from "./config.js";
import { WRITE_SET } from "../tools/dispatch.js";
import { withHeartbeat } from "../util.js";

/* ================= 自适应节流 ================= */

/**
 * 主动节流：两次模型调用之间留最小间隔，从源头减少 429。
 *
 * 关键设计：节流只在"最近真的撞过限流"时启用（自适应），而不是无条件生效。
 * - 快模型（单次 200~500ms）配额通常充足，无条件节流会让每次调用白等几百毫秒，
 *   10 步任务总耗时可能翻倍，而它本来并不会触发 429；
 * - 慢模型（glm-4.7-flash，单次 5~15s）调用间隔天然大于阈值，节流本就不会生效。
 * 因此：撞过一次 429 后，在 RATE_LIMIT_MEMORY_MS 内启用节流；一直不撞则零开销。
 */
let lastModelCallAt = 0;
/** 最近一次触发限流的时刻，0 表示从未触发 */
let lastRateLimitAt = 0;
const MIN_CALL_INTERVAL_MS = Number(process.env.AGENT_MIN_CALL_INTERVAL_MS ?? 800);
/** 限流记忆窗口：撞过 429 后多久内保持节流，默认 60s */
const RATE_LIMIT_MEMORY_MS = Number(process.env.AGENT_RATE_LIMIT_MEMORY_MS ?? 60_000);

/** 记录一次限流事件，供 throttleModelCall 判断是否需要节流 */
export function noteRateLimit(): void {
  lastRateLimitAt = Date.now();
}

/** 重置节流状态（仅供测试使用） */
export function resetThrottleState(): void {
  lastModelCallAt = 0;
  lastRateLimitAt = 0;
}

/**
 * 调用模型前的自适应节流。
 * 未发生过限流时直接返回，快模型零开销；发生过限流才补足最小间隔。
 */
export async function throttleModelCall(signal?: AbortSignal): Promise<void> {
  if (MIN_CALL_INTERVAL_MS <= 0) return;
  // 自适应开关：近期没撞过限流就不节流
  if (Date.now() - lastRateLimitAt > RATE_LIMIT_MEMORY_MS) return;
  const wait = lastModelCallAt + MIN_CALL_INTERVAL_MS - Date.now();
  if (wait > 0) await abortableSleep(wait, signal);
  lastModelCallAt = Date.now();
}

/* ================= 通用限流重试工具 ================= */
/**
 * 限流重试。节奏与 native 引擎对齐（见 native/agent.ts 的 callLLM）：
 * 1s → 2s → 4s → 8s 指数退避，单次封顶 30s，默认重试 4 次。
 *
 * 为什么不再"给足 8 次、总等待数分钟"：429 往往是账户额度用尽，不是短暂抖动。
 * 让用户干等几分钟最后仍然失败，体验比早点报错更差。现在最多等约 15s 就给出结论。
 *
 * 设计要点：
 * 1. 优先尊重服务端 Retry-After：网关明确告知等待时长时，按它等，比指数退避猜得准。
 * 2. 抖动：防止多个并发请求同步撞在同一时刻。
 * 3. 可中断：等待期间响应 AbortSignal，用户取消能立刻退出，不必等满整个退避。
 * 4. 每次重试都通过 onWait 通知上层，前端能看到"第 N/M 次重试"，而不是一片空白。
 */
export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    initialIntervalMs?: number;
    /** 单次等待上限，默认 30s（与 native 一致） */
    capMs?: number;
    /** 可中断信号：用户取消时立即结束等待 */
    signal?: AbortSignal;
    onWait?: (attempt: number, waitMs: number) => void; // 每次等待前触发
    onFinalFail?: (err: any) => void; // 最终重试耗尽触发
  } = {}
): Promise<T> {
  const {
    maxRetries = 4,
    initialIntervalMs = 1000,
    capMs = 30_000,
    signal,
    onWait,
    onFinalFail,
  } = options;
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      const isRateLimit =
        err?.status === 429 ||
        err?.code === "MODEL_RATE_LIMIT" ||
        err?.name === "RateLimitCapacityError" ||
        typeof err?.message === "string" && (
          err.message.includes("429") ||
          err.message.includes("访问量过大") ||
          err.message.includes("rate limit")
        );

      attempt++;
      if (!isRateLimit || attempt > maxRetries) {
        if (isRateLimit && onFinalFail) onFinalFail(err);
        throw err;
      }

      // 服务端给了 Retry-After 就听它的（秒或毫秒都兼容），否则用指数退避
      const retryAfterMs = parseRetryAfter(err);
      // 与 native 一致：1s → 2s → 4s → 8s，封顶 capMs，加抖动避免并发同步重试
      const backoff = Math.min(capMs, initialIntervalMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 400);
      const waitMs = Math.max(retryAfterMs ?? 0, backoff);

      // 触发等待回调，通知上层
      onWait?.(attempt, waitMs);
      console.log(`⏱️  模型触发限流，第 ${attempt}/${maxRetries} 次等待 ${(waitMs / 1000).toFixed(1)}s 后重试...`);

      await abortableSleep(waitMs, signal);
    }
  }
}

/** 从错误对象里尽力解析 Retry-After（响应头或错误体），拿不到返回 undefined */
export function parseRetryAfter(err: any): number | undefined {
  // OpenAI SDK 的错误对象常把响应头挂在 response.headers 上，且可能是 Headers 实例（只有 get()）
  const fromHeaders = (h: any): string | undefined => {
    if (!h) return undefined;
    if (typeof h.get === "function") return h.get("retry-after") ?? undefined;
    return h["retry-after"] ?? h["Retry-After"];
  };
  const raw =
    fromHeaders(err?.response?.headers) ??
    fromHeaders(err?.headers) ??
    err?.retryAfter;
  if (raw == null) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n)) return n > 1000 ? n : n * 1000; // 纯数字按秒，大数按毫秒
  const at = Date.parse(String(raw)); // HTTP-date 形式
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** 可中断的 sleep：signal 触发时立即返回，避免用户取消后仍要等满退避 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal!.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

/* ================= token 估算 ================= */

/** 粗略估算 token：按字符数 / 4，图片按固定值折算 */
export function estimateTokens(msgs: BaseMessage[]): number {
  let chars = 0;
  for (const m of msgs) {
    const c = m.content as any;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) chars += (p?.text?.length ?? 0) + (p?.image_url ? 1200 : 0);
    }
    chars += 8;
  }
  return Math.ceil(chars / 4);
}

/* ================= 回合边界切分（对齐 native 的 planCompaction） ================= */

/**
 * 判断一条消息是否是"真正的用户输入"，即一个回合的起点。
 *
 * 不能只看 role === "human"：workflow 自己会注入 human 消息（摘要头、审批提示、
 * 系统提醒），把它们当成回合边界会把一个回合从中间劈开，导致 assistant 的
 * tool_calls 和它的 tool 回复被分到两侧——这是真实的正确性风险，不只是效率问题。
 */
function isRealUser(m: BaseMessage): boolean {
  if (m.getType() !== "human") return false;
  const text = typeof m.content === "string" ? m.content : "";
  // 引擎自己注入的合成消息，不是用户真实输入
  if (text.startsWith("[此前对话的摘要")) return false;
  if (text.startsWith("[系统")) return false;
  return true;
}

export type CompactionPlan = {
  /** 需要被压缩的旧消息（切点之前） */
  older: BaseMessage[];
  /** 保留原文的消息（切点之后） */
  kept: BaseMessage[];
  /** 切点在原数组中的下标 */
  cut: number;
};

/**
 * 规划一次压缩：从最新往前找回合边界，保证切点落在某个真实用户消息之前。
 *
 * 与旧实现 findBoundary 的区别：
 * - 旧实现只找"最近的 human 消息"，且不区分真实用户输入与引擎注入的合成消息；
 * - 这里按回合边界切，且保证切点之后至少保留 keep 条消息，避免切得太靠后
 *   导致"刚压缩完又立刻超限"的抖动。
 *
 * 返回 null 表示没有可压缩的部分（例如整段历史只有一个回合）。
 */
export function planCompaction(msgs: BaseMessage[], keep: number): CompactionPlan | null {
  if (msgs.length <= keep) return null;

  // 从"至少保留 keep 条"的位置开始往前找回合边界
  let cut = Math.max(0, msgs.length - keep);
  while (cut > 0 && !isRealUser(msgs[cut])) cut--;

  // 没找到边界（整段历史都在同一个回合里）：退化为按条数切，但至少留 keep 条
  if (cut <= 0) {
    cut = Math.max(0, msgs.length - keep);
    if (cut <= 0) return null;
  }

  return {
    older: msgs.slice(0, cut),
    kept: msgs.slice(cut),
    cut,
  };
}

/* ================= 摘要渲染：按角色差异化截断 ================= */
/** 各角色的单条渲染上限（字符）。工具输出最占地方且信息密度最低，压得最狠 */
const RENDER_LIMIT: Record<string, number> = {
  human: 3000,
  ai: 3000,
  tool: 600,
  system: 1000,
};

/** 写类工具的结果只保留"写了哪个文件、多少行"，正文对摘要没有价值 */
function renderWriteResult(name: string, content: string): string {
  const lines = content.split("\n").length;
  return `[${name}] 已写入 ${lines} 行（正文略）`;
}

/**
 * 把一条消息渲染成摘要输入的一行。
 * 与旧实现"一律 slice(0,400)"的区别：
 * - 用户指令和助手结论保留更多（它们是摘要的主要信息源）；
 * - 工具输出保留头尾各一半，中间省略——头部通常是状态/路径，尾部通常是错误或结果；
 * - 写文件类工具只留统计信息，避免大段源码挤占摘要预算。
 */
export function renderForSummary(m: BaseMessage): string {
  const type = m.getType();
  const raw = typeof m.content === "string" ? m.content : "[多模态]";
  const limit = RENDER_LIMIT[type] ?? 600;

  // 写类工具：只留路径与行数
  const toolName = (m as any).name as string | undefined;
  if (type === "tool" && toolName && WRITE_SET.has(toolName)) {
    return `tool(${toolName}): ${renderWriteResult(toolName, raw)}`;
  }

  // 助手发起的工具调用：把调用名和参数摘要带上，否则摘要里看不出"做了什么"
  const calls = (m as any).tool_calls as ToolCall[] | undefined;
  const callDesc = calls?.length
    ? ` [调用: ${calls.map((c) => `${c.name}(${JSON.stringify(c.args).slice(0, 120)})`).join(", ")}]`
    : "";

  let text: string;
  if (raw.length <= limit) {
    text = raw;
  } else {
    // 头尾各留一半：头部是上下文，尾部往往是结论/报错
    const half = Math.floor(limit / 2);
    text = `${raw.slice(0, half)}\n…[省略 ${raw.length - limit} 字符]…\n${raw.slice(-half)}`;
  }
  return `${type}${callDesc}: ${text}`;
}

/**
 * 把待压缩的消息渲染成摘要输入，并按字符预算从【最新】往前取。
 *
 * 旧实现是 `plain.slice(0, 20000)`——从最旧往前取，old 有 50 条时可能只覆盖前 10 条，
 * 后面 40 条没进摘要就被丢弃，而丢掉的恰恰是离当前最近、最相关的上下文。
 * 这里改为从最新往前累加，超预算就停，保证"最近的历史一定进摘要"。
 */
export function renderOldMessages(old: BaseMessage[], budgetChars: number): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = old.length - 1; i >= 0; i--) {
    const line = renderForSummary(old[i]);
    if (used + line.length > budgetChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.reverse().join("\n");
}

/** 按字符预算把渲染结果切成若干段，供并行摘要 */
export function splitChunks(text: string, target: number): string[] {
  if (text.length <= target) return [text];
  const lines = text.split("\n");
  const chunks: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length > target && cur.length > 0) {
      chunks.push(cur.join("\n"));
      cur = [];
      size = 0;
    }
    cur.push(line);
    size += line.length + 1;
  }
  if (cur.length) chunks.push(cur.join("\n"));
  return chunks;
}

const SUMMARY_SYSTEM_PROMPT =
  "压缩对话历史为要点，保留：事实、修改文件、验证结果、未解决问题。忽略思考过程、重试、临时报错。";

/**
 * 对一段文本做摘要。失败返回 null（由调用方降级），不抛错。
 *
 * 与旧实现的区别：
 * - 传 signal：用户取消时能立刻中断，不必等满退避；
 * - 传 maxRetries：摘要模型配额策略与主模型不同，可单独配置；
 * - 失败不抛错：摘要本质是可降级的优化，失败应退回"直接裁剪"，而不是让整个任务挂掉。
 */
async function summarizeText(
  text: string,
  signal: AbortSignal | undefined,
  label: string
): Promise<string | null> {
  try {
    const res = await withHeartbeat(label, () =>
      withRateLimitRetry(
        () =>
          summaryModel.invoke(
            [
              { role: "system", content: SUMMARY_SYSTEM_PROMPT },
              { role: "user", content: text },
            ],
            { signal }
          ),
        { signal, maxRetries: SUMMARY_RETRIES, onWait: () => noteRateLimit() }
      )
    );
    return String(res.content);
  } catch (err: any) {
    console.warn(`⚠️ 摘要失败，降级为直接裁剪：${err?.message ?? err}`);
    return null;
  }
}

/**
 * 摘要失败记忆：摘要模型不可用（如模型名不被服务端接受）时，短期内不再尝试，
 * 避免每个 contextNode 都发一次注定失败的请求、刷屏 warn。
 */
let summaryDisabledUntil = 0;
const SUMMARY_FAILURE_COOLDOWN_MS = Number(
  process.env.AGENT_SUMMARY_FAILURE_COOLDOWN_MS ?? 300_000
);

/** 重置摘要失败记忆（仅供测试使用） */
export function resetSummaryState(): void {
  summaryDisabledUntil = 0;
}

/**
 * 对旧消息做摘要：分段并行，任一段失败则整体降级（返回 null）。
 * 并行度受 SUMMARY_PARALLEL 限制，避免同时打满配额反而更容易触发 429。
 */
export async function summarizeOldMessages(
  old: BaseMessage[],
  signal: AbortSignal | undefined
): Promise<string | null> {
  if (Date.now() < summaryDisabledUntil) return null;

  const rendered = renderOldMessages(old, SUMMARY_CHUNK_TARGET * SUMMARY_PARALLEL);
  if (!rendered.trim()) return null;

  const chunks = splitChunks(rendered, SUMMARY_CHUNK_TARGET);
  const label = chunks.length > 1 ? `正在压缩对话历史（${chunks.length} 段并行）` : "正在压缩对话历史";

  const results: (string | null)[] = new Array(chunks.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < chunks.length) {
      const idx = cursor++;
      results[idx] = await summarizeText(chunks[idx], signal, label);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SUMMARY_PARALLEL, chunks.length) }, worker)
  );

  // 任一段失败就整体降级：残缺的摘要比没有摘要更危险（会误导模型）
  if (results.some((r) => r === null)) {
    summaryDisabledUntil = Date.now() + SUMMARY_FAILURE_COOLDOWN_MS;
    return null;
  }
  return results.join("\n\n");
}

/** 累积摘要超长时对它再做一次压缩，避免 state.summary 无限增长 */
export async function compactSummary(
  summary: string,
  signal: AbortSignal | undefined
): Promise<string> {
  if (summary.length <= SUMMARY_MAX_CHARS) return summary;
  const res = await summarizeText(
    summary.slice(-SUMMARY_MAX_CHARS * 2),
    signal,
    "正在压缩历史摘要"
  );
  return res ?? summary.slice(-SUMMARY_MAX_CHARS);
}

/**
 * 把摘要渲染成注入 messages 的头部消息。
 *
 * 摘要作为一条 user 消息注入到 kept 之前，而不是拼进 system prompt：
 * system prompt 每轮变化会让前缀缓存全部失效，而摘要恰恰是每轮都在变的。
 */
export function renderSummaryHead(merged: string, olderCount: number): BaseMessage[] {
  if (!merged) return [];
  return [
    new HumanMessage(
      `[此前对话的摘要（较早的 ${olderCount} 条消息已压缩）]\n${merged}`
    ),
    new AIMessage("已了解此前的进展，我会基于这份摘要继续。"),
  ];
}
