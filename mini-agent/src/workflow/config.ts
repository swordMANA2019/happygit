import { ChatOpenAI } from "@langchain/openai";
import { configuredModelNamesWithKey, findModel } from "../config/init.js";

export const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 30);

export const BIG_MODEL = configuredModelNamesWithKey()[0] ?? "";
export const SMALL_MODEL = process.env.AGENT_SUMMARY_MODEL ?? "auto";

/** token 治理阈值：超过则触发摘要，摘要后仍超限则裁剪 */
export const TOKEN_LIMIT = Number(process.env.AGENT_TOKEN_LIMIT ?? 512000);
/** 摘要时保留最近多少条消息原文 */
export const KEEP_MESSAGES = Number(process.env.AGENT_KEEP_MESSAGES ?? 24);

/**
 * 触发摘要的预算比例：达到 TOKEN_LIMIT 的这个比例就开始压缩。
 * 对齐 native 的 SUMMARIZE_AT（0.5）——留足余量给本回合的工具输出，
 * 而不是等到 90% 才动手（那时单次工具输出就可能直接顶爆窗口）。
 */
export const SUMMARIZE_AT = Number(process.env.AGENT_SUMMARIZE_AT ?? 0.5);
/**
 * 提前预生成摘要的预算比例（P2 轻量版）：达到触发线的这个比例就先算好摘要，
 * 下一轮真正超限时直接复用，避免"超限那一轮"现场等摘要。
 * 必须小于 SUMMARIZE_AT，否则预生成永远不会先于触发发生。
 */
export const PRECOMPUTE_AT = Number(process.env.AGENT_PRECOMPUTE_AT ?? 0.8);
/** 摘要模型的重试次数（与主模型分开配置：小模型配额策略可能不同） */
export const SUMMARY_RETRIES = Number(process.env.AGENT_SUMMARY_RETRIES ?? 8);
/** 摘要输入的分段目标字符数：越小并行度越高、单次输出越短，但跨段指代信息丢得更多 */
export const SUMMARY_CHUNK_TARGET = Number(process.env.AGENT_SUMMARY_CHUNK_TARGET ?? 15000);
/** 摘要并行段数上限 */
export const SUMMARY_PARALLEL = Number(process.env.AGENT_SUMMARY_PARALLEL ?? 3);
/** 累积摘要自身的长度上限（字符）：超过则对摘要再做一次压缩，避免它无限增长 */
export const SUMMARY_MAX_CHARS = Number(process.env.AGENT_SUMMARY_MAX_CHARS ?? 8000);

const bigCfg = findModel(BIG_MODEL);
export const model = new ChatOpenAI({ model: BIG_MODEL, temperature: 0 ,
  apiKey: bigCfg?.apiKey ?? process.env.OPENAI_API_KEY,
  configuration: {
    baseURL: bigCfg?.baseURL ?? process.env.OPENAI_BASE_URL // 如果使用的是官方 OpenAI，baseURL 可以不传，SDK 有默认值
  },
  // SDK 层只留 1 次兜底（处理网络闪断），限流重试交给 withRateLimitRetry。
  // 两层都设大数会相乘放大：4 × 9 = 36 次请求，最坏情况要等十几分钟才失败。
  maxRetries: 1,
  timeout: 60000,
  streaming: true,          // 需要流式输出
});
const summaryCfg = findModel(SMALL_MODEL);
export const summaryModel = new ChatOpenAI({ model: SMALL_MODEL, temperature: 0,
  apiKey: summaryCfg?.apiKey ?? process.env.OPENAI_API_KEY,
  configuration: {
    baseURL: summaryCfg?.baseURL ?? process.env.OPENAI_BASE_URL // 如果使用的是官方 OpenAI，baseURL 可以不传，SDK 有默认值
  },
  maxRetries: 1,          // 同上：限流重试由 withRateLimitRetry 负责
  timeout: 60000,
  streaming: true,          // 需要流式输出
 });


// config.ts
export interface ModelContextConfig {
  totalWindow: number; // 模型总上下文窗口
  maxOutput: number;   // 模型单次最大输出限制
}

export const CONTEXT_REGISTRY: Record<string, ModelContextConfig> = {
  // Qwen 3.7/3.8 系列：物理支持 1M，但为了控制延迟和成本，业务预算设为 512K
  // 输出限制在 16K，确保输入有至少 496K 的稳定空间
  "qwen3.7-plus": { totalWindow: 512000, maxOutput: 16384 },
  "qwen3.8-flash": { totalWindow: 512000, maxOutput: 16384 },
  "qwen3.8-max": { totalWindow: 512000, maxOutput: 16384 },
  "auto": { totalWindow: 128000, maxOutput: 8192 },
  // DeepSeek V4.1：原生支持 1M 窗口，充分利用其长上下文能力
  // 同样将输出限制在 16K，避免挤压输入空间
  "deepseek-v4.1-flash-1017": { totalWindow: 1000000, maxOutput: 16384 }
};