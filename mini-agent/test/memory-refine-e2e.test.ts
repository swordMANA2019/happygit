import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * refineProject 的端到端回归：模型输出格式与合并行为。
 *
 * 背景（真实数据暴露的两个缺陷）：
 *   1. sectionOf 只认 "FACTS:" 严格格式。模型实际最常输出 "**FACTS:**"（markdown 粗体），
 *      旧实现返回空字符串 → 整次提炼静默丢弃，facts.md 一个字都不写，且无日志无报错。
 *   2. writeFacts 是纯覆盖写入。prompt 里虽然要求模型"输出合并后的完整列表"，
 *      但模型经常只给本次新提炼的几条 → 旧事实被永久覆盖丢失。
 *
 * 这里用本地 HTTP 桩服务冒充 OpenAI 接口，让 refineProject 走完整真实路径
 * （读信号 → 调模型 → 解析 → 落盘），不依赖真实 LLM。
 */

/**
 * 全局共享的桩服务：所有用例复用同一个端口。
 *
 * 为什么不能每个用例起一个：llm.ts 的 `client` 是模块级常量，在首次 import 时
 * 就把 baseURL 固化了，而 memory-store 内部是静态 `import("./llm.js")`，
 * 无法通过 query 参数强制重新加载。所以让端口固定、只切换返回内容。
 */
let currentOutputs: string[] = [];
let currentRound = 0;
let stubServer: http.Server | null = null;
let stubBaseURL = "";

async function ensureStub(): Promise<string> {
  if (stubServer) return stubBaseURL;
  stubServer = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = currentOutputs[Math.min(currentRound, currentOutputs.length - 1)] ?? "";
      currentRound++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "stub", object: "chat.completion", created: Date.now(), model: "stub",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((r) => stubServer!.listen(0, "127.0.0.1", r));
  const port = (stubServer.address() as { port: number }).port;
  stubBaseURL = `http://127.0.0.1:${port}/v1`;
  return stubBaseURL;
}

/**
 * 隔离环境：临时 AGENT_UI_DATA + 指向共享桩服务的 LLM 配置。
 * 每个用例开始时重置桩服务的返回序列。
 */
async function withStubEnv<T>(outputs: string[], fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mem-e2e-"));
  const baseURL = await ensureStub();
  currentOutputs = outputs;
  currentRound = 0;
  const saved = {
    data: process.env.AGENT_UI_DATA,
    key: process.env.OPENAI_API_KEY,
    base: process.env.OPENAI_BASE_URL,
  };
  process.env.AGENT_UI_DATA = dir;
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = baseURL;
  try {
    return await fn(dir);
  } finally {
    if (saved.data === undefined) delete process.env.AGENT_UI_DATA; else process.env.AGENT_UI_DATA = saved.data;
    if (saved.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved.key;
    if (saved.base === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved.base;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** 重新加载 memory-store，确保读到当前 AGENT_UI_DATA（llm 的 client 复用共享端口，无需重载） */
let moduleEpoch = 0;

async function freshStore(): Promise<typeof import("../src/memory-store.js")> {
  moduleEpoch++;
  return import(`../src/memory-store.js?e2e=${moduleEpoch}`);
}

after(() => { stubServer?.close(); });

/** 攒够 3 条本项目信号（PROJECT_TRIGGER.signals） */
async function seedSignals(key: string): Promise<void> {
  const { appendSignal } = await freshStore();
  for (let i = 0; i < 3; i++) {
    await appendSignal({ ts: Date.now(), kind: "preference", text: `偏好 ${i}`, project: key });
  }
}

test("解析：模型输出 **FACTS:** 粗体格式时，事实必须真的落盘", async () => {
  await withStubEnv(
    ["**FACTS:**\n- 本项目用 bun 跑测试\n- 不要改 dist\n\n**DECISIONS:**\n- 不用 webpack"],
    async () => {
      const { refineProject, projectKey, readFacts, readDecisions } = await freshStore();
      const root = process.cwd();
      const key = await projectKey(root);
      await seedSignals(key);

      const wrote = await refineProject("stub-model", root);
      const facts = await readFacts(key);
      const decisions = await readDecisions(key);

      assert.equal(wrote, true, "粗体格式下应判定为写入了内容");
      assert.match(facts, /本项目用 bun 跑测试/, "第一条事实应落盘");
      assert.match(facts, /不要改 dist/, "第二条事实应落盘（旧实现会整段丢弃）");
      assert.match(decisions, /不用 webpack/, "决策应落盘");
    },
  );
});

test("解析：正文含行首大写词+冒号时不提前截断后续条目", async () => {
  // 旧实现的前瞻是 (?=\n[A-Z]+:|$)：正文里出现【行首】的 "NOTE:" / "API:" 就会被当成
  // 下一个段落头，导致它之后的条目全部静默丢失。这里必须让大写词出现在行首才能暴露。
  await withStubEnv(
    ["FACTS:\n- 事实一\nNOTE: 这条是说明，不是段落头\n- 不要改 dist\n\nDECISIONS:\n- 用 bun"],
    async () => {
      const { refineProject, projectKey, readFacts } = await freshStore();
      const root = process.cwd();
      const key = await projectKey(root);
      await seedSignals(key);

      await refineProject("stub-model", root);
      const facts = await readFacts(key);

      assert.match(facts, /事实一/);
      assert.match(facts, /不要改 dist/, "行首 NOTE: 之后的条目不能被截断丢掉");
    },
  );
});

test("合并：模型只输出新条目时，旧事实不能被覆盖丢失", async () => {
  await withStubEnv(
    ["FACTS:\n- 事实A\n- 事实B", "FACTS:\n- 事实C"],
    async (dir) => {
      const { refineProject, projectKey, readFacts, PROJECT_MIN_INTERVAL_MS } = await freshStore();
      const root = process.cwd();
      const key = await projectKey(root);
      await seedSignals(key);

      // 第 1 轮：写入 A、B
      await refineProject("stub-model", root);
      const after1 = await readFacts(key);
      assert.match(after1, /事实A/);
      assert.match(after1, /事实B/);

      // 绕过 30 分钟节流：把 facts.md 的 mtime 改到很久以前
      const factsFile = path.join(dir, "memory", "projects", key, "facts.md");
      const old = new Date(Date.now() - PROJECT_MIN_INTERVAL_MS - 60_000);
      await fs.utimes(factsFile, old, old);

      // 第 2 轮：模型偷懒，只给新条目
      await refineProject("stub-model", root);
      const after2 = await readFacts(key);

      assert.match(after2, /事实A/, "旧事实 A 不能被覆盖丢失");
      assert.match(after2, /事实B/, "旧事实 B 不能被覆盖丢失");
      assert.match(after2, /事实C/, "新事实 C 应加入");
    },
  );
});
