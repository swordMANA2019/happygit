import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 跨会话记忆（memory-store.ts）：全局目录 + 项目隔离 + 证据累积提炼。
 *
 * 测的是"无关 session 不该被注入"这条核心约束，以及提炼机制不会编造偏好：
 *   1. projectKey：有 remote 用 remote（跨路径稳定），没有退化成绝对路径；
 *   2. 信号分类：否定/偏好/短肯定能识别，长任务描述不算偏好；
 *   3. 提炼阈值：单项目、单次会话都不触发（这是"长期使用才提炼"的保证）；
 *   4. 裁剪：超过 500 字符时砍掉置信度最低的；
 *   5. 衰减：久未验证的偏好淡出，pinned 的不衰减；
 *   6. 注入隔离：只注入全局偏好 + 本项目事实，别的项目的事实不出现；
 *   7. 防编造：模型给出的偏好若追溯不到证据、或证据只来自一个项目，直接丢弃。
 */

let tmp = "";
const savedEnv = process.env.AGENT_UI_DATA;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "memstore-"));
  process.env.AGENT_UI_DATA = tmp;   // 让 dataDir() 指向临时目录，不碰真实的 ~/.mini-agent
});

after(async () => {
  if (savedEnv === undefined) delete process.env.AGENT_UI_DATA;
  else process.env.AGENT_UI_DATA = savedEnv;
  await fs.rm(tmp, { recursive: true, force: true });
});

/** 每个用例用独立的子目录，避免互相污染 */
async function freshDir(name: string): Promise<string> {
  const d = path.join(tmp, "data-" + name);
  process.env.AGENT_UI_DATA = d;
  await fs.mkdir(d, { recursive: true });
  return d;
}

test("normalizeRemote：同一仓库的不同写法归一化后相同", async () => {
  const { normalizeRemote } = await import("../src/memory-store.js");
  const forms = [
    "https://github.com/Owner/Repo.git",
    "git@github.com:Owner/Repo.git",
    "ssh://git@github.com/Owner/Repo",
    "https://github.com/owner/repo",
  ];
  const norm = forms.map(normalizeRemote);
  assert.equal(new Set(norm).size, 1, `应归一化成同一个：${JSON.stringify(norm)}`);
  assert.equal(norm[0], "github.com/owner/repo");
});

test("projectKey：无 remote 时按绝对路径，不同目录得到不同 key", async () => {
  await freshDir("key");
  const { projectKey } = await import("../src/memory-store.js");
  const a = path.join(tmp, "proj-a");
  const b = path.join(tmp, "proj-b");
  await fs.mkdir(a, { recursive: true });
  await fs.mkdir(b, { recursive: true });
  const ka = await projectKey(a);
  const kb = await projectKey(b);
  assert.match(ka, /^path-[0-9a-f]{12}$/);
  assert.notEqual(ka, kb);
  // 同一目录重复调用稳定
  assert.equal(ka, await projectKey(a));
});

test("classifySignal：否定/偏好/短肯定能识别，长任务描述不算", async () => {
  await freshDir("classify");
  const { classifySignal } = await import("../src/memory-store.js");
  assert.equal(classifySignal("不要用 git commit"), "correction");
  assert.equal(classifySignal("别改这个文件"), "correction");
  assert.equal(classifySignal("以后都用中文回答"), "preference");
  assert.equal(classifySignal("记住：临时脚本放 .agent/scratch"), "preference");
  assert.equal(classifySignal("好的"), "praise");
  // 长消息是任务描述，不是偏好声明
  assert.equal(classifySignal("请帮我分析一下这个项目的压缩逻辑，看看有没有问题，".repeat(10)), null);
  assert.equal(classifySignal(""), null);
});

test("checkTrigger：单项目、单次会话都不触发提炼", async () => {
  await freshDir("trigger");
  const { appendSignal, checkTrigger } = await import("../src/memory-store.js");
  const now = Date.now();
  // 30 条证据，但全在同一个项目、同一天
  for (let i = 0; i < 30; i++) {
    await appendSignal({ ts: now, kind: "correction", text: `证据 ${i}`, project: "git-aaa" });
  }
  const t = await checkTrigger(now);
  assert.equal(t.ready, false);
  assert.match(t.reason, /只跨了 1 个项目/);
});

test("checkTrigger：跨 2 个项目 + 跨 7 天 + 足够证据才触发", async () => {
  await freshDir("trigger2");
  const { appendSignal, checkTrigger } = await import("../src/memory-store.js");
  const now = Date.now();
  const day = 86_400_000;
  for (let i = 0; i < 12; i++) {
    await appendSignal({ ts: now - 10 * day, kind: "correction", text: `A${i}`, project: "git-aaa" });
  }
  for (let i = 0; i < 12; i++) {
    await appendSignal({ ts: now, kind: "preference", text: `B${i}`, project: "git-bbb" });
  }
  const t = await checkTrigger(now);
  assert.equal(t.ready, true, t.reason);
  assert.equal(t.projects, 2);
});

test("trimToCap：超 500 字符时砍掉置信度最低的", async () => {
  await freshDir("trim");
  const { trimToCap, PROFILE_CAP } = await import("../src/memory-store.js");
  const now = Date.now();
  // 每条 200 字符，三条共 600+，必然超过 500
  const items = [
    { text: "高置信度偏好".repeat(34), evidence: [1, 2, 3], confidence: 0.95, lastSeen: now },
    { text: "中置信度偏好".repeat(34), evidence: [4], confidence: 0.7, lastSeen: now },
    { text: "低置信度偏好".repeat(34), evidence: [5], confidence: 0.55, lastSeen: now },
  ];
  const kept = trimToCap(items, PROFILE_CAP, now);
  const total = kept.reduce((n, i) => n + i.text.length + 3, 0);
  assert.ok(total <= PROFILE_CAP, `裁剪后 ${total} 应 ≤ ${PROFILE_CAP}`);
  assert.ok(kept.length < items.length, `应砍掉至少一条，实际保留 ${kept.length} 条`);
  assert.equal(kept[0].confidence, 0.95, "置信度最高的必须保留");
  assert.ok(!kept.some((i) => i.confidence === 0.55), "置信度最低的应被砍掉");
});

test("decayed：久未验证的偏好淡出，pinned 不衰减", async () => {
  await freshDir("decay");
  const { decayed, CONFIDENCE_FLOOR } = await import("../src/memory-store.js");
  const now = Date.now();
  const day = 86_400_000;
  const fresh = { text: "x", evidence: [1], confidence: 0.9, lastSeen: now };
  const old = { text: "y", evidence: [2], confidence: 0.9, lastSeen: now - 60 * day };
  const pinned = { text: "z", evidence: [3], confidence: 0.9, lastSeen: now - 60 * day, pinned: true };
  assert.ok(decayed(fresh, now) > 0.85);
  assert.ok(decayed(old, now) < CONFIDENCE_FLOOR, `60 天后应低于 ${CONFIDENCE_FLOOR}，实际 ${decayed(old, now)}`);
  assert.equal(decayed(pinned, now), 0.9, "pinned 不衰减");
});

test("loadMemoryBlock：只注入全局偏好 + 本项目事实，别的项目不出现", async () => {
  await freshDir("inject");
  const { writeFacts, loadMemoryBlock, memoryDir, projectKey } = await import("../src/memory-store.js");
  const projA = path.join(tmp, "inject-a");
  const projB = path.join(tmp, "inject-b");
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });

  // 全局偏好
  await fs.mkdir(memoryDir(), { recursive: true });
  await fs.writeFile(path.join(memoryDir(), "profile.md"), [
    "# 用户偏好", "", "- 不要执行 git commit [0.95]", "", "## 手动添加", "", "- 我是左撇子", "",
  ].join("\n"), "utf-8");

  // 两个项目各自的事实
  await writeFacts(await projectKey(projA), "A 项目用 bun 跑测试");
  await writeFacts(await projectKey(projB), "B 项目是 PPT 工具");

  const blockA = await loadMemoryBlock(projA);
  assert.match(blockA, /不要执行 git commit/, "全局偏好应注入");
  assert.match(blockA, /A 项目用 bun 跑测试/, "本项目事实应注入");
  assert.doesNotMatch(blockA, /B 项目是 PPT 工具/, "别的项目事实绝不能注入");
  assert.doesNotMatch(blockA, /我是左撇子/, "手动段不自动注入（由用户自己维护）");
});

test("parseProfileItems：追溯不到证据、或证据只来自一个项目的条目被丢弃", async () => {
  await freshDir("parse");
  const { parseProfileItems } = await import("../src/memory-store.js");
  const now = Date.now();
  const signals = [
    { ts: now, kind: "correction" as const, text: "a", project: "git-aaa", line: 1 },
    { ts: now, kind: "correction" as const, text: "b", project: "git-aaa", line: 2 },
    { ts: now, kind: "preference" as const, text: "c", project: "git-bbb", line: 3 },
  ];
  const modelOutput = [
    "- 不要用 git 改写仓库状态（证据：#1,#3）",   // 跨 2 个项目 → 保留
    "- 只在一个项目里出现的偏好（证据：#1,#2）",   // 单项目 → 丢弃
    "- 编造的偏好（证据：#99）",                   // 行号不存在 → 丢弃
    "- 没有标注证据的偏好",                        // 无证据 → 丢弃
  ].join("\n");
  const items = parseProfileItems(modelOutput, signals, null, now);
  assert.equal(items.length, 1, `只应保留 1 条，实际 ${JSON.stringify(items.map((i) => i.text))}`);
  assert.match(items[0].text, /不要用 git 改写仓库状态/);
  assert.deepEqual(items[0].evidence, [1, 3]);
});

test("recallMemory：默认只检索本项目会话，crossProject 才跨项目", async () => {
  await freshDir("recall");
  const { appendSessionNote, recallMemory } = await import("../src/memory-store.js");
  await appendSessionNote("s-a", "git-aaa", "讨论了压缩阈值 CONTEXT_CHAR_BUDGET 的配置");
  await appendSessionNote("s-b", "git-bbb", "讨论了 PPT 配色方案");

  const mine = await recallMemory("git-aaa", "配色", "sessions", false);
  assert.match(mine, /没有找到/, "别的项目的会话不该被检索到");

  const cross = await recallMemory("git-aaa", "配色", "sessions", true);
  assert.match(cross, /PPT 配色方案/, "crossProject 时应能检索到");

  const hit = await recallMemory("git-aaa", "CONTEXT_CHAR_BUDGET", "sessions", false);
  assert.match(hit, /压缩阈值/, "本项目的会话应能检索到");
});
