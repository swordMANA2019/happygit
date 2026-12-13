/**
 * settle() 路径基准：验证"后台结果套用后不再重复压缩"这个改动省掉了什么。
 *
 * 两版 settle 的差异（src/native/memory.ts）：
 *   旧版：applySummary 成功后仍无条件调 compactConversation → 历史若仍超阈值，会再发一轮 LLM 请求
 *   新版：applySummary 成功后直接 return true；快照失败时也先查 conversationSize 再决定
 *
 * 触发条件（缺一不可）：
 *   1. 压缩后历史仍 > SUMMARIZE_AT 阈值（CONTEXT_CHAR_BUDGET * 0.5 = 60_000 字符）
 *   2. 压缩后真实 user 回合数 > KEEP_USER_TURNS(2)
 *      —— isInjectedUser 会排除 "[此前对话的摘要" 开头的消息，所以压缩后真实回合恒为 2，
 *         必须模拟"用户刚发了新消息"（settle 本来就在回合开始时调用）才能凑到 3 个。
 *
 * 用法：
     set -a; . ./.env; set +a
 *   BENCH_ROUNDS=3 npx --no-install tsx .agent/scratch/bench-settle.ts
 */
import { BackgroundCompactor, conversationSize } from "../src/native/memory.js";
import { CONTEXT_CHAR_BUDGET } from "../src/config/config.js";
import { setMaxListeners } from 'events';

setMaxListeners(100); 

const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const MODEL = process.env.BENCH_MODEL ?? process.env.AGENT_MODEL ?? "glm-4.7-flash";
const BIG_TURN = Number(process.env.BENCH_BIG_TURN ?? 40_000);   // 每个保留回合的字符数

const BG_LINE = CONTEXT_CHAR_BUDGET * 0.4;
const BLOCK_LINE = CONTEXT_CHAR_BUDGET * 0.5;

/**
 * 构造历史：
 *   - 前面 20 个小回合（每回合 ~3K）→ 让总量超过 BG 触发线，schedule 会启动后台摘要
 *   - 最后 2 个回合各 BIG_TURN 字符 → 压缩后保留它们，总量仍超 BLOCK_LINE
 *
 * 关键：cut = userIdx[len - KEEP_USER_TURNS]，只保留最后 2 个回合。
 * 所以"压缩后仍超阈值"要求这 2 个回合本身就 > BLOCK_LINE（60K）。
 */
function buildHistory() {
  const messages: any[] = [{ role: "system", content: "你是助手。" }];
  // 前半：20 个小回合（会被切进 older）
  for (let i = 0; i < 20; i++) {
    messages.push({ role: "user", content: `第 ${i} 轮：请处理 src/module${i}.ts。` + "u".repeat(800) });
    messages.push({
      role: "assistant", content: `好的，第 ${i} 个模块处理 ${["解析", "校验", "渲染", "缓存"][i % 4]} 逻辑。` + "a".repeat(800),
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"src/module${i}.ts"}` } }],
    });
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: `export function foo${i}() {}` + "y".repeat(1200) });
  }
  // 最后 2 个巨大回合：被保留，且体积 > BLOCK_LINE，旧版 settle 才会再压一次
  for (let k = 0; k < 2; k++) {
    messages.push({ role: "user", content: `巨大第 ${k} 轮：这是巨大的文件内容，请分析。` + "U".repeat(BIG_TURN) });
    messages.push({ role: "assistant", content: `收到，第 ${k} 个巨大文件已分析。` + "A".repeat(BIG_TURN) });
  }
  return messages;
}

const base = buildHistory();
console.log(`[bench] 构造 ${base.length} 条消息，conversationSize=${conversationSize(base)} 字符`);
console.log(`[bench] BG 触发线=${BG_LINE}，阻塞阈值=${BLOCK_LINE}，保留回合各 ${BIG_TURN} 字符`);
console.log(`[bench] 模型=${MODEL}，轮数=${ROUNDS}\n`);

// 拦截 LLM 请求，统计 settle 期间实际发了几次（这是两版差异的直接证据）
// 同时记录失败原因：summarize() 会吞掉异常返回 null，不打点就完全看不出"为什么 applied=false"
//
// 智谱 glm-4.7-flash 有速率限制：4 段并行会瞬间打满 → 429。
// BENCH_SERIAL=1 时把请求串行化（一次只发一个），并对 429 做退避重试。
const { client } = await import("../src/llm.js");
const origCreate = client.chat.completions.create.bind(client.chat.completions);
const SERIAL = process.env.BENCH_SERIAL !== "0";   // 默认串行，避免 429
const RETRY_429 = Number(process.env.BENCH_RETRY ?? 6);
let llmCalls = 0;
let llmErrors: string[] = [];
let llmEmpty = 0;
let chain: Promise<unknown> = Promise.resolve();   // 串行队列

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function callWithRetry(args: any[]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await (origCreate as any)(...args);
    } catch (e: any) {
      const status = e?.status ?? 0;
      // 429 限流：指数退避重试（1s, 2s, 4s…），其它错误直接抛
      if (status === 429 && attempt < RETRY_429) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw e;
    }
  }
}

(client.chat.completions as any).create = async (...args: any[]) => {
  llmCalls++;
  const run = async () => {
    try {
      const resp: any = await callWithRetry(args);
      const txt = resp?.choices?.[0]?.message?.content?.trim();
      if (!txt) llmEmpty++;                     // 返回了但内容为空 → summarizeChunk 会返回 null
      return resp;
    } catch (e: any) {
      llmErrors.push(`${e?.status ?? ""} ${e?.message ?? e}`.slice(0, 160));
      throw e;
    }
  };
  if (!SERIAL) return run();
  // 串行：把本次请求接到队列尾部，前一个完成后再发
  const p = chain.then(run, run);
  chain = p.catch(() => {});                    // 队列不因单个失败而中断
  return p;
};

const samples: number[] = [];
for (let r = 0; r < ROUNDS; r++) {
  // 每轮用全新副本：settle 会原地改 messages
  const messages = JSON.parse(JSON.stringify(base));
  const c = new BackgroundCompactor();

  // 1) 回合结束：启动后台摘要（LLM 请求 #1）
  llmCalls = 0; llmErrors = []; llmEmpty = 0;   // 每轮重置，否则后台请求数会跨轮累加
  const t0 = performance.now();
  c.schedule(messages, MODEL);
  const job = (c as any).job;
  if (!job) { console.log(`[round ${r + 1}] schedule 未触发（planCompaction 返回 null）`); continue; }
  const chunks = job.plan.chunks as string[];
  await job.promise;
  const tBg = performance.now() - t0;
  const bgCalls = llmCalls;
  const bgErrors = llmErrors.slice();
  const bgEmpty = llmEmpty;

  // 2) 下一回合开始：用户刚发了新消息，settle 在此时被调用
  //    关键：压缩后真实 user 回合 = 2(保留) + 1(新消息) = 3 > KEEP_USER_TURNS，
  //    旧版 settle 末尾的 compactConversation 才会真的再发一轮 LLM 请求。
  messages.push({ role: "user", content: `新一轮：请继续分析。` + "N".repeat(800) });
  const sizeBefore = conversationSize(messages);
  llmCalls = 0; llmErrors = []; llmEmpty = 0;   // 只统计 settle 期间的请求
  const t1 = performance.now();
  const applied = await c.settle(messages, MODEL);
  const tSettle = performance.now() - t1;
  const settleCalls = llmCalls;
  const settleErrors = llmErrors.slice();
  const settleEmpty = llmEmpty;
  const sizeAfter = conversationSize(messages);

  samples.push(tSettle);
  console.log(
    `[round ${r + 1}] 后台摘要 ${tBg.toFixed(0)}ms（${chunks.length} 段，${bgCalls} 次请求）→ ` +
    `settle ${tSettle.toFixed(0)}ms（${settleCalls} 次请求），applied=${applied}，历史 ${sizeBefore} → ${sizeAfter} 字符`,
  );
  // 失败可见性：summarize() 吞异常返回 null，不打点就看不出 applied=false 的原因
  if (bgErrors.length || bgEmpty) console.log(`  ⚠️ 后台失败：${bgErrors.length} 个异常，${bgEmpty} 个空响应 ${bgErrors[0] ?? ""}`);
  if (settleErrors.length || settleEmpty) console.log(`  ⚠️ settle 失败：${settleErrors.length} 个异常，${settleEmpty} 个空响应 ${settleErrors[0] ?? ""}`);
  if (!applied && sizeAfter === sizeBefore) console.log(`  ❌ 本轮无效：摘要未写回，两版都会走同一条兜底路径，测不出差异`);
}

if (samples.length) {
  samples.sort((a, b) => a - b);
  const p = (q: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))];
  console.log(`\n[settle] P50=${p(0.5).toFixed(0)}ms  min=${samples[0].toFixed(0)}ms  max=${samples.at(-1)!.toFixed(0)}ms`);
  console.log(`[RESULT] settleP50=${p(0.5).toFixed(0)}ms`);
}
