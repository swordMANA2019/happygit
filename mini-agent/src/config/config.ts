import "dotenv/config";
import { configuredModelNamesWithKey, ensureInitConfig, getInitConfig, loadInitConfig, watchInitConfig } from "./init.js";

// 首次启动生成 init.json，并加载到内存；之后监听文件变更自动重载。
// 必须在 MODEL 等常量求值之前完成，否则这些常量会读到空配置。
ensureInitConfig();
loadInitConfig();
watchInitConfig();

/**
 * 初始模型：取 init.json 里第一个已填 API Key 的模型（首次启动必须填 key，所以一定有）。
 * 注意：这是"新建会话时的初始模型"，运行中可用 /model 切换。
 */
export const MODEL = configuredModelNamesWithKey()[0] ?? "";
export const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 40);
/** 改完代码后"行为验证"那一轮最多几步（最后一步固定用来写报告） */
export const VERIFY_STEPS = Math.max(2, Number(process.env.AGENT_VERIFY_STEPS ?? 15));

/**
 * 后端：native = mini-agent 自己的 ReAct 循环 + OpenAI 兼容模型（默认）；
 * cursor = 把任务交给 Cursor Agent（@cursor/sdk，本地运行时，模型如 composer-2.5），mini-agent 只做壳：
 * 终端交互、/undo /diff（改动追踪）、PowerPoint 工具（以自定义工具形式提供给它）。
 * Cursor 后端不使用 OPENAI_BASE_URL / OPENAI_API_KEY，认证用 CURSOR_API_KEY。
 */
export const BACKEND: "native" | "cursor" = (process.env.AGENT_BACKEND ?? "native").trim().toLowerCase() === "cursor" ? "cursor" : "native";
/** "Composer 2.5" → "composer-2.5"：模型 ID 是小写连字符形式 */
export const normalizeCursorModel = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, "-");
export const CURSOR_MODEL = normalizeCursorModel(process.env.AGENT_CURSOR_MODEL ?? "composer-2.5");
/** 新建 Session 时的初始模型（随后端而定；运行中用 /model 修改） */
export const INITIAL_MODEL = BACKEND === "cursor" ? CURSOR_MODEL : MODEL;

/**
 * 每个对话自己选模型，而模型属于哪个后端是固定的：glm-4-flash 这类走 OpenAI 兼容接口（native），
 * composer-2.5 这类走 Cursor Agent（cursor）。所以"选模型"同时决定了这个对话用哪个后端。
 *
 * 可选模型 = init.json 里配置的所有模型 + cursor 后端模型（能不能连上，等用到时再报错）：
 *   init.json models[].name → native（baseURL/apiKey 挂在厂商级，模型级可选覆盖）
 *   AGENT_CURSOR_MODEL     → cursor
 *   启动时的默认模型（INITIAL_MODEL）总是在列
 */
export type Backend = "native" | "cursor";
export type ModelOption = { id: string; backend: Backend };

const modelId = (id: string, backend: Backend) => (backend === "cursor" ? normalizeCursorModel(id) : id.trim());

export function modelCatalog(env: NodeJS.ProcessEnv = process.env): ModelOption[] {
  const out: ModelOption[] = [];
  const add = (id: string | undefined, backend: Backend) => {
    if (!id || !id.trim()) return;
    const o = { id: modelId(id, backend), backend };
    if (!out.some((x) => x.id === o.id && x.backend === o.backend)) out.push(o);
  };
  add(INITIAL_MODEL, BACKEND);
  // init.json 里已填 API Key 的模型（native 后端）——前端只显示已配置的模型
  for (const name of configuredModelNamesWithKey(env)) add(name, "native");
  add(env.AGENT_CURSOR_MODEL, "cursor");
  return out;
}

/** 把用户给的模型名（可带 cursor: / native: 前缀）解析成 {id, backend}：优先按已配置的模型确定后端，没有就沿用当前后端 */
export function resolveModel(input: string, current: Backend, env: NodeJS.ProcessEnv = process.env): ModelOption {
  const m = /^\s*(cursor|native)\s*:\s*(.+)$/i.exec(input);
  if (m) { const backend = m[1].toLowerCase() as Backend; return { id: modelId(m[2], backend), backend }; }
  const text = input.trim();
  if (!text) {
    // 空模型名（未配置任何 key 时 MODEL/INITIAL_MODEL 为空串）：不给它造一个空 id 的选项，回退目录首项
    const cat = modelCatalog(env).filter((o) => o.id);
    return cat[0] ?? { id: "", backend: current };
  }
  const hits = modelCatalog(env).filter((o) => o.id === text || o.id === normalizeCursorModel(text));
  return hits.find((o) => o.backend === current) ?? hits[0] ?? { id: modelId(text, current), backend: current };
}

/**
 * 这里没有工作目录：目录属于 Session（起点是启动时的 process.cwd()，运行中用 /cd 切换），
 * 各模块都通过参数接收 root，不存在"全局根目录"。
 * MODEL 只是新建 Session 时的初始模型；运行期以 Session.model 为准（/model 修改的就是它）。
 */

export const IGNORE = new Set([
  "node_modules", ".git", "dist", "build", ".next", "out",
  "coverage", ".venv", "__pycache__", ".cache", ".agent",
]);

export const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".py", ".go", ".rs",
  ".java", ".c", ".h", ".cpp", ".sh", ".yml", ".yaml", ".toml",
  ".css", ".html", ".sql",
]);

/** 单个工具结果进入历史的字符上限：它会在之后每一步被重新发送，越大越费 token */
export const TOOL_OUTPUT_CAP = Number(process.env.AGENT_TOOL_OUTPUT_CAP ?? 10000);
export const ERROR_DIGEST = 6000;
export const MANIFEST_TTL_MS = 24 * 3600000;
export const MAX_RETRIES = 3;

/* ---- 稳健性相关 ---- */
/** 单次 LLM 请求失败（429/5xx/网络）时的最大重试次数 */
export const LLM_MAX_RETRIES = Number(process.env.AGENT_LLM_RETRIES ?? 4);
/** 单次 LLM 请求超时 */
export const LLM_TIMEOUT_MS = Number(process.env.AGENT_LLM_TIMEOUT_MS ?? 120_000);
/**
 * 主循环的 LLM 调用默认用流式响应，所以"超时"不再是整个响应的总时长（写一个几百行的训练脚本本来就要几分钟），
 * 而是三道独立的看门狗：
 */
/** 首个数据块之前最多等多久（推理模型 / 长上下文首包可能很慢） */
export const LLM_FIRST_TOKEN_MS = Number(process.env.AGENT_LLM_FIRST_TOKEN_MS ?? 180_000);
/** 已经开始输出后，两个数据块之间最长静默；超过 = 连接卡死 */
export const LLM_IDLE_MS = Number(process.env.AGENT_LLM_IDLE_MS ?? 60_000);
/** 单次响应的总时长硬上限 */
export const LLM_TOTAL_MS = Number(process.env.AGENT_LLM_TOTAL_MS ?? 900_000);
/** AGENT_LLM_STREAM=0 关闭流式（网关不支持 stream 时用；也会在探测到不支持时自动降级） */
export const LLM_STREAM = process.env.AGENT_LLM_STREAM !== "0";
/** 慢操作（等模型、跑验证、评审）的进度提示间隔：长时间没有输出时每隔这么久打印一行 */
export const HEARTBEAT_MS = Number(process.env.AGENT_HEARTBEAT_MS ?? 10_000);
/**
 * 附加到每个聊天请求体的额外字段（JSON）。典型用途：关闭推理模型的"思考"以大幅降低每步延迟，
 * 例如智谱 GLM：AGENT_EXTRA_BODY='{"thinking":{"type":"disabled"}}'
 */
export const EXTRA_BODY: Record<string, unknown> = (() => {
  const raw = process.env.AGENT_EXTRA_BODY;
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      console.error(`[config] AGENT_EXTRA_BODY 已生效，每个模型请求都会附加：${JSON.stringify(v)}`);
      return v;
    }
    console.error("[config] AGENT_EXTRA_BODY 必须是 JSON 对象（例如 {\"thinking\":{\"type\":\"disabled\"}}），已忽略");
    return {};
  } catch {
    console.error("[config] AGENT_EXTRA_BODY 不是合法 JSON，已忽略");
    return {};
  }
})();

/**
 * 推理模型的"思考"开关。AGENT_THINKING：
 *   auto（默认）：GLM 系列模型自动关闭思考（thinking.type=disabled）——agent 每一步都要调一次模型，
 *                 每步先思考几十秒是"简单任务 1 分钟、小型训练任务 6 分钟"的主要原因；
 *   on：不干预，由模型默认行为决定（需要深度推理时用）；
 *   off：同 auto 的 GLM 写法，对任何模型都附加（兼容 GLM 接口的网关用）。
 * AGENT_EXTRA_BODY 里显式写了 thinking 字段时，以它为准。
 */
export const THINKING_MODE = (process.env.AGENT_THINKING ?? "auto").toLowerCase();
const thinkingFlag = { broken: false, noticed: false };
const hasUserThinking = "thinking" in EXTRA_BODY;
/** 是否正在由我们自动附加 thinking=disabled（接口拒绝时会被 disableAutoThinking 关掉） */
export function autoThinkingOff(model: string): boolean {
  if (thinkingFlag.broken || hasUserThinking || THINKING_MODE === "on") return false;
  return THINKING_MODE === "off" || /glm/i.test(model);
}
/** 接口不认 thinking 字段（400/422）时调用：之后不再附加，返回是否真的改变了状态（可以重试） */
export function disableAutoThinking(): boolean {
  if (thinkingFlag.broken) return false;
  thinkingFlag.broken = true;
  return true;
}
/** 每个聊天请求要附加的额外字段（用户的 AGENT_EXTRA_BODY + 自动的思考开关） */
export function extraBodyFor(model: string, forceDeepThink: boolean = false): Record<string, unknown> {
  // 强制开启：直接返回不带 disabled 的基础参数
  if (forceDeepThink) {
    if (!thinkingFlag.noticed) {
      thinkingFlag.noticed = true;
      console.log(`[config] 深度思考已强制开启（${model}）`);
    }
    // 不同模型的思考字段在这里适配，上层无需关心
    if (/glm/i.test(model)) {
      // 智谱 GLM：移除 disabled，启用思考
      return { thinking: { type: "deep_thinking" }, ...EXTRA_BODY };
    }
    if (/qwen/i.test(model)) {
      return { reasoning_effort: "medium", ...EXTRA_BODY };
    }
    if (/deepseek/i.test(model)) {
      return { reasoning: true, ...EXTRA_BODY };
    }
    // 其他模型默认透传，后续新增模型在这里加分支
    return EXTRA_BODY;
  }

  if (!autoThinkingOff(model)) return EXTRA_BODY;
  if (!thinkingFlag.noticed) {
    thinkingFlag.noticed = true;
    console.error(`[config] 已自动关闭模型思考（${model}）以降低每步延迟；需要深度推理可设 AGENT_THINKING=on`);
  }
  return { thinking: { type: "disabled" }, ...EXTRA_BODY };
}

/**
 * 思考上限（字符）：模型在还没输出任何答案/工具调用之前，思考内容超过这个值就中止这次生成并重试一次
 * （重试时附带"别长时间思考"的临时提示，且不再设上限）。用来兜底"thinking 参数被网关/模型忽略"的情况。0 = 不限制。
 */
export const THINK_MAX_CHARS = Number(process.env.AGENT_THINK_MAX_CHARS ?? 6000);

/* ---- PowerPoint 原生控制 / 视觉 / 本地素材 ---- */
/** AGENT_PPT：0 = 关闭；1 = 强制开启；不设 = 自动检测（Windows + 桌面版 PowerPoint） */
export const PPT_ENABLED = process.env.AGENT_PPT ?? "";
/** 视觉模型（可选）：ppt_look 把幻灯片截图发给它，拿回文字评价；主模型不支持图片时用它 */
export const VISION_MODEL = process.env.AGENT_VISION_MODEL || "";
/** 本地素材库目录（可多个，用 ; 分隔）；默认 <项目>/assets 与 <项目>/.agent/assets */
export const ASSETS_DIRS = process.env.AGENT_ASSETS_DIR ?? "";

/** 历史摘要：单次摘要最多生成多少 token（限制输出长度 = 限制耗时） */
export const SUMMARY_MAX_TOKENS = Number(process.env.AGENT_SUMMARY_MAX_TOKENS ?? 1200);
/** 摘要专用模型（可选）：用更快/更便宜的模型做压缩，默认沿用会话模型 */
export const SUMMARY_MODEL = process.env.AGENT_SUMMARY_MODEL || "";
/* 短会话滚动提炼（sessions 沉淀，无 compactor 摘要时的路径） */
/** 增量暂存达到该字符数才触发一次 LLM 精炼（连续小回合合并成一次调用） */
export const SESSION_DISTILL_MIN_CHARS = Number(process.env.AGENT_SESSION_DISTILL_MIN_CHARS) || 800;
/** 距上次沉淀超过该毫秒数也触发精炼（慢节奏对话的兜底，否则增量永远攒不够阈值） */
export const SESSION_DISTILL_WINDOW_MS = Number(process.env.AGENT_SESSION_DISTILL_WINDOW_MS) || 600_000;
/**
 * 摘要模型（运行时求值）：init.json 的 summary_model > AGENT_SUMMARY_MODEL > ""（用会话模型）。
 * init.json 热重载后下一次摘要调用即生效（watchInitConfig 原地替换内存配置），
 * 所以消费方必须每次经过本函数取值，不能缓存到 const。
 */
export function getSummaryModel(): string {
  return getInitConfig().summary_model || SUMMARY_MODEL;
}
/** 历史摘要的并行度：较早的对话切成最多这么多段，同时发出请求 */
export const SUMMARY_PARALLEL = Math.max(1, Number(process.env.AGENT_SUMMARY_PARALLEL ?? 4));
/** 每回合结束后在后台预先整理历史（下一回合开始时不再等待）。AGENT_BG_COMPACT=0 关闭 */
export const BG_COMPACT = process.env.AGENT_BG_COMPACT !== "0";
/** 整理历史时，在摘要后附一份由代码统计的"改过的文件"清单（不靠模型总结，不进系统提示）。AGENT_CHANGE_LEDGER=0 关闭 */
export const CHANGE_LEDGER = process.env.AGENT_CHANGE_LEDGER !== "0";

/** 历史里较早的 write_file/edit_file 大参数从这个占比开始提前折叠（占 CONTEXT_CHAR_BUDGET 的比例）：文件已在磁盘上，没必要每步都重发 */
export const EARLY_FOLD_RATIO = Number(process.env.AGENT_EARLY_FOLD_RATIO ?? 0.7);
/** 任务结束后总是打印耗时统计（默认只在总用时超过 20 秒时打印） */
export const ALWAYS_STATS = process.env.AGENT_STATS === "1";
/**
 * messages 总字符预算，超出后折叠较早的工具输出（约 1 token ≈ 3~4 字符）。
 * 每一步都会把整份历史重发一遍，所以这个值 ≈ 单步输入 token 的上限：越小越省 token（默认 120k 字符，约 40k token）。
 */
export const CONTEXT_CHAR_BUDGET = Number(process.env.AGENT_CONTEXT_CHARS ?? 160_000);
/** 验证命令超时 */
export const VERIFY_TIMEOUT_MS = Number(process.env.AGENT_VERIFY_TIMEOUT_MS ?? 90_000);
