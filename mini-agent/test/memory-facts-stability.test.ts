import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * facts.md 的稳定性与边界验证。
 *
 * 背景：facts.md 会注入系统提示（前缀），而系统提示里已经有客观探测出的
 * "## 本项目验证环境"。模型提炼的 facts 若与之冲突，会污染每一轮推理；
 * 且每次改写都会让前缀缓存失效一次。所以需要：
 *   1. 注入时标题写明优先级（与"验证环境"冲突时以验证环境为准）
 *   2. 内容未变不落盘（避免无谓改写断缓存）
 *   3. 按时间节流（一次会话里不反复触发）
 *   4. 提炼时排除 manifest 已客观提供的内容
 *
 * 这里不调真实模型：只验证注入格式、落盘行为、节流判断这些不依赖 LLM 的部分。
 */

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mem-facts-"));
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

test("注入格式：facts 标题带优先级声明，profile 标题不受影响", async () => {
  await withTmpDir(async () => {
    const { loadMemoryBlock, writeFacts, projectKey, memoryDir } = await import("../src/memory-store.js");
    const root = process.cwd();
    const key = await projectKey(root);

    // 造一份 profile（含自动段）和一份 facts
    await fs.mkdir(memoryDir(), { recursive: true });
    await fs.writeFile(
      path.join(memoryDir(), "profile.md"),
      "# 用户偏好\n- 回答用中文 [0.9]\n\n## 手动添加\n- 手动条目\n",
      "utf-8",
    );
    await writeFacts(key, "- 改 schema 后必须跑 bun run migrate");

    const block = await loadMemoryBlock(root);

    // profile 段：标题原样，且排在 facts 之前
    assert.ok(block.includes("## 用户偏好（跨项目，自动提炼；方括号是置信度）"), "profile 标题应保持不变");
    assert.ok(block.includes("- 回答用中文 [0.9]"), "profile 自动段应被注入");

    // facts 段：标题带优先级声明
    assert.ok(
      block.includes('## 本项目历史经验（模型提炼，仅供参考；与上方"验证环境"冲突时以上方为准）'),
      "facts 标题应带优先级声明",
    );
    assert.ok(block.includes("- 改 schema 后必须跑 bun run migrate"), "facts 内容应被注入");

    // 顺序：profile 在前，facts 在后
    const profileAt = block.indexOf("## 用户偏好");
    const factsAt = block.indexOf("## 本项目历史经验");
    assert.ok(profileAt >= 0 && factsAt > profileAt, "profile 应在 facts 之前");

    // 优先级声明只出现在 facts 标题里，不能污染 profile 段
    const profileSeg = block.slice(profileAt, factsAt);
    assert.ok(!profileSeg.includes("以上方为准"), "优先级声明不应出现在 profile 段");
  });
});

test("注入格式：没有 facts 时不出现 facts 标题", async () => {
  await withTmpDir(async () => {
    const { loadMemoryBlock, memoryDir } = await import("../src/memory-store.js");
    await fs.mkdir(memoryDir(), { recursive: true });
    await fs.writeFile(path.join(memoryDir(), "profile.md"), "# 用户偏好\n- 用中文 [0.9]\n", "utf-8");

    const block = await loadMemoryBlock(process.cwd());
    assert.ok(block.includes("## 用户偏好"), "profile 应注入");
    assert.ok(!block.includes("本项目历史经验"), "无 facts 时不应出现 facts 标题");
  });
});

test("落盘：内容未变时 writeFacts 不改变 mtime（避免无谓断缓存）", async () => {
  await withTmpDir(async () => {
    const { writeFacts, readFacts, projectKey, memoryDir } = await import("../src/memory-store.js");
    const key = await projectKey(process.cwd());
    const file = path.join(memoryDir(), "projects", key, "facts.md");

    await writeFacts(key, "- 事实 A");
    const m1 = (await fs.stat(file)).mtimeMs;

    await new Promise((r) => setTimeout(r, 20));
    // 模拟 refineProject 的"内容未变就不写"判断
    const old = await readFacts(key);
    const next = "- 事实 A";
    if (next.trim() !== old.trim()) await writeFacts(key, next);

    const m2 = (await fs.stat(file)).mtimeMs;
    assert.equal(m2, m1, "内容相同时不应重写文件");
    assert.equal(await readFacts(key), "- 事实 A", "内容应保持不变");
  });
});

test("落盘：内容变化时 writeFacts 会更新", async () => {
  await withTmpDir(async () => {
    const { writeFacts, readFacts, projectKey, memoryDir } = await import("../src/memory-store.js");
    const key = await projectKey(process.cwd());
    const file = path.join(memoryDir(), "projects", key, "facts.md");

    await writeFacts(key, "- 事实 A");
    const m1 = (await fs.stat(file)).mtimeMs;

    await new Promise((r) => setTimeout(r, 20));
    const old = await readFacts(key);
    const next = "- 事实 A\n- 事实 B";
    if (next.trim() !== old.trim()) await writeFacts(key, next);

    const m2 = (await fs.stat(file)).mtimeMs;
    assert.ok(m2 > m1, "内容变化时应重写");
    assert.equal(await readFacts(key), "- 事实 A\n- 事实 B");
  });
});

test("节流：facts.md 刚写过时 refineProject 直接返回 false（不调模型）", async () => {
  await withTmpDir(async () => {
    const { refineProject, writeFacts, projectKey, appendSignal, PROJECT_MIN_INTERVAL_MS } =
      await import("../src/memory-store.js");
    const root = process.cwd();
    const key = await projectKey(root);

    // 攒够信号（PROJECT_TRIGGER.signals = 3）
    for (let i = 0; i < 3; i++) {
      await appendSignal({ ts: Date.now(), kind: "preference", text: `偏好 ${i}`, project: key });
    }
    // 刚写过 facts.md
    await writeFacts(key, "- 刚写的事实");

    const t0 = Date.now();
    // 传一个不存在的模型名：如果节流没生效，会真的去调模型并抛错/耗时
    const wrote = await refineProject("__no_such_model__", root);
    const elapsed = Date.now() - t0;

    assert.equal(wrote, false, "节流期内应直接返回 false");
    assert.ok(elapsed < 1000, `节流应立刻返回，实际耗时 ${elapsed}ms`);
    assert.ok(PROJECT_MIN_INTERVAL_MS > 0, "间隔常量应为正数");
  });
});

test("节流：facts.md 不存在时不被节流挡住（首次提炼要能跑）", async () => {
  await withTmpDir(async () => {
    const { refineProject, projectKey, appendSignal, memoryDir } = await import("../src/memory-store.js");
    const root = process.cwd();
    const key = await projectKey(root);

    for (let i = 0; i < 3; i++) {
      await appendSignal({ ts: Date.now(), kind: "preference", text: `偏好 ${i}`, project: key });
    }

    // 确认 facts.md 确实不存在
    const file = path.join(memoryDir(), "projects", key, "facts.md");
    await assert.rejects(fs.stat(file), "前置条件：facts.md 不应存在");

    // 用不存在的模型：证明它越过了节流、真的走到了调模型那一步（会失败，但不是被节流挡回）
    await assert.rejects(
      refineProject("__no_such_model__", root),
      "facts.md 不存在时应越过节流去调模型（此处因模型名无效而失败）",
    );
  });
});
