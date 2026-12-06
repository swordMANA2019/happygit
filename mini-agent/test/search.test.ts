import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchCode, resetSearchLedger, parseQuery } from "../src/tools/search.js";
import { TOOLS } from "../src/llm.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-test-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (rel: string, content: string) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
};

put("src/a.ts", "export function summary() {}\nconst userId = 1;\n");
put("src/b.ts", "// summarize the report\nconst user_id = 2;\n");
put("docs/c.md", "Summary of the design\nuser-id is a string\n");
put("lib/d.ts", "const USER_ID = 3;\nconst x = 1;\n");

// 每个用例用独立的 ctx（账本按 ctx 隔离，等价于每个 runAgent 一份）
const newCtx = () => ({ root }) as any;

test("标识符写法差异视为同一个词：userId / user_id / user-id / USER_ID 一次命中", async () => {
  const out = await searchCode(newCtx(), "user_id");
  for (const f of ["a.ts", "b.ts", "c.md", "d.ts"]) assert.match(out, new RegExp(f.replace(".", "\\.")));
  assert.match(out, /共 4 处匹配/);
  assert.match(out, /结果完整/);
});

test("parseQuery：多词标识符展开，单词和带标点的保持字面量", () => {
  assert.equal(parseQuery("userId").key, "user_id");
  assert.equal(parseQuery("user-id").key, "user_id");
  assert.equal(parseQuery("parseHTMLString").key, "parse_html_string");
  assert.equal(parseQuery("userId").plain, false);
  assert.equal(parseQuery("summary").plain, true);
  assert.equal(parseQuery("a.b").plain, true);
  assert.equal(parseQuery("变体词根").plain, true);
  assert.ok(parseQuery("a.b").re.test("a.b"));
  assert.ok(!parseQuery("a.b").re.test("axb"));
});

test("queries：多个备选关键字一次搜完，并分别给出命中数", async () => {
  const out = await searchCode(newCtx(), "summary", 40, undefined, ["design", "nonexistentword"]);
  assert.match(out, /各关键字命中：summary \d+ ／ design 1 ／ nonexistentword 0/);
  assert.match(out, /c\.md/);
});

test("词根：搜 summar 同时命中 summary 和 summarize", async () => {
  const out = await searchCode(newCtx(), "summar");
  assert.match(out, /a\.ts/);
  assert.match(out, /b\.ts/);
  assert.match(out, /c\.md/);
});

test("问题1：根目录搜索完整后，再用 sub_path 搜同一关键字 → 不重新扫描，直接给子集并明确说明", async () => {
  const ctx = newCtx();
  const first = await searchCode(ctx, "summary");
  assert.match(first, /结果完整/);
  const second = await searchCode(ctx, "summary", 40, "src");
  assert.match(second, /已被先前的搜索覆盖/);
  assert.match(second, /a\.ts/);
  assert.doesNotMatch(second, /c\.md/);          // 只给 src 下的子集
  assert.match(second, /不要再换子目录/);
});

test("问题1（并行）：同一轮并行发出 根目录 + 子目录 两个搜索，第二个等第一个并复用结果", async () => {
  const ctx = newCtx();
  const [a, b] = await Promise.all([searchCode(ctx, "summary"), searchCode(ctx, "summary", 40, "docs")]);
  assert.match(a, /结果完整/);
  assert.match(b, /已被先前的搜索覆盖/);
  assert.match(b, /c\.md/);
  assert.doesNotMatch(b, /a\.ts/);
});

test("更具体的关键字（原关键字的超串）也被覆盖：summar 完整搜过后，再搜 summary", async () => {
  const ctx = newCtx();
  await searchCode(ctx, "summar");
  const out = await searchCode(ctx, "summary");
  assert.match(out, /已被先前的搜索覆盖/);
  assert.match(out, /a\.ts/);
  assert.match(out, /c\.md/);
  assert.doesNotMatch(out, /b\.ts/);              // summarize 不含 summary
});

test("覆盖的子集里没有命中：明确告知而不是再扫一遍", async () => {
  const ctx = newCtx();
  await searchCode(ctx, "summary");
  const out = await searchCode(ctx, "summary", 40, "lib");
  assert.match(out, /已被先前的搜索覆盖/);
  assert.match(out, /没有符合本次条件的匹配/);
});

test("不被覆盖的请求照常扫描：更大的范围 / 不相干的关键字 / 标识符展开与纯字面量不混用", async () => {
  const ctx = newCtx();
  await searchCode(ctx, "summary", 40, "src");
  const wider = await searchCode(ctx, "summary");           // 范围更大
  assert.doesNotMatch(wider, /已被先前的搜索覆盖/);
  assert.match(wider, /c\.md/);
  const other = await searchCode(ctx, "design", 40, "docs");
  assert.doesNotMatch(other, /已被先前的搜索覆盖/);
  await searchCode(ctx, "id");                              // 纯字面量 id
  const ident = await searchCode(ctx, "user_id", 40, "src"); // 标识符展开，不能用"包含"推导
  assert.doesNotMatch(ident, /已被先前的搜索覆盖/);
});

test("被截断的搜索不能当作覆盖依据；并且给出总数和命中分布", async () => {
  const many = fs.mkdtempSync(path.join(os.tmpdir(), "search-many-"));
  try {
    for (let i = 0; i < 6; i++) {
      fs.mkdirSync(path.join(many, "alpha"), { recursive: true });
      fs.mkdirSync(path.join(many, "beta"), { recursive: true });
      fs.writeFileSync(path.join(many, "alpha", `f${i}.ts`), "needle\nneedle\n");
      fs.writeFileSync(path.join(many, "beta", `g${i}.ts`), "needle\n");
    }
    const ctx = { root: many } as any;
    const first = await searchCode(ctx, "needle", 5);
    assert.match(first, /共 18 处匹配/);                       // 12 + 6：超出上限后继续计数
    assert.match(first, /仅显示其中 5 条/);
    assert.match(first, /命中分布：alpha \(12\), beta \(6\)/);
    const again = await searchCode(ctx, "needle", 5, "beta");
    assert.doesNotMatch(again, /已被先前的搜索覆盖/);          // 第一次没搜完，不能当依据
    assert.match(again, /共 6 处匹配/);
  } finally {
    fs.rmSync(many, { recursive: true, force: true });
  }
});

test("文件被改动之后（账本被重置），重新搜索看到的是最新内容", async () => {
  const ctx = newCtx();
  put("tmp/e.ts", "const marker = 1;\n");
  const before = await searchCode(ctx, "newmarkerword");
  assert.match(before, /未找到匹配/);
  put("tmp/e.ts", "const newmarkerword = 1;\n");
  resetSearchLedger(ctx);                                    // agent.ts 在写文件/跑命令的工具之前调用
  const after = await searchCode(ctx, "newmarkerword");
  assert.match(after, /e\.ts/);
  fs.rmSync(path.join(root, "tmp"), { recursive: true, force: true });
});

test("无命中时的提示：不要再换写法重试", async () => {
  const out = await searchCode(newCtx(), "zzzzqqqq");
  assert.match(out, /未找到匹配/);
  assert.match(out, /不必再换写法重试/);
});

test("同一词根的不同词形：提示改搜词根", async () => {
  const ctx = newCtx();
  await searchCode(ctx, "summary");
  const out = await searchCode(ctx, "summarize");
  assert.match(out, /同一词根的不同词形/);
  assert.match(out, /summar/);
});

test("搜索次数提示：沿线索追踪要搜好几个不同目标——第 8 次才温和提醒，第 12 次才强提醒", async () => {
  const ctx = newCtx();
  const outs: string[] = [];
  for (let i = 0; i < 12; i++) outs.push(await searchCode(ctx, `kw${i}x`));
  for (const i of [0, 3, 6]) assert.doesNotMatch(outs[i], /\[提示\] 本轮/, `第 ${i + 1} 次不该提醒`);   // 旧版在第 4 次就开始提醒
  assert.match(outs[7], /本轮已调用 search_code 8 次/);
  assert.match(outs[7], /顺着线索在追踪不同的目标，可以继续/);
  assert.match(outs[11], /第 12 次 search_code/);
});

test("越界 / 不存在的子路径 仍然报错", async () => {
  assert.match(await searchCode(newCtx(), "x", 40, ".."), /非法搜索路径/);
  assert.match(await searchCode(newCtx(), "x", 40, "no-such-dir"), /路径不存在/);
  assert.equal(await searchCode(newCtx(), ""), "query 不能为空");
});

test("schema：queries / sub_path / query 的说明引导模型把同一目标一次搜完；不同目标允许并行", () => {
  const def: any = TOOLS.find((t: any) => t.function.name === "search_code");
  const props = def.function.parameters.properties;
  assert.equal(props.queries.type, "array");
  assert.equal(props.queries.items.type, "string");
  assert.deepEqual(def.function.parameters.required, ["query"]);
  assert.match(props.sub_path.description, /默认不要传/);
  assert.match(props.query.description, /词根/);
  assert.doesNotMatch(JSON.stringify(def), /可在同一轮并行调用多次/);
  assert.match(def.function.description, /同一目标的多个候选放进 queries 一次搜完/);
  assert.match(def.function.description, /不同目标可以在同一轮并行发出多个 search_code/);
  assert.doesNotMatch(def.function.description, /不要并行发多个 search_code/);
});
