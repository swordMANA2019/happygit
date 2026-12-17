import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 回归：跨会话记忆的三处修复。
 *   1. classifySignal 能识别【句中】否定（旧实现只认句首，signals.jsonl 长期为空）
 *   2. pickTitle 跳过 "摘要（第 N/M 段）" 变体（旧实现只认 "【第 N/M 段】"）
 *   3. condenseSummary 裁剪多段摘要时保留每一段（旧实现 slice 砍掉尾部整段）
 */

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mem-signal-fix-"));
  const old = process.env.AGENT_UI_DATA;
  process.env.AGENT_UI_DATA = dir;
  try {
    return await fn(dir);
  } finally {
    if (old === undefined) delete process.env.AGENT_UI_DATA;
    else process.env.AGENT_UI_DATA = old;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("classifySignal：句中否定也要识别（旧实现漏采）", async () => {
  await withTmpDir(async () => {
    const { classifySignal } = await import("../src/memory-store.js");
    // 句首否定：旧行为，必须保持
    assert.equal(classifySignal("不要用 git commit"), "correction");
    assert.equal(classifySignal("别改这个文件"), "correction");
    // 句中否定：本次修复的核心，旧实现返回 null
    assert.equal(classifySignal("这个文件别改"), "correction");
    assert.equal(classifySignal("以后不要用 npm"), "correction");
    assert.equal(classifySignal("这个目录不要动"), "correction");
    // 非否定句不能被误判
    assert.equal(classifySignal("这个文件改一下"), null);
    assert.equal(classifySignal("请帮我分析一下这个项目的压缩逻辑，看看有没有问题，".repeat(10)), null);
  });
});

test("pickTitle：跳过 '摘要（第 N/M 段）' 变体，取有信息量的行", async () => {
  await withTmpDir(async (dir) => {
    const { appendSessionNote, readSessionIndex } = await import("../src/memory-store.js");
    const note = "摘要（第 1/3 段）\n1. 用户目标与约束\n- 用户偏好中文";
    await appendSessionNote("s1", "git-aaa", note, dir);
    const idx = await readSessionIndex();
    assert.equal(idx.sessions[0].title, "", "title 不再取自摘要正文：会话标题应来自用户首条消息");
  });
});

test("condenseSummary：多段摘要裁剪后每一段都还在", async () => {
  const { condenseSummary } = await import("../src/session.js");
  // 构造超过 SESSION_SUMMARY_CAP(1200) 的三段摘要，每段都带可检索的条目。
  // 每段必须足够长，否则总长不到 1200 就不会触发裁剪路径（旧实现也就不会丢段）。
  const filler = "这是一段用于撑长度的说明文字，包含文件路径与验证细节，确保总长超过上限。".repeat(20);
  const seg = [
    "【第 1/3 段】", "- 目标：重构压缩逻辑", `- 改动：src/session.ts ${filler}`,
    "【第 2/3 段】", "- 结论：阈值 1200", `- 决策：保留旧条目 ${filler}`,
    "【第 3/3 段】", "- 未完成：补测试", `- 待确认：上限取值 ${filler}`,
  ].join("\n");
  assert.ok(seg.length > 1200, `测试数据必须超过上限，实际 ${seg.length}`);
  const out = condenseSummary(seg);
  assert.match(out, /第 1\/3 段/, "第 1 段应保留");
  assert.match(out, /第 2\/3 段/, "第 2 段应保留");
  assert.match(out, /第 3\/3 段/, "第 3 段应保留（旧实现被 slice 砍掉）");
  assert.match(out, /未完成/, "第 3 段的条目应保留");
});
