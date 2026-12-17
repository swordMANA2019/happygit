import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 三层记忆的分层写入验证。
 *
 * 核心约束（用户明确要求）：
 *   1. profile 走长期证据累积，节奏独立，不被单次会话触发
 *   2. facts / decisions 按 projectKey 隔离，A 项目的事实不能出现在 B 项目
 *   3. sessions 由 index.json 按 projectKey 索引，检索时先查索引
 *
 * 这里不调真实模型（refineProject/refineProfile 需要 LLM），
 * 只验证"写入 + 索引 + 隔离 + 检索"这条链路，模型输出解析由 memory-store.test.ts 覆盖。
 */

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mem-layers-"));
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

test("index.json：appendSessionNote 会按 projectKey 建立索引", async () => {
  await withTmpDir(async (dir) => {
    const { appendSessionNote, readSessionIndex, sessionsOf } = await import("../src/memory-store.js");

    await appendSessionNote("s1", "git-aaa", "重构了压缩逻辑，把 settle 改成后台套用", dir);
    await appendSessionNote("s2", "git-bbb", "修了 ppt_save 的路径问题", dir);

    const idx = await readSessionIndex();
    assert.equal(idx.sessions.length, 2, "两个会话都应进索引");

    const a = await sessionsOf("git-aaa");
    assert.equal(a.length, 1, "按 projectKey 过滤后只剩本项目");
    assert.equal(a[0].id, "s1");
    assert.equal(a[0].title, "", "没有 history 文件时 title 先留空，由主流程落盘后补上");

    const all = await sessionsOf("git-aaa", true);
    assert.equal(all.length, 2, "crossProject 才返回全部");
  });
});

test("index.json：同一 session 多次写入只保留一条索引，updated 会刷新", async () => {
  await withTmpDir(async (dir) => {
    const { appendSessionNote, readSessionIndex } = await import("../src/memory-store.js");

    await appendSessionNote("s1", "git-aaa", "第一次压缩", dir);
    const first = (await readSessionIndex()).sessions[0].updated;

    await new Promise((r) => setTimeout(r, 5));
    await appendSessionNote("s1", "git-aaa", "第二次压缩", dir);

    const idx = await readSessionIndex();
    assert.equal(idx.sessions.length, 1, "同一 session 不应产生两条索引");
    assert.ok(idx.sessions[0].updated >= first, "updated 应被刷新");
    assert.equal(idx.sessions[0].title, "", "title 来自用户首条消息（history 文件），测试里没有就保持空，不被摘要覆盖");
  });
});

test("facts 按 projectKey 隔离：A 项目的事实不会出现在 B 项目", async () => {
  await withTmpDir(async () => {
    const { writeFacts, readFacts, loadMemoryBlock } = await import("../src/memory-store.js");

    await writeFacts("git-aaa", "- 用 bun 跑测试\n- 源码在 src/");
    await writeFacts("git-bbb", "- 用 pytest\n- 源码在 app/");

    assert.match(await readFacts("git-aaa"), /bun/, "A 项目读到自己的事实");
    assert.doesNotMatch(await readFacts("git-aaa"), /pytest/, "A 项目读不到 B 项目的事实");

    // loadMemoryBlock 走真实 projectKey，这里只验证它不会把别的项目 facts 拼进来
    const blockA = await loadMemoryBlock("/tmp/definitely-not-a-git-repo-a");
    assert.doesNotMatch(blockA, /pytest/, "注入块里不能出现别的项目的事实");
  });
});

test("decisions 按 projectKey 隔离，且追加不重复", async () => {
  await withTmpDir(async () => {
    const { appendDecision, readDecisions } = await import("../src/memory-store.js");

    await appendDecision("git-aaa", "不要用 git commit");
    await appendDecision("git-bbb", "不要用 npm");

    const a = await readDecisions("git-aaa");
    assert.match(a, /git commit/);
    assert.doesNotMatch(a, /npm/, "A 项目的决策里不能有 B 项目的");

    await appendDecision("git-aaa", "改用 pnpm");
    const a2 = await readDecisions("git-aaa");
    assert.match(a2, /pnpm/, "新决策应追加");
    assert.match(a2, /git commit/, "旧决策应保留");
  });
});

test("recallMemory 走 index.json：默认只命中本项目会话", async () => {
  await withTmpDir(async () => {
    const { appendSessionNote, recallMemory } = await import("../src/memory-store.js");

    await appendSessionNote("s1", "git-aaa", "讨论了压缩阈值 CONTEXT_CHAR_BUDGET 的取值");
    await appendSessionNote("s2", "git-bbb", "讨论了压缩阈值 CONTEXT_CHAR_BUDGET 的取值");

    const mine = await recallMemory("git-aaa", "CONTEXT_CHAR_BUDGET", "sessions");
    assert.match(mine, /s1/, "应命中本项目的会话");
    assert.doesNotMatch(mine, /s2/, "默认不命中别的项目的会话");

    const cross = await recallMemory("git-aaa", "CONTEXT_CHAR_BUDGET", "sessions", true);
    assert.match(cross, /s1/);
    assert.match(cross, /s2/, "crossProject 才跨项目");
  });
});

test("recallMemory：索引里没有的会话不会被读到（索引是唯一入口）", async () => {
  await withTmpDir(async (dir) => {
    const { recallMemory } = await import("../src/memory-store.js");

    // 手工放一个 .md 但不写索引：模拟"索引与文件不一致"
    const sessions = path.join(dir, "sessions");
    await fs.mkdir(sessions, { recursive: true });
    await fs.writeFile(path.join(sessions, "orphan.md"), "<!-- project: git-aaa -->\n\n孤儿会话内容 UNIQUE_TOKEN\n", "utf-8");

    const r = await recallMemory("git-aaa", "UNIQUE_TOKEN", "sessions");
    assert.match(r, /没有找到/, "没有索引条目的文件不应被检索到");
  });
});

test("memoryWriter.schedule：没有摘要时不写 sessions，但 facts/profile 层仍会尝试", async () => {
  await withTmpDir(async (dir) => {
    const { memoryWriter } = await import("../src/memory-store.js");

    // 不传 summary：sessions 层应跳过
    memoryWriter.schedule("test-model", dir, "sess-x", "");
    await new Promise((r) => setTimeout(r, 50));

    const sessions = path.join(dir, "sessions");
    const exists = await fs.access(sessions).then(() => true).catch(() => false);
    assert.equal(exists, false, "没有摘要就不该创建 sessions 目录");
  });
});

test("memoryWriter.schedule：有摘要时后台写入 sessions 并进索引", async () => {
  await withTmpDir(async (dir) => {
    const { memoryWriter, readSessionIndex } = await import("../src/memory-store.js");

    // 新设计：会话标题来自用户首条消息（saveConversation 每回合先落 .agent/conversations/<id>.json，
    // schedule 后跑）。测试里按真实落盘路径模拟这个前置文件，验证 title 取的是用户输入而不是摘要正文。
    await fs.mkdir(path.join(dir, ".agent", "conversations"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".agent", "conversations", "sess-y.json"),
      JSON.stringify({ messages: [
        { role: "user", content: "帮我实现三层记忆结构" },
        { role: "assistant", content: "本次会话把记忆改成了三层结构" },
      ] }),
      "utf-8",
    );

    memoryWriter.schedule("test-model", dir, "sess-y", "本次会话把记忆改成了三层结构");
    // 后台任务：轮询等它落盘
    let idx = await readSessionIndex();
    for (let i = 0; i < 40 && idx.sessions.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
      idx = await readSessionIndex();
    }

    assert.equal(idx.sessions.length, 1, "摘要应被沉淀成一条会话索引");
    assert.equal(idx.sessions[0].id, "sess-y");
    assert.match(idx.sessions[0].title, /三层记忆结构/, "title 应取用户首条消息");
    const md = await fs.readFile(path.join(dir, "memory", "sessions", "sess-y.md"), "utf-8");
    assert.match(md, /把记忆改成了三层结构/, "摘要正文应写进会话沉淀文件");
  });
});

test("memoryWriter.schedule：同一层不会并发重复启动", async () => {
  await withTmpDir(async (dir) => {
    const { memoryWriter } = await import("../src/memory-store.js");

    // 连续调度两次，sessions 层应只跑一次（_running 去重）
    memoryWriter.schedule("test-model", dir, "sess-z", "第一次");
    memoryWriter.schedule("test-model", dir, "sess-z", "第二次");
    await new Promise((r) => setTimeout(r, 80));

    const { readSessionIndex } = await import("../src/memory-store.js");
    const idx = await readSessionIndex();
    assert.ok(idx.sessions.length <= 1, "同一 session 不应因并发产生多条索引");
  });
});

test("firstUserTitle 回退：共享 conversation.json 属于别的会话时不应张冠李戴", async () => {
  await withTmpDir(async (dir) => {
    const { appendSessionNote, readSessionIndex } = await import("../src/memory-store.js");

    // 本会话没有专属历史文件，但共享 conversation.json 里存着【另一个会话】的内容：
    // 旧实现直接读它，把别人的首条提问写成本会话标题（title 进索引后不再改写，错位无法自愈）。
    await fs.mkdir(path.join(dir, ".agent"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".agent", "conversation.json"),
      JSON.stringify({ sessionId: "sess-other", messages: [
        { role: "user", content: "这是另一个会话的提问，不是本会话的" },
      ] }),
      "utf-8",
    );
    await appendSessionNote("sess-y", "git-aaa", "本会话的摘要内容", dir);

    const idx = await readSessionIndex();
    const hit = idx.sessions.find((s) => s.id === "sess-y");
    assert.ok(hit, "会话应进索引");
    assert.equal(hit!.title, "", "共享文件属于其他会话，不能拿它的首条消息当标题");
  });
});

test("appendSessionNote：旧文件缺标题行时补 # 标题（两条路径格式统一）", async () => {
  await withTmpDir(async (dir) => {
    const { appendSessionNote } = await import("../src/memory-store.js");

    // 模拟旧版本产生的文件：只有 project 注释 + 时间戳段，没有 "# 标题" 行
    const file = path.join(dir, "memory", "sessions", "sess-t.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "<!-- project: git-aaa -->\n\n## 2026-12-17 12:41\n旧的沉淀内容\n", "utf-8");

    // 会话专属历史里有用户首条消息（title 来源）
    await fs.mkdir(path.join(dir, ".agent", "conversations"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".agent", "conversations", "sess-t.json"),
      JSON.stringify({ sessionId: "sess-t", messages: [{ role: "user", content: "修复图标的自污染问题" }] }),
      "utf-8",
    );

    await appendSessionNote("sess-t", "git-aaa", "新的沉淀内容", dir);
    const text = await fs.readFile(file, "utf-8");
    assert.match(text, /^<!-- project: git-aaa -->\n# 修复图标的自污染问题\n/, "补写标题行");
    assert.match(text, /旧的沉淀内容/, "旧内容不丢");
    assert.match(text, /新的沉淀内容/, "新追加照常");
  });
});
