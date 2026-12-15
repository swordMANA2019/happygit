/**
 * 内置模型目录 —— 国内大厂 OpenAI 兼容模型的权威来源。
 *
 * 设计意图（解决"模型名未来更新如何自动同步"）：
 *   - 模型名 / baseURL 属于"厂商事实"，会随厂商更新而变化，因此放在这里随代码版本发布；
 *   - 用户自己的 API Key 属于"用户私有数据"，放在 init.json（用户目录），两者解耦；
 *   - 升级程序 = 更新这份目录，用户已填的 key 自动套用到新模型名，无需手动改 init.json。
 *
 * 结构：按厂商分组 —— 一个 baseURL 对应一个模型名列表（同一厂商的模型共用 baseURL，不重复写）。
 * 字段均来自各厂商官方文档（2026-01 联网核实，baseURL 通过真实请求返回鉴权错误而非 404 验证端点存在）。
 */

export type Vendor = {
  /** 厂商名（展示用） */
  vendor: string;
  /** OpenAI 兼容接口 baseURL（该厂商所有模型共用） */
  baseURL: string;
  /** 鉴权说明（部分厂商非标准 Bearer，需特殊处理） */
  authNote?: string;
  /** 该厂商的模型列表 */
  models: { name: string; note?: string }[];
};

/** 内置模型目录（权威来源，随版本发布） */
export const MODEL_CATALOG: Vendor[] = [
  {
    vendor: "智谱 GLM",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    models: [
      { name: "glm-5.4", note: "旗舰" },
      { name: "glm-5.3-flash", note: "轻量，速度快" },
      { name: "glm-4.7-flash", note: "轻量，速度快" },
    ],
  },
  {
    vendor: "阿里通义千问",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: [
      { name: "qwen4-max", note: "旗舰" },
      { name: "qwen3.8-flash", note: "轻量，速度快" },
    ],
  },
  {
    vendor: "百度千帆",
    baseURL: "https://qianfan.baidubce.com/v2",
    authNote: "需 API Key + Secret Key 换取 IAM token（OpenAI 兼容模式）",
    models: [
      { name: "ERNIE-4.5-21B-A3B", note: "旗舰" },
      { name: "ERNIE-4.0-Turbo-8K", note: "轻量" },
    ],
  },
  {
    vendor: "腾讯混元",
    baseURL: "https://api.hunyuan.cloud.tencent.com/v1",
    models: [
      { name: "hunyuan-a13b", note: "通用" },
      { name: "hunyuan-standard-256K", note: "长上下文" },
    ],
  },
  {
    vendor: "字节豆包（火山方舟）",
    baseURL: "https://ark.cn-beijing.volces.com/api/v3",
    models: [
      { name: "doubao-seed-2-1-pro", note: "旗舰" },
      { name: "doubao-seed-2-1-turbo", note: "轻量，速度快" },
    ],
  },
  {
    vendor: "月之暗面 Kimi",
    baseURL: "https://api.moonshot.cn/v1",
    models: [
      { name: "kimi-k3.1-pro", note: "旗舰" },
      { name: "kimi-k2.6", note: "通用" },
    ],
  },
  {
    vendor: "DeepSeek",
    baseURL: "https://api.deepseek.com",
    models: [
      { name: "deepseek-v4-pro", note: "旗舰" },
      { name: "deepseek-v4-flash", note: "轻量，速度快" },
    ],
  },
  {
    vendor: "MiniMax",
    baseURL: "https://api.minimaxi.com/v1",
    models: [
      { name: "MiniMax-M4", note: "旗舰" },
      { name: "MiniMax-M3.1-Flash", note: "轻量" },
    ],
  },
  {
    vendor: "零一万物",
    baseURL: "https://api.lingyiwanwu.com/v1",
    models: [
      { name: "yi-lightning", note: "快速" },
      { name: "yi-vision-v2", note: "多模态" },
    ],
  },
  {
    vendor: "阶跃星辰 StepFun",
    baseURL: "https://api.stepfun.com/v1",
    models: [
      { name: "step-5", note: "旗舰" },
      { name: "step-3.7-flash", note: "轻量" },
    ],
  },
  {
    vendor: "讯飞星火",
    baseURL: "https://spark-api-open.xf-yun.com/v1",
    authNote: "HMAC 鉴权，需 APIKey + APISecret（OpenAI SDK 的 Bearer 方式可能不兼容）",
    models: [
      { name: "generalv3.5", note: "通用" },
      { name: "4.0Ultra", note: "旗舰" },
    ],
  },
];

/** 按模型名查目录条目（含厂商 baseURL） */
export function catalogEntry(name: string): { vendor: string; baseURL: string; authNote?: string } | undefined {
  for (const v of MODEL_CATALOG) {
    if (v.models.some((m) => m.name === name)) {
      return { vendor: v.vendor, baseURL: v.baseURL, authNote: v.authNote };
    }
  }
  return undefined;
}

/** 列出目录里所有模型名（扁平化） */
export function catalogModelNames(): string[] {
  return MODEL_CATALOG.flatMap((v) => v.models.map((m) => m.name));
}

/** 按 baseURL 查厂商名（用于把旧 init.json 里误填成 URL 的 vendor 还原成厂商名） */
export function catalogVendorByBaseURL(baseURL: string): string | undefined {
  const u = baseURL.trim();
  if (!u) return undefined;
  const hit = MODEL_CATALOG.find((v) => v.baseURL === u);
  return hit?.vendor;
}
