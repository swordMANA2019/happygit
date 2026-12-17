import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchCode } from "../src/tools/search.js";

/**
 * 同一回合（同一轮并行 / 连续多次）发出的 search_code：重复扫同一个目标应当被账本去重——
 * 第二次不重新扫描，直接从先前结果派生并明确说明；不同目标则互不干扰、照常扫描。
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "same-round-dedup-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

fs.mkdirSync(path.join(root, "src"), { recursive: true });
fs.writeFileSync(path.join(root, "src", "a.ts"), "const userId = 1;\nconst summary = 2;\n", "utf8");
fs.writeFileSync(path.join(root, "src", "b.ts"), "const user_id = 3;\n", "utf8");

// 每个用例独立的 ctx（账本按 ctx 隔离，等价于每个 runAgent 一份）
const newCtx = () => ({ root }) as any;

test("同一轮并行发出两个完全相同的搜索：第二个不重新扫描，直接复用并说明", async () => {
  const ctx = newCtx();
  const [a, b] = await Promise.all([searchCode(ctx, "summary"), searchCode(ctx, "summary")]);
  assert.match(a, /a\.ts/);
  assert.match(a, /结果完整/);
  assert.match(b, /已被先前的搜索覆盖/);          // 去重：没有再扫一遍
  assert.match(b, /a\.ts/);                        // 命中内容与第一次一致
  assert.match(b, /不要再换子目录/);
});

test("同一轮并行发出同一标识符的不同写法（userId / user_id）：识别为同一目标并去重", async () => {
  const ctx = newCtx();
  const [a, b] = await Promise.all([searchCode(ctx, "userId"), searchCode(ctx, "user_id")]);
  assert.doesNotMatch(a, /已被先前的搜索覆盖/);   // 先登记的那个照常扫描
  assert.match(b, /已被先前的搜索覆盖/);          // 写法差异已归一化，第二个不重扫
  assert.match(b, /b\.ts/);                        // 两个文件里的写法都命中
});

test("同一回合内连续重复同一请求：第二次直接给子集，命中明细与第一次相同", async () => {
  const ctx = newCtx();
  const first = await searchCode(ctx, "summary");
  const second = await searchCode(ctx, "summary");
  assert.match(second, /已被先前的搜索覆盖/);
  assert.match(second, /a\.ts/);
  assert.doesNotMatch(second, /b\.ts/);            // b.ts 只有 user_id，不含 summary
  assert.match(first, /共 1 处匹配/);              // 明细一致：只有 a.ts 一处
});

test("同一轮并行搜索不同目标：互不误伤，都正常扫描", async () => {
  const ctx = newCtx();
  const [a, b] = await Promise.all([searchCode(ctx, "summary"), searchCode(ctx, "user_id")]);
  assert.doesNotMatch(a, /已被先前的搜索覆盖/);
  assert.doesNotMatch(b, /已被先前的搜索覆盖/);
  assert.match(a, /a\.ts/);
  assert.match(b, /b\.ts/);
});
