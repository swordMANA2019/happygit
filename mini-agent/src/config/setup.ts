import readline from "node:readline/promises";
import readlineSync from "node:readline";
import { stdin, stdout } from "node:process";
import OpenAI from "openai";
import { MODEL_CATALOG, catalogEntry, type Vendor } from "./model-catalog.js";
import { getInitConfig, hasAnyApiKey, saveVendorApiKey, configuredModelNamesWithKey, findModel } from "./init.js";

/** 校验 key 的单次请求超时：足够宽容慢网关，又不至于让用户久等 */
const VALIDATE_TIMEOUT_MS = 30_000;

const ESC = "\x1b[";
const S = {
  reset: `${ESC}0m`, dim: `${ESC}2m`, bold: `${ESC}1m`, rev: `${ESC}7m`,
  cyan: `${ESC}36m`, green: `${ESC}32m`, yellow: `${ESC}33m`, gray: `${ESC}90m`,
};

/**
 * 首次安装引导：列出内置目录里所有厂商模型，让用户只填 API Key。
 * CLI 与 UI 共用同一份"厂商+模型"清单（来自 model-catalog.ts）。
 */

/** 判断是否需要引导：init.json 里没有任何已填 key 的模型。
 *  环境变量 OPENAI_API_KEY 只作为"实际调用 LLM 时"的兜底（见 llm.ts），
 *  不作为跳过配置页的依据——只要 init.json 没填 key，就必须先进配置页。 */
export function needsSetup(env: NodeJS.ProcessEnv = process.env): boolean {
  return !hasAnyApiKey(env);
}

/** 生成引导用的厂商+模型清单（供 CLI 打印 / UI 渲染） */
export function setupCatalog() {
  return MODEL_CATALOG.map((v) => ({
    vendor: v.vendor,
    baseURL: v.baseURL,
    authNote: v.authNote,
    models: v.models.map((m) => ({ name: m.name, note: m.note })),
  }));
}

/**
 * 启动时审计 init.json 里已配置的 key：对每个已填 key 的厂商发一次探测请求（并发）。
 * 返回每个厂商的校验结果；用户改坏 key 后再次启动时能第一时间发现，而不是等真正对话报 401。
 * 只审计「厂商级或其模型级至少有一个 key」的分组；全部失败/成功都不阻塞启动（后台执行）。
 */
export async function auditConfiguredKeys(env: NodeJS.ProcessEnv = process.env): Promise<Array<{ vendor: string; ok: boolean; error?: string }>> {
  const cfg = getInitConfig();
  const vendors = cfg.vendors ?? [];
  const jobs = vendors
    .filter((v) => v.apiKey?.trim() || v.models.some((m) => m.apiKey?.trim()))
    .map(async (v) => {
      // 探测用 key：优先该模型的独立 key，否则厂商级 key（不能用模型名当 key，否则必然 401）
      const m = v.models.find((mm) => mm.apiKey?.trim());
      const probeKey = m?.apiKey?.trim() || v.apiKey?.trim() || "";
      const probeModel = m?.name ?? v.models[0]?.name ?? "";
      if (!probeKey || !probeModel) return { vendor: v.vendor, ok: false, error: "无可用模型或 key" };
      const err = await validateVendorKey(
        { vendor: v.vendor, baseURL: v.baseURL || catalogEntry(probeModel)?.baseURL || "", models: v.models },
        probeKey,
        env,
      );
      return { vendor: v.vendor, ok: !err, error: err };
    });
  const rows = await Promise.all(jobs);
  // 顶层 summary_model：填了才校验（只为提示；失败不回滚配置——运行时 getter 会自动落到 .env/会话模型）
  const summaryModel = cfg.summary_model?.trim();
  if (summaryModel) {
    const label = `summary_model(${summaryModel})`;
    const fm = findModel(summaryModel, env);
    if (!fm?.apiKey?.trim()) {
      rows.push({ vendor: label, ok: false, error: fm ? "该模型未配置 API Key" : "init.json 与内置目录中都找不到该模型" });
    } else {
      const err = await validateVendorKey({ vendor: summaryModel, baseURL: fm.baseURL ?? "", models: [{ name: summaryModel }] }, fm.apiKey, env, summaryModel);
      rows.push({ vendor: label, ok: !err, error: err });
    }
  }
  return rows;
}

/**
 * CLI 交互式引导：光标上下移动选择厂商，Enter 填 key，填完回到菜单。
 * 必须至少填一个 key 才能继续；选「退出」显式退出程序。
 * 返回是否完成了引导（用户至少填了一个 key）。
 */
export async function runCliSetup(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!needsSetup(env)) return true;

  const rl = readline.createInterface({ input: stdin, output: stdout });

  console.log("\n════════════════════════════════════════════════");
  console.log("  首次使用：请配置模型 API Key");
  console.log("════════════════════════════════════════════════");
  console.log("每个厂商只需填一次 API Key，该厂商下所有模型共用。");
  console.log("至少填一个 key 才能开始使用。\n");

  try {
    const filled = new Set<string>();
    while (true) {
      // 菜单只列厂商；完成/退出是底部快捷键，不占菜单项
      const labels = MODEL_CATALOG.map((v) => v.vendor);
      const doneFlags = MODEL_CATALOG.map((v) => filled.has(v.vendor));

      const pick = await pickFromMenu(rl, labels, doneFlags, filled.size);
      if (pick === -1) { // Ctrl-C
        console.log("\n未配置任何 API Key，已退出。");
        return false;
      }
      if (pick === DONE || pick === QUIT) {
        const isQuit = pick === QUIT;
        if (!isQuit && filled.size > 0) {
          console.log(`\n✓ 已配置 ${filled.size} 个厂商。初始模型：${configuredModelNamesWithKey(env)[0] ?? "（未设置）"}。`);
          console.log("  可用 /model <名> 切换模型。\n");
          return true;
        }
        if (!isQuit) {
          console.log("\n⚠ 你还没有填写任何 API Key，本工具必须配置至少一个 key 才能使用。\n");
          continue;
        }
        console.log("\n未配置任何 API Key，已退出。");
        return false;
      }

      // 选中厂商：填 key → 校验 → 保存
      const v = MODEL_CATALOG[pick];
      const modelNames = v.models.map((m) => m.name).join("、");
      console.log(`\n【${v.vendor}】${v.baseURL}${v.authNote ? `\n   ⚠ ${v.authNote}` : ""}`);
      console.log(`   模型：${modelNames}`);
      const key = (await rl.question(`  该厂商的 API Key（回车返回菜单）: `)).trim();
      if (!key) {
        console.log("   未输入 key，返回菜单。\n");
        continue;
      }
      if (await trySaveValidated(v, key, rl, env)) filled.add(v.vendor);
    }
  } finally {
    rl.close();
  }
}

/** 完成/退出的特殊返回值（菜单下标的保留值） */
const DONE = -2;
const QUIT = -3;

/**
 * 填 key 后校验并保存：用该厂商第一个模型发一次最小请求。
 * 校验通过 → 保存；失败 → 粘贴新 key 就地重试（s = 强制保存当前 key，n = 放弃不保存）。
 * 返回是否保存成功。
 */
export async function trySaveValidated(v: Vendor, key: string, rl: { question(q: string): Promise<string> }, env: NodeJS.ProcessEnv): Promise<boolean> {
  const probeModel = v.models[0].name;
  let current = key;
  while (true) {
    stdout.write(`   正在校验 key（用 ${probeModel} 发一条测试消息）…`);
    const err = await validateVendorKey(v, current, env);
    if (!err) {
      saveVendorApiKey(v.vendor, current, env);
      stdout.write(`${S.green}✓ 校验通过，已保存（${v.models.length} 个模型共用）${S.reset}\n\n`);
      return true;
    }
    stdout.write(`${S.yellow}✗ 校验失败${S.reset}：${err}\n`);
    const act = (await rl.question(`   粘贴新 key 重试 / [s]强制保存当前 key / [n]返回菜单 > `)).trim();
    const lower = act.toLowerCase();
    if (lower === "n") {
      stdout.write(`   已放弃，返回菜单。\n\n`);
      return false;
    }
    if (lower === "s") {
      saveVendorApiKey(v.vendor, current, env);
      stdout.write(`   ⚠ 已强制保存（未通过校验）。如后续调用报 401，请回来修改 key。\n\n`);
      return true;
    }
    if (act) {
      current = act;           // 直接粘贴了新 key → 就地重新校验，不再回菜单绕一圈
      continue;
    }
    stdout.write(`   请粘贴新 key，或输入 s / n\n`);
  }
}

/**
 * 校验一个厂商的 key 是否可用：向其 baseURL 发一次最小 chat.completions 请求。
 * 返回 undefined = 可用；否则返回错误描述（含 401/403、404 模型不存在、网络错误的区分）。
 * key 尚未保存，这里直接用传入的 key + 目录里的 baseURL 构造临时 OpenAI 客户端。
 * 判定规则：401/403 = key 无效；其余 4xx（400/404/429）= 请求已过鉴权、key 有效，判为可用；
 * 网络层失败 / 5xx = 服务不可达，判为失败（不能证明 key 坏）。
 */
export async function validateVendorKey(v: Vendor, key: string, env: NodeJS.ProcessEnv, model?: string): Promise<string | undefined> {
  const client = new OpenAI({
    apiKey: key,
    baseURL: v.baseURL,
    timeout: VALIDATE_TIMEOUT_MS,
    maxRetries: 0,
  });
  try {
    await client.chat.completions.create({
      model: model || v.models[0].name,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
      stream: false,
    });
    return undefined;
    // 4xx 已经是"key/模型可达"的证据（请求被服务端受理并明确拒绝），判为可用；
    // 只有网络层失败（ECONNREFUSED/ENOTFOUND/超时）和 5xx 才判为失败。
  } catch (e: any) {
    const status = e?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      // 鉴权类失败是真失败：key 错/无效
      if (status === 401 || status === 403) {
        return `鉴权失败（HTTP ${status}）——key 无效或无权限`;
      }
      // 其余 4xx（400 参数错/404 模型名错/429 限流）：key 本身有效
      return undefined;
    }
    return `网络或服务端错误：${e?.code ?? e?.message ?? String(e)}`;
  }
}

/**
 * 交互式菜单：光标 ↑↓（或 j/k）移动，Enter 选中，返回选中项下标；Ctrl-C 返回 -1。
 * 底部固定两行快捷键：d = 完成、q = 退出（filledCount 用于显示当前已填几个）。
 * 非 TTY 终端（管道/重定向）退化为打印列表 + 序号输入（保持可测试、可脚本化）。
 * rl 由调用方传入：退化路径用它读序号，避免自建 interface 关闭共享 stdin。
 */
async function pickFromMenu(rl: readline.Interface, labels: string[], doneFlags: boolean[], filledCount: number): Promise<number> {
  const interactive = stdin.isTTY && stdout.isTTY && typeof stdin.setRawMode === "function";
  if (!interactive) {
    // 退化：打印序号列表，读一行序号（也接受 d/q）
    labels.forEach((l, i) => console.log(`  ${i + 1}. ${l}`));
    console.log(`  d. 完成（${filledCount ? `已填 ${filledCount} 个厂商` : "尚未填任何 key"}）`);
    console.log("  q. 退出（不配置 key）");
    const answer = (await rl.question("> ")).trim().toLowerCase();
    if (answer === "d") return DONE;
    if (answer === "q") return QUIT;
    const idx = Number.parseInt(answer, 10) - 1;
    if (Number.isNaN(idx) || idx < 0 || idx >= labels.length) return -1;
    return idx;
  }

  // 交互式：raw mode + keypress
  const saved = stdin.listeners("keypress") as Array<(...a: any[]) => void>;
  stdin.removeAllListeners("keypress");
  const wasRaw = stdin.isRaw;
  readlineSync.emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(`${ESC}?1049h${ESC}?25l`); // 进入备用屏幕 + 隐藏光标

  let sel = 0;
  const draw = () => {
    // 光标回原点原地重绘；raw 模式下换行必须用 \r\n（LF 不回车），行尾 ESC K 清行、末尾 ESC J 清下方残留
    let out = `${ESC}H`;
    out += `${S.bold}请选择要配置的厂商（↑↓ 移动，Enter 填写该厂商的 API Key）${S.reset}${ESC}K\r\n`;
    labels.forEach((l, i) => {
      const mark = doneFlags[i] ? ` ${S.green}✓${S.reset}` : "";
      const line = `${l}${mark}`;
      out += i === sel
        ? `${S.rev} ▶ ${line}${S.reset}${ESC}K\r\n`
        : `   ${line}${ESC}K\r\n`;
    });
    const doneHint = filledCount ? `${S.green}已填 ${filledCount} 个厂商${S.reset}` : "尚未填任何 key";
    out += `${S.dim}d${S.reset} 完成（${doneHint})  ${S.dim}q${S.reset} 退出（不配置 key）${ESC}K\r\n`;
    out += `${S.dim}↑↓/jk 移动  Enter 选中  Ctrl-C 退出${S.reset}${ESC}K${ESC}J`;
    stdout.write(out);
  };

  return new Promise<number>((resolve) => {
    const finish = (result: number) => {
      stdin.off("keypress", onKey);
      stdout.write(`${ESC}?25h${ESC}?1049l`); // 恢复光标 + 退出备用屏幕
      for (const l of saved) stdin.on("keypress", l);
      try { stdin.setRawMode(wasRaw ?? true); } catch { /* 终端已关闭 */ }
      resolve(result);
    };

    const onKey = (_s: string, key: { name?: string; ctrl?: boolean; sequence?: string } | undefined) => {
      const k = key?.name ?? key?.sequence ?? "";
      if (key?.ctrl && k === "c") return finish(-1);
      if (k === "up" || k === "k") { sel = (sel - 1 + labels.length) % labels.length; draw(); }
      else if (k === "down" || k === "j") { sel = (sel + 1) % labels.length; draw(); }
      else if (k === "d") return finish(DONE);
      else if (k === "q") return finish(QUIT);
      else if (k === "return" || k === "enter") { finish(sel); }
    };

    stdin.on("keypress", onKey);
    draw();
  });
}
