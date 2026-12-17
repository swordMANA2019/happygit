/**
 * 短会话滚动提炼（无 compactor 摘要时的 sessions 沉淀路径）。
 *
 * 覆盖：
 *   1. 节流：增量没攒够 MIN_CHARS 且未超窗 → 只暂存，不调模型、不写 note
 *   2. 阈值触发：攒够后精炼一次 → note（标题/正文/固定段）+ 暂存清空
 *   3. LLM 失败：固定段照常落盘（检索不断档）、暂存保留待重试、不吞错误日志
 *   4. 固定段合并：同一路径以新条目为准，旧条目保留
 *   5. 脱敏：4 类高置信模式（sk- key、赋值行、Bearer、AWS AKID）
 *   6. 模式切换收尾：首次有 compactor 摘要时，暂存增量原文并入追加、暂存清空
 *
 * LLM 不 mock（项目测试惯例）：走失败路径验证降级语义。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-"));
  const prev = process.env.AGENT_UI_DATA;
  process.env.AGENT_UI_DATA = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.AGENT_UI_DATA;
    else process.env.AGENT_UI_DATA = prev;
  }
}

test("redact：4 类高置信模式替换为占位符，普通文本不动", async () => {
  const { redact } = await import("../src/memory-store.js");
  const out = redact([
    "key 是 sk-abc123DEFghiJKLmnoPQR",
    "OPENAI_API_KEY=sk-xxxx",
    "password='p@ss w0rd'",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5",
    "AWS AKIAIOSFODNN7EXAMPLE",
    "这是普通句子，class Session {}",
  ].join("\n"));
  assert.ok(!out.includes("sk-abc123"), "sk- key 应被脱敏");
  assert.ok(!out.includes("p@ss"), "password 赋值应被脱敏");
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIsInR5"), "Bearer token 应被脱敏");
  assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"), "AWS AKID 应被脱敏");
  assert.match(out, /\[已脱敏\]/g);
  assert.ok(out.includes("class Session {}"), "普通代码不应被误伤");
});

test("mergeLedger：同一路径以新条目为准，旧条目保留，只保留 - 开头行", async () => {
  const { mergeLedger } = await import("../src/memory-store.js");
  const merged = mergeLedger(
    ["- src/a.ts：编辑 2 次（+12/−4 行）", "- src/b.ts：整体写入（共 10 行）", "不是清单行"],
    ["- src/a.ts：编辑 3 次（+20/−5 行）", "- src/c.ts：已删除"],
  );
  assert.deepEqual(merged, [
    "- src/b.ts：整体写入（共 10 行）",
    "- src/a.ts：编辑 3 次（+20/−5 行）",
    "- src/c.ts：已删除",
  ]);
});

test("parseStaged：拆出对话片段/固定段/首段时间戳", async () => {
  const { parseStaged } = await import("../src/memory-store.js");
  const raw = [
    "[2026-01-01T00:00:00.000Z]",
    "用户：修一下 a.ts",
    "助手：已修复",
    "---",
    "[2026-01-01T00:05:00.000Z]",
    "用户：再看看 b.ts",
    "",
    "【本会话改动】",
    "- src/b.ts：整体写入（共 5 行）",
  ].join("\n");
  const s = parseStaged(raw);
  assert.equal(s.chunks.length, 2);
  assert.match(s.chunks[0], /修一下 a\.ts/);
  assert.match(s.chunks[1], /再看看 b\.ts/);
  assert.deepEqual(s.ledger, ["- src/b.ts：整体写入（共 5 行）"]);
  assert.equal(s.firstTs, Date.parse("2026-01-01T00:00:00.000Z"));
});

test("节流：增量不足阈值且未超窗 → 只暂存，不写 note（LLM 失败路径下也不会有 note）", async () => {
  await withTmpDir(async () => {
    const { distillSessionNote, readSessionIndex } = await import("../src/memory-store.js");
    await distillSessionNote("s1", "git-aaa", "test-model", "短增量", [], "/nonexistent-root");
    const sessionsDir = path.join(process.env.AGENT_UI_DATA!, "memory", "sessions");
    const inc = fs.readFileSync(path.join(sessionsDir, "s1.inc"), "utf-8");
    assert.match(inc, /短增量/, "增量应进暂存");
    assert.ok(!fs.existsSync(path.join(sessionsDir, "s1.md")), "未达阈值不应写 note");
    assert.ok(!fs.existsSync(path.join(sessionsDir, "index.json")), "未达阈值不应建索引");
    void readSessionIndex;
  });
});

test("阈值触发后 LLM 失败：固定段照常落盘（可检索），暂存保留待重试", async () => {
  await withTmpDir(async () => {
    // 隔离真实凭据：.env 里的 OPENAI_API_KEY 会被 clientFor 兜底拿去，请求可能意外成功。
    // 强制确定性失败：目录 key 缺失时回退到这里的假 key（→401），baseURL 指向立刻拒绝连接的端口。
    const saved = { key: process.env.OPENAI_API_KEY, base: process.env.OPENAI_BASE_URL };
    process.env.OPENAI_API_KEY = "invalid-key-for-failure-path";
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
    // getSummaryModel() 读内存里的 init.json（本进程启动时从真实 ~/.mini-agent 加载），
    // 里面是用户真实的 summary_model（带厂商 key）——测试必须临时清掉，落到 test-model 才会失败
    const { getInitConfig } = await import("../src/config/config.js");
    const savedSummary = getInitConfig().summary_model;
    getInitConfig().summary_model = "";
    try {
      const { distillSessionNote, parseNote, parseStaged } = await import("../src/memory-store.js");
      // 增量超过 MIN_CHARS(800) 才会走到精炼
      const bigText = "用户：目标 A\n助手：结论 B\n".repeat(60);   // ~1800 字符
      await distillSessionNote("s2", "git-aaa", "test-model", bigText, ["- src/a.ts：编辑 1 次（+1/−1 行）"], "/nonexistent-root");

      const noteFile = path.join(process.env.AGENT_UI_DATA!, "memory", "sessions", "s2.md");
      assert.ok(fs.existsSync(noteFile), "LLM 失败也应写固定段骨架（检索不断档）");
      const note = parseNote(fs.readFileSync(noteFile, "utf-8"));
      assert.ok(!note.body, "LLM 失败时正文应为空");
      assert.deepEqual(note.ledger, ["- src/a.ts：编辑 1 次（+1/−1 行）"], "固定段应由代码写入");

      const staged = parseStaged(fs.readFileSync(noteFile.replace(/\.md$/, ".inc"), "utf-8"));
      assert.ok(staged.chunks.length > 0, "LLM 失败时暂存应保留，下次调度重试");

      const idx = JSON.parse(fs.readFileSync(
        path.join(process.env.AGENT_UI_DATA!, "memory", "sessions", "index.json"), "utf-8"));
      assert.equal(idx.sessions.length, 1, "固定段落盘的同时应建索引");
    } finally {
      getInitConfig().summary_model = savedSummary;
      if (saved.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved.key;
      if (saved.base === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved.base;
    }
  });
});

test("阈值只计对话增量：只有文件清单（ledger）时不调模型，清单并入固定段", async () => {
  await withTmpDir(async () => {
    const { distillSessionNote } = await import("../src/memory-store.js");
    // 清单远超 800 字符，但对话增量为空：不应触发 LLM（test-model 无 key，触发就会走失败分支）
    const files = Array.from({ length: 20 }, (_, i) => `- src/f${i}.ts：编辑 1 次（+10/−10 行）`);
    await distillSessionNote("s4", "git-aaa", "test-model", "", files, "/nonexistent-root");

    const sessionsDir = path.join(process.env.AGENT_UI_DATA!, "memory", "sessions");
    const noteFile = path.join(sessionsDir, "s4.md");
    assert.ok(fs.existsSync(noteFile), "固定段骨架照常落盘（文件改动可检索、不断档）");
    const note = fs.readFileSync(noteFile, "utf-8");
    assert.match(note, /【本会话改动】/, "文件清单应写进固定段");
    assert.match(note, /src\/f19\.ts/, "清单条目应完整");

    // 没有可攒的对话片段：清单并入固定段后暂存应清掉，避免下次调度重复并入同一段清单
    assert.ok(!fs.existsSync(path.join(sessionsDir, "s4.inc")), "暂存应清掉");

    const idx = JSON.parse(fs.readFileSync(path.join(sessionsDir, "index.json"), "utf-8"));
    assert.equal(idx.sessions.length, 1, "固定段落盘的同时应建索引");
  });
});

test("模式切换：首次有 compactor 摘要时，暂存增量并入追加、暂存清空", async () => {
  await withTmpDir(async () => {
    const { memoryWriter } = await import("../src/memory-store.js");
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const dir = process.env.AGENT_UI_DATA!;
    // 回合 1：短会话增量（未达阈值 → 只暂存）
    memoryWriter.schedule("test-model", "/nonexistent-root", "s3", "", "短会话里讨论了 X 问题", []);
    // 回合 2：会话变长触发压缩，compactor 摘要出现 → 切换老路径，收尾并入暂存
    memoryWriter.schedule("test-model", "/nonexistent-root", "s3", "【第 1/1 段】\n1. 用户目标：修 X\n- 结论：Y");
    // schedule 是后台任务：轮询等待落盘
    const file = path.join(dir, "memory", "sessions", "s3.md");
    for (let i = 0; i < 40 && !(fs.existsSync(file) && fs.readFileSync(file, "utf-8").includes("短会话里讨论了")); i++) {
      await sleep(50);
    }
    const text = fs.readFileSync(file, "utf-8");
    assert.match(text, /修 X/, "compactor 摘要段应存在");
    assert.match(text, /短会话里讨论了 X 问题/, "暂存增量应被收尾并入，不丢失");
    assert.ok(!fs.existsSync(file.replace(/\.md$/, ".inc")), "收尾后暂存应清空");
  });
});

test("parseNote：renderNote 的固定结构可逆；占位正文不当作真实内容", async () => {
  const { parseNote } = await import("../src/memory-store.js");
  const raw = ["# 会话标题", "", "正文第一行", "", "【本会话改动】", "- f.ts：整体写入（共 3 行）"].join("\n");
  const n = parseNote(raw);
  assert.equal(n.title, "会话标题");
  assert.equal(n.body, "正文第一行");
  assert.deepEqual(n.ledger, ["- f.ts：整体写入（共 3 行）"]);
  assert.equal(parseNote("# t\n\n（尚未提炼出正文）").body, "", "占位符不算真实正文");
});
