import { test } from "node:test";
import assert from "node:assert/strict";
import {
  withRateLimitRetry,
  parseRetryAfter,
  abortableSleep,
  throttleModelCall,
  noteRateLimit,
  resetThrottleState,
} from "../src/workflow/graph.js";

/** 构造一个 429 错误 */
function rateLimitErr(extra: Record<string, any> = {}) {
  const e: any = new Error("429 该模型当前访问量过大，请您稍后再试");
  e.status = 429;
  Object.assign(e, extra);
  return e;
}

test("parseRetryAfter：从 headers 读取 Retry-After（秒）", () => {
  const err = rateLimitErr({ headers: { "retry-after": "7" } });
  assert.equal(parseRetryAfter(err), 7000);
});

test("parseRetryAfter：从 response.headers.get 读取", () => {
  const err = rateLimitErr({
    response: { headers: { get: (k: string) => (k.toLowerCase() === "retry-after" ? "3" : null) } },
  });
  assert.equal(parseRetryAfter(err), 3000);
});

test("parseRetryAfter：无 Retry-After 时返回 undefined", () => {
  assert.equal(parseRetryAfter(rateLimitErr()), undefined);
});

test("withRateLimitRetry：非限流错误立即抛出，不重试", async () => {
  let calls = 0;
  await assert.rejects(
    () => withRateLimitRetry(async () => { calls++; throw new Error("boom"); }, { maxRetries: 5 }),
    /boom/,
  );
  assert.equal(calls, 1);
});

test("withRateLimitRetry：限流后重试成功", async () => {
  let calls = 0;
  const res = await withRateLimitRetry(
    async () => {
      calls++;
      if (calls < 3) throw rateLimitErr();
      return "ok";
    },
    { maxRetries: 5, initialIntervalMs: 1, capMs: 5 },
  );
  assert.equal(res, "ok");
  assert.equal(calls, 3);
});

test("withRateLimitRetry：重试耗尽后抛错并触发 onFinalFail", async () => {
  let calls = 0;
  let finalFailed = false;
  await assert.rejects(
    () => withRateLimitRetry(
      async () => { calls++; throw rateLimitErr(); },
      { maxRetries: 2, initialIntervalMs: 1, capMs: 2, onFinalFail: () => { finalFailed = true; } },
    ),
    /429/,
  );
  assert.equal(calls, 3); // 首次 + 2 次重试
  assert.equal(finalFailed, true);
});

test("withRateLimitRetry：等待时间受 capMs 封顶（不会无限增长）", async () => {
  const waits: number[] = [];
  await assert.rejects(
    () => withRateLimitRetry(
      async () => { throw rateLimitErr(); },
      {
        maxRetries: 4,
        initialIntervalMs: 10,
        capMs: 20,
        onWait: (_a, ms) => waits.push(ms),
      },
    ),
  );
  // 每次等待都不应超过 capMs + 抖动上限(1000ms)
  for (const w of waits) assert.ok(w <= 20 + 1000, `等待 ${w}ms 超过封顶`);
});

test("withRateLimitRetry：默认只重试 4 次（与 native 一致，不让用户干等几分钟）", async () => {
  let calls = 0;
  await assert.rejects(
    () => withRateLimitRetry(async () => { calls++; throw rateLimitErr(); }, { initialIntervalMs: 1, capMs: 2 }),
  );
  // 首次调用 + 4 次重试 = 5 次
  assert.equal(calls, 5, `默认应重试 4 次（共 5 次调用），实际 ${calls} 次`);
});

test("withRateLimitRetry：退避按 1s→2s→4s 指数增长（与 native 一致）", async () => {
  const waits: number[] = [];
  await assert.rejects(
    () => withRateLimitRetry(
      async () => { throw rateLimitErr(); },
      { maxRetries: 3, initialIntervalMs: 1000, capMs: 30_000, onWait: (_a, ms) => waits.push(ms) },
    ),
  );
  assert.equal(waits.length, 3);
  // 抖动上限 400ms，所以每档落在 [基数, 基数+400) 区间
  assert.ok(waits[0] >= 1000 && waits[0] < 1400, `第 1 次等待应约 1s，实际 ${waits[0]}ms`);
  assert.ok(waits[1] >= 2000 && waits[1] < 2400, `第 2 次等待应约 2s，实际 ${waits[1]}ms`);
  assert.ok(waits[2] >= 4000 && waits[2] < 4400, `第 3 次等待应约 4s，实际 ${waits[2]}ms`);
});

test("withRateLimitRetry：优先采用 Retry-After 指定的等待时间", async () => {
  const waits: number[] = [];
  let calls = 0;
  await withRateLimitRetry(
    async () => {
      calls++;
      if (calls === 1) throw rateLimitErr({ headers: { "retry-after": "1" } });
      return "ok";
    },
    { maxRetries: 3, initialIntervalMs: 1, capMs: 5, onWait: (_a, ms) => waits.push(ms) },
  );
  // Retry-After=1s 应覆盖掉极小的 backoff
  assert.ok(waits[0] >= 1000, `应等待约 1000ms，实际 ${waits[0]}ms`);
});

test("abortableSleep：signal 已中止时立即返回", async () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  await abortableSleep(5000, ac.signal);
  assert.ok(Date.now() - t0 < 200, "中止后应立即返回");
});

test("withRateLimitRetry：等待期间被中止则立即退出", async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const p = withRateLimitRetry(
    async () => { throw rateLimitErr(); },
    { maxRetries: 10, initialIntervalMs: 5000, capMs: 5000, signal: ac.signal },
  );
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(() => p);
  assert.ok(Date.now() - t0 < 1000, "中止后不应等满 5 秒");
});

/* ========== 自适应节流：只在撞过限流后才生效 ========== */

test("throttleModelCall：从未限流时连续调用不产生等待（快模型零开销）", async () => {
  resetThrottleState();
  const t0 = Date.now();
  // 连续 5 次调用，若无条件节流（800ms）至少会等 4×800=3200ms
  for (let i = 0; i < 5; i++) await throttleModelCall();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 200, `未限流时不应等待，实际耗时 ${elapsed}ms`);
});

test("throttleModelCall：撞过限流后启用节流，补足最小间隔", async () => {
  resetThrottleState();
  noteRateLimit(); // 模拟刚发生过 429
  const t0 = Date.now();
  await throttleModelCall(); // 第一次：lastModelCallAt=0，wait 为负，不等待
  await throttleModelCall(); // 第二次：距上次不足 800ms，应补足
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 700, `限流后应补足约 800ms，实际 ${elapsed}ms`);
});

test("throttleModelCall：reset 后回到零开销状态", async () => {
  resetThrottleState();
  noteRateLimit();
  await throttleModelCall();
  await throttleModelCall(); // 此时已启用节流
  resetThrottleState(); // 模拟记忆窗口过期 / 新会话
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) await throttleModelCall();
  assert.ok(Date.now() - t0 < 200, "reset 后不应再节流");
});

test("throttleModelCall：signal 已中止时立即返回", async () => {
  resetThrottleState();
  noteRateLimit();
  await throttleModelCall(); // 建立 lastModelCallAt
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  await throttleModelCall(ac.signal);
  assert.ok(Date.now() - t0 < 200, "中止后应立即返回，不等满间隔");
});
