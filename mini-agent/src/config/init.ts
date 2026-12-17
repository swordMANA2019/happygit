import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MODEL_CATALOG, catalogEntry, catalogVendorByBaseURL } from "./model-catalog.js";

/**
 * init.json —— 用户 API Key 的持久化来源。
 *
 * 位置：~/.mini-agent/init.json（AGENT_UI_DATA 可改目录）。
 * 首次启动时若不存在则生成一份模板（按厂商分组，列出内置目录里所有模型，key 留空）；
 * 之后每次启动加载，运行中监听文件变更自动重载。
 *
 * 结构（按厂商分组，一个 baseURL 对应一个模型名列表，不重复写 baseURL）：
 *   {
 *     "vendors": [
 *       { "vendor": "智谱 GLM", "baseURL": "https://open.bigmodel.cn/api/paas/v4",
 *         "apiKey": "你的厂商 key",
 *         "models": [ { "name": "glm-5.4" }, { "name": "glm-5.3-flash" }, { "name": "glm-4.7-flash" } ] }
 *     ]
 *   }
 *
 * 设计（key 挂在厂商级，模型级可选覆盖）：
 *   - 模型名 / baseURL 属于"厂商事实"，来自内置目录 model-catalog.ts（随版本发布，升级即更新）；
 *   - API Key 挂在厂商（vendor）级：个人用户一个厂商一个 key，填一次即可，该厂商所有模型共用；
 *   - 模型（model）级 apiKey 是可选覆盖：极少数"同厂商不同 key"的场景才需要单独填；
 *   - 这样厂商更新模型名时，用户已填的 key 自动套用到新模型名，无需手动改 init.json。
 *   - 没有"默认模型"字段：首次启动必须填 key，初始模型取第一个有 key 的模型。
 *
 * 环境变量（OPENAI_BASE_URL / OPENAI_API_KEY）只作为"实际调用 LLM 时"的兜底
 * （见 llm.ts 的 clientFor）：init.json 里没有配置时回退到环境变量，保证非交互/自动化场景可用。
 * 但它不作为跳过配置页的依据——只要 init.json 没填 key，UI/CLI 仍会先进配置页。
 */

export type ModelConfig = {
  /** 模型名（如 glm-5.4 / qwen4-max / deepseek-v4-pro），也是 /model 切换时用的 id */
  name: string;
  /** 该模型专用的 API Key（可选覆盖）；不填则继承所在厂商的 apiKey */
  apiKey?: string;
};

export type VendorConfig = {
  /** 厂商名 */
  vendor: string;
  /** OpenAI 兼容接口 baseURL（该厂商所有模型共用） */
  baseURL: string;
  /** 厂商级 API Key（该厂商所有模型共用）；个人用户填一次即可 */
  apiKey?: string;
  /** 该厂商的模型列表（每个模型只存 name，apiKey 可选覆盖） */
  models: ModelConfig[];
};

export type InitConfig = {
  /** 按厂商分组的模型配置 */
  vendors?: VendorConfig[];
  /** 摘要/记忆整理用的模型名（可选）：优先级高于 AGENT_SUMMARY_MODEL，两者都缺省时用会话模型 */
  summary_model?: string;
};

/** init.json 的默认模板：按厂商分组，列出内置目录里所有模型，key 留空待用户填 */
function defaultConfig(): InitConfig {
  const vendors: VendorConfig[] = MODEL_CATALOG.map((v) => ({
    vendor: v.vendor,
    baseURL: v.baseURL,
    apiKey: "",
    models: v.models.map((m) => ({ name: m.name })),
  }));
  return { vendors };
}

/** 配置目录：AGENT_UI_DATA > ~/.mini-agent */
export function initDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_UI_DATA || path.join(os.homedir(), ".mini-agent");
}

/** init.json 的完整路径 */
export function initPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(initDir(env), "init.json");
}

/** 当前已加载的配置（模块级缓存，监听变更时原地替换） */
let current: InitConfig = defaultConfig();
let loaded = false;

/** 读取当前配置（若尚未加载则先加载） */
export function getInitConfig(): InitConfig {
  if (!loaded) loadInitConfig();
  return current;
}

/** 从磁盘读取 init.json；不存在或解析失败时返回 null（调用方决定是否生成默认） */
function readInitConfig(env: NodeJS.ProcessEnv = process.env): InitConfig | null {
  const p = initPath(env);
  try {
    const raw = fs.readFileSync(p, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalize(parsed);
    }
    return null;
  } catch {
    return null;
  }
}

/** 规范化：过滤非法字段，保证结构可用。兼容旧的扁平 models[] 写法（自动转成按厂商分组） */
function normalize(v: unknown): InitConfig {
  const o = (v ?? {}) as Record<string, unknown>;
  const vendors: VendorConfig[] = [];

  // 新结构：vendors[]
  if (Array.isArray(o.vendors)) {
    for (const vv of o.vendors) {
      if (!vv || typeof vv !== "object") continue;
      const v = vv as Record<string, unknown>;
      const baseURL = typeof v.baseURL === "string" ? v.baseURL.trim() : "";
      const rawVendor = typeof v.vendor === "string" ? v.vendor.trim() : "";
      // 旧文件里 vendor 可能被误填成 URL：用内置目录按 baseURL 反查厂商名，查不到再回退
      const vendor = rawVendor && !/^https?:\/\//i.test(rawVendor)
        ? rawVendor
        : (catalogVendorByBaseURL(baseURL) ?? rawVendor ?? baseURL);
      const apiKey = typeof v.apiKey === "string" ? v.apiKey.trim() : "";
      const models: ModelConfig[] = [];
      if (Array.isArray(v.models)) {
        for (const m of v.models) {
          if (!m || typeof m !== "object") continue;
          const mm = m as Record<string, unknown>;
          const name = typeof mm.name === "string" ? mm.name.trim() : "";
          if (!name) continue;
          const mk = typeof mm.apiKey === "string" ? mm.apiKey.trim() : "";
          const entry: ModelConfig = { name, ...(mk ? { apiKey: mk } : {}) };
          models.push(entry);
        }
      }
      // 旧结构迁移：vendor 级无 key，但该厂商所有模型 key 相同且非空 → 上提到 vendor 级
      let vendorKey = apiKey;
      if (!vendorKey && models.length) {
        const keys = models.map((m) => m.apiKey ?? "").filter((k) => k);
        if (keys.length === models.length && keys.every((k) => k === keys[0])) {
          vendorKey = keys[0];
          for (const m of models) m.apiKey = "";
        }
      }
      if (models.length) vendors.push({ vendor, baseURL, apiKey: vendorKey, models });
    }
  }

  // 兼容旧结构：扁平 models[]（每个模型带 baseURL）→ 按 baseURL 分组
  if (!vendors.length && Array.isArray(o.models)) {
    const byUrl = new Map<string, VendorConfig>();
    for (const m of o.models) {
      if (!m || typeof m !== "object") continue;
      const mm = m as Record<string, unknown>;
      const name = typeof mm.name === "string" ? mm.name.trim() : "";
      if (!name) continue;
      const baseURL = typeof mm.baseURL === "string" && mm.baseURL.trim()
        ? mm.baseURL.trim()
        : (catalogEntry(name)?.baseURL ?? "");
      const key = baseURL || "(default)";
      if (!byUrl.has(key)) {
        byUrl.set(key, { vendor: catalogEntry(name)?.vendor ?? key, baseURL, models: [] });
      }
      const mk = typeof mm.apiKey === "string" ? mm.apiKey.trim() : "";
      const entry: ModelConfig = { name, ...(mk ? { apiKey: mk } : {}) };
      byUrl.get(key)!.models.push(entry);
    }
    vendors.push(...byUrl.values());
  }

  const out: InitConfig = {};
  if (vendors.length) out.vendors = vendors;
  // 顶层可选字段：summary_model（非字符串/空串丢弃，避免残留垃圾被写回磁盘）
  const summaryModel = typeof o.summary_model === "string" ? o.summary_model.trim() : "";
  if (summaryModel) out.summary_model = summaryModel;
  return out;
}

/** 首次启动：生成默认 init.json（已存在则不动） */
export function ensureInitConfig(env: NodeJS.ProcessEnv = process.env): void {
  const p = initPath(env);
  try {
    if (fs.existsSync(p)) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(defaultConfig(), null, 2) + "\n", "utf8");
    console.error(`[config] 已生成默认模型配置：${p}（填入 API Key 后自动生效）`);
  } catch (e: any) {
    console.error(`[config] 无法生成 init.json（${p}）：${e?.message ?? e}`);
  }
}

/** 加载配置到内存缓存 */
export function loadInitConfig(env: NodeJS.ProcessEnv = process.env): InitConfig {
  const fromDisk = readInitConfig(env);
  current = fromDisk ?? defaultConfig();
  loaded = true;
  migrateLegacyOnDisk(env);
  return current;
}

/**
 * 一次性迁移：磁盘上的 init.json 若还是旧写法，把归一化后的干净结构写回文件，
 * 让用户打开 init.json 看到的就是新结构。触发条件：
 *   - 旧的扁平 models[] 写法（无 vendors）；
 *   - 顶层残留 defaultModel 字段；
 *   - vendor 被误填成 URL（用内置目录反查厂商名后重写）；
 *   - 旧结构里 key 挂在 model 级（vendor 级无 key）：若某厂商所有模型 key 相同，上提到 vendor 级。
 */
function migrateLegacyOnDisk(env: NodeJS.ProcessEnv = process.env): void {
  const p = initPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    if (!current.vendors?.length) return;

    const hasDefaultModel = "defaultModel" in parsed;
    const isFlat = !Array.isArray(parsed.vendors) && Array.isArray(parsed.models);
    const vendorIsUrl = Array.isArray(parsed.vendors) && parsed.vendors.some(
      (v: any) => v && typeof v.vendor === "string" && /^https?:\/\//i.test(v.vendor.trim()),
    );
    // 旧结构：key 挂在 model 级（vendor 级无 key），且某厂商所有模型 key 相同 → 上提到 vendor 级
    const modelLevelKeys = Array.isArray(parsed.vendors) && parsed.vendors.some(
      (v: any) => v && typeof v === "object" && !v.apiKey && Array.isArray(v.models) &&
        v.models.some((m: any) => m && typeof m.apiKey === "string" && m.apiKey.trim()),
    );
    if (!hasDefaultModel && !isFlat && !vendorIsUrl && !modelLevelKeys) return; // 已是干净的新结构

    fs.writeFileSync(p, JSON.stringify(current, null, 2) + "\n", "utf8");
    console.error(`[config] 已把 init.json 迁移为按厂商分组的新结构：${p}`);
  } catch { /* 文件不存在或不可写：忽略 */ }
}

/** 监听 init.json 变更，自动重载（返回取消函数）。onReload: 每次成功/失败重载后的通知（用于刷新 UI 模型列表 / 报错） */
let reloadListeners: Array<(err: string | null) => void> = [];
export function onInitReload(fn: (err: string | null) => void): () => void {
  reloadListeners.push(fn);
  return () => { reloadListeners = reloadListeners.filter((f) => f !== fn); };
}

/** 监听 init.json 变更，自动重载（返回取消函数） */
export function watchInitConfig(env: NodeJS.ProcessEnv = process.env): () => void {
  const p = initPath(env);
  let timer: NodeJS.Timeout | null = null;
  let lastMtime = 0;
  try { lastMtime = fs.statSync(p).mtimeMs; } catch { /* 文件还不存在 */ }

  const reload = () => {
    try {
      const mtime = fs.statSync(p).mtimeMs;
      if (mtime === lastMtime) return;
      lastMtime = mtime;
      // 显式校验 JSON：解析失败要报错给用户，而不是静默沿用旧配置
      try { JSON.parse(fs.readFileSync(p, "utf8")); } catch (e: any) {
        for (const fn of reloadListeners) fn(`init.json 解析失败：${e?.message ?? e}（沿用上次配置）`);
        return;
      }
      const next = readInitConfig(env);
      if (next) {
        current = next;
        console.error(`[config] init.json 已更新，模型配置已重新加载（${p}）`);
        for (const fn of reloadListeners) fn(null);
      }
    } catch { /* 文件被删/读失败：保持现状 */ }
  };

  try {
    const watcher = fs.watch(p, () => {
      // 编辑器可能连续触发多次，合并成一次重载
      if (timer) clearTimeout(timer);
      timer = setTimeout(reload, 150);
    });
    // 不阻塞进程退出：CLI REPL 退出后事件循环应能自然排空（否则 /exit 后进程挂住不退）
    watcher.unref();
    // 兜底：Bun 的 fs.watch 在文件被"原子替换"（写临时文件 + rename，编辑器保存的常见方式）后
    // 对后续写入不再报事件（监听挂在旧 inode 上）。低频轮询补上：mtime 判重已在 reload 内，
    // 未变化时零成本（不重读、不打日志、不触发重新审计）。
    const poll = setInterval(reload, 3000);
    poll.unref?.();
    return () => { if (timer) clearTimeout(timer); watcher.close(); clearInterval(poll); };
  } catch {
    // 文件不存在或平台不支持 fs.watch：退化为轮询
    const interval = setInterval(reload, 2000);
    interval.unref?.();
    return () => clearInterval(interval);
  }
}

/** 遍历所有厂商下的所有模型（扁平化）。apiKey 已做 vendor 级兜底：model 级覆盖优先，否则继承厂商 key */
function allModels(cfg: InitConfig): Array<{ name: string; apiKey?: string; baseURL: string }> {
  const out: Array<{ name: string; apiKey?: string; baseURL: string }> = [];
  for (const v of cfg.vendors ?? []) {
    for (const m of v.models) {
      out.push({ name: m.name, apiKey: m.apiKey ?? v.apiKey, baseURL: v.baseURL });
    }
  }
  return out;
}

/** 按模型名查找配置（找不到返回 undefined）。baseURL 来自所在厂商分组，缺失时从内置目录补；apiKey 已含 vendor 兜底 */
export function findModel(name: string, env: NodeJS.ProcessEnv = process.env): { name: string; baseURL?: string; apiKey?: string } | undefined {
  const cfg = getInitConfig();
  const hit = allModels(cfg).find((m) => m.name === name);
  if (hit) {
    const baseURL = hit.baseURL || catalogEntry(name)?.baseURL;
    return { name: hit.name, baseURL, apiKey: hit.apiKey };
  }
  // init.json 里没有，但内置目录里有：返回目录里的 baseURL（key 留空，回退环境变量）
  const cat = catalogEntry(name);
  if (cat) return { name, baseURL: cat.baseURL };
  return undefined;
}

/** 列出 init.json 里配置的所有模型名 */
export function configuredModelNames(env: NodeJS.ProcessEnv = process.env): string[] {
  return allModels(getInitConfig()).map((m) => m.name);
}

/** 列出已填 API Key 的模型名（前端只显示这些） */
export function configuredModelNamesWithKey(env: NodeJS.ProcessEnv = process.env): string[] {
  return allModels(getInitConfig()).filter((m) => m.apiKey && m.apiKey.trim()).map((m) => m.name);
}

/** 是否已配置任何 API Key（用于判断是否需要首次引导） */
export function hasAnyApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return configuredModelNamesWithKey(env).length > 0;
}

/** 把用户填的 key 写回 init.json（按模型名映射，保留已有结构/其他模型）。用于 model 级覆盖 */
export function saveApiKey(name: string, apiKey: string, env: NodeJS.ProcessEnv = process.env): void {
  const cfg = getInitConfig();
  const vendors = cfg.vendors ?? [];
  let found = false;
  for (const v of vendors) {
    const m = v.models.find((x) => x.name === name);
    if (m) { const k = apiKey.trim(); if (k) m.apiKey = k; else delete m.apiKey; found = true; break; }
  }
  if (!found) {
    // 模型不在 init.json 里：按内置目录的厂商/baseURL 归组，没有就新建一组
    const cat = catalogEntry(name);
    const baseURL = cat?.baseURL ?? "";
    let group = vendors.find((v) => v.baseURL === baseURL && baseURL);
    if (!group) {
      group = { vendor: cat?.vendor ?? baseURL ?? name, baseURL, models: [] };
      vendors.push(group);
    }
    group.models.push({ name, apiKey: apiKey.trim() });
  }
  cfg.vendors = vendors;
  writeConfig(cfg, env);
}

/** 把厂商级 key 写回 init.json（按厂商名定位，该厂商所有模型共用）。个人用户填一次即可 */
export function saveVendorApiKey(vendor: string, apiKey: string, env: NodeJS.ProcessEnv = process.env): void {
  const cfg = getInitConfig();
  const vendors = cfg.vendors ?? [];
  let group = vendors.find((v) => v.vendor === vendor);
  if (!group) {
    // 厂商不在 init.json 里：按内置目录反查 baseURL，没有就新建一组
    const cat = MODEL_CATALOG.find((v) => v.vendor === vendor);
    group = { vendor, baseURL: cat?.baseURL ?? "", models: [] };
    vendors.push(group);
  }
  group.apiKey = apiKey.trim();
  if (!group.apiKey) delete group.apiKey;
  cfg.vendors = vendors;
  writeConfig(cfg, env);
}

/** 把配置写回磁盘并更新内存缓存 */
function writeConfig(cfg: InitConfig, env: NodeJS.ProcessEnv): void {
  const p = initPath(env);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    current = cfg;
  } catch (e: any) {
    console.error(`[config] 无法写入 init.json（${p}）：${e?.message ?? e}`);
  }
}
