import { ChatOpenAI } from "@langchain/openai";

export const ROOT = process.cwd();
export const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS ?? 30);

export const BIG_MODEL = process.env.AGENT_MODEL ?? "qwen3.7-plus";
export const SMALL_MODEL = process.env.AGENT_SUMMARY_MODEL ?? "auto";

/** token 治理阈值：超过则触发摘要，摘要后仍超限则裁剪 */
export const TOKEN_LIMIT = Number(process.env.AGENT_TOKEN_LIMIT ?? 512000);
/** 摘要时保留最近多少条消息原文 */
export const KEEP_MESSAGES = Number(process.env.AGENT_KEEP_MESSAGES ?? 24);

/** 需要人工审批的写操作（interrupt 节点用） */
export const WRITE_TOOLS = new Set(["write_file", "edit_file", "delete_file", "run_command"]);
/** 子 Agent 只允许的工具 */
export const READONLY_TOOLS = new Set(["read_file", "search_files", "list_files", "view_image", "job_output", "list_jobs"]);

export const model = new ChatOpenAI({ model: process.env.AGENT_MODEL, temperature: 0 ,
  apiKey: process.env.OPENAI_API_KEY,
  configuration: {
    baseURL: process.env.OPENAI_BASE_URL // 如果使用的是官方 OpenAI，baseURL 可以不传，SDK 有默认值
  },
  maxRetries: 4,          // 默认 4，调高
  timeout: 60000,
  streaming: true,          // 需要流式输出
});
export const summaryModel = new ChatOpenAI({ model: process.env.AGENT_MODEL, temperature: 0,
  apiKey: process.env.OPENAI_API_KEY,
  configuration: {
    baseURL: process.env.OPENAI_BASE_URL // 如果使用的是官方 OpenAI，baseURL 可以不传，SDK 有默认值
  },
  maxRetries: 4,          // 默认 4，调高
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