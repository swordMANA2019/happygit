import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchCode, isNoiseFile, resetSearchLedger } from "../src/tools/search.js";
import { getFoldTracker, searchKeyOf, SEARCH_OUTPUT_BUDGET } from "../src/tools/util.js";
import { foldOldToolOutputs } from "../src/native/context_manager.js";
import { TOOLS } from "../src/llm.js";

/** 造一个临时仓库：files 个文件（分在 4 个目录），每个文件 perFile 行命中，每行约 width 个字符 */
function mkRepo(files: number, perFile: number, width = 120, word = "needle", filler = false): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "search-big-"));
  for (let i = 0; i < files; i++) {
    const dir = path.join(d, "pkg" + (i % 4));
    fs.mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    for (let l = 0; l < perFile; l++) {
      lines.push(`const v${l} = ${word}(${i}, ${l}); // `.padEnd(width, "x"));
      if (filler) lines.push("// filler line ".padEnd(100, "y"), "// filler line ".padEnd(100, "y")); // 命中行旁边有不命中的行：才有"上下文"可言
    }
    fs.writeFileSync(path.join(dir, `f${i}.ts`), lines.join("\n"));
  }
  return d;
}

const withRepo = async (d: string, fn: (ctx: any) => Promise<void>) => {
  try {
    await fn({ root: d } as any);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
};

test("预算分档：命中少给足上下文；命中多只给定位信息；任何情况下都不超过字符预算", async () => {
  // 少量命中：带上下文（> 标记命中行，前后行也在）
  await withRepo(mkRepo(2, 3, 60, "needle", true), async (ctx) => {
    const out = await searchCode(ctx, "needle");
    assert.match(out, /^> \d+: /m);
    assert.match(out, /^ {2}\d+: \/\/ filler line/m); // 上下文行（不是命中行）
    assert.doesNotMatch(out, /已省略上下文行/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET);
  });
  // 较多命中：每条一行，不带上下文
  await withRepo(mkRepo(30, 1, 150, "needle", true), async (ctx) => {
    const out = await searchCode(ctx, "needle");
    assert.doesNotMatch(out, /^> \d+: /m);
    assert.match(out, /已省略上下文行/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET, `len ${out.length}`);
  });
  // 较多文件、很长的行：退到「每个文件一行（命中数 + 首个命中行）」，仍在预算内
  await withRepo(mkRepo(35, 1, 400), async (ctx) => {
    const out = await searchCode(ctx, "needle", 100);
    assert.match(out, /只列出每个文件的命中数和首个命中行/);
    assert.match(out, /首个 1: const v0/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET, `len ${out.length}`);
  });
  // 100 个文件：连首个命中行也放不下，退到「只列文件和命中数」——100 个文件一个不少，且没有被截断
  await withRepo(mkRepo(100, 1, 400), async (ctx) => {
    const out = await searchCode(ctx, "needle", 100);
    assert.match(out, /只列出每个文件的命中数；/);
    assert.equal((out.match(/📄/g) ?? []).length, 100);
    assert.doesNotMatch(out, /未列出/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET, `len ${out.length}`);
  });
  // 极端：文件名特别长、数量又多——按行截断，但档位说明和"未列出"提示都在，且不超预算
  await withRepo(mkRepo(100, 1, 10), async (ctx) => {
    const longDir = path.join(ctx.root, "d".repeat(60), "e".repeat(60));
    fs.mkdirSync(longDir, { recursive: true });
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(longDir, `${"f".repeat(40)}${i}.ts`), "needle\n");
    const out = await searchCode(ctx, "needle", 100);
    assert.match(out, /受输出长度限制，另有 \d+ 行未列出/);
    assert.match(out, /只列出每个文件的命中数；/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET, `len ${out.length}`);
  });
});

test("每个文件最多显示 5 条，其余计数并指明去 read_file；因此该搜索不算「完整」，不能当覆盖依据", async () => {
  await withRepo(mkRepo(1, 30, 60), async (ctx) => {
    const first = await searchCode(ctx, "needle");
    assert.match(first, /共 30 处匹配/);
    assert.match(first, /仅显示其中 5 条/);
    assert.match(first, /该文件另有 25 处匹配未显示/);
    assert.doesNotMatch(first, /结果完整/);
    const second = await searchCode(ctx, "needle", 40, "pkg0");
    assert.doesNotMatch(second, /已被先前的搜索覆盖/);
  });
});

test("一个嘈杂文件不会挤掉其它文件：每个文件都有机会出现在结果里", async () => {
  const d = mkRepo(1, 50, 60); // pkg0/f0.ts 有 50 处
  fs.mkdirSync(path.join(d, "zother"), { recursive: true });
  fs.writeFileSync(path.join(d, "zother", "small.ts"), "const a = needle;\n");
  await withRepo(d, async (ctx) => {
    const out = await searchCode(ctx, "needle", 10);
    assert.match(out, /zother[\\/]small\.ts/); // 排在后面的小文件仍然显示
    assert.match(out, /共 51 处匹配/);
  });
});

test("摘要里有「命中最多的文件」，查询过宽（>100 处）时给出按顺序的处理步骤", async () => {
  await withRepo(mkRepo(30, 5, 60), async (ctx) => {
    // 150 处
    const out = await searchCode(ctx, "needle");
    assert.match(out, /命中最多的文件：.*f\d+\.ts \(5\)/);
    assert.match(out, /查询过宽（共 150 处）/);
    assert.match(out, /① .*sub_path.*② .*③ /s);
  });
  await withRepo(mkRepo(20, 1, 60), async (ctx) => {
    // 20 处、总数上限 5：被截断，但不算过宽
    const out = await searchCode(ctx, "needle", 5);
    assert.doesNotMatch(out, /查询过宽/);
    assert.match(out, /想看未显示的部分/);
  });
});

test("max_results 被钳制在 100：模型传 5000 也不会让结果失控；非法值回到默认值", async () => {
  await withRepo(mkRepo(150, 1, 80), async (ctx) => {
    const out = await searchCode(ctx, "needle", 5000);
    assert.match(out, /超过上限，已按 100 处理/);
    assert.match(out, /仅显示其中 100 条/);
    assert.ok(out.length <= SEARCH_OUTPUT_BUDGET + 300, `len ${out.length}`);
  });
  await withRepo(mkRepo(3, 1, 60), async (ctx) => {
    assert.match(await searchCode(ctx, "needle", -3), /共 3 处匹配/);
    resetSearchLedger(ctx); // 同一个 ctx 再搜同一关键字会被"已覆盖"逻辑接管，这里要的是重新扫描
    assert.match(await searchCode(ctx, "needle", Number.NaN), /共 3 处匹配/);
  });
});

test("锁文件 / 压缩文件 / 生成文件：不搜内容、说明已跳过；文件名仍能匹配；点名具体文件时照常搜", async () => {
  assert.ok(isNoiseFile("package-lock.json") && isNoiseFile("app.min.js") && isNoiseFile("assets.generated.ts"));
  assert.ok(!isNoiseFile("package.json") && !isNoiseFile("minimal.js") && !isNoiseFile("generated.ts"));

  const d = fs.mkdtempSync(path.join(os.tmpdir(), "search-noise-"));
  fs.writeFileSync(path.join(d, "package-lock.json"), '{ "lodash": "1.0.0" }');
  fs.writeFileSync(path.join(d, "app.min.js"), "var lodash=1;");
  fs.writeFileSync(path.join(d, "real.ts"), 'import lodash from "lodash";\n');
  await withRepo(d, async (ctx) => {
    const out = await searchCode(ctx, "lodash");
    assert.match(out, /共 1 处匹配/);
    assert.match(out, /real\.ts/);
    assert.match(out, /已跳过 2 个锁文件\/压缩文件\/生成文件/);
    assert.doesNotMatch(out, /package-lock\.json:|app\.min\.js:/);
    const byName = await searchCode(ctx, "package-lock"); // 文件名匹配不受影响
    assert.match(byName, /package-lock\.json: \(文件名匹配\)/);
    const explicit = await searchCode(ctx, "lodash", 40, "package-lock.json"); // 点名文件：照常搜
    assert.match(explicit, /共 1 处匹配/);
    assert.match(explicit, /package-lock\.json/);
  });
});

test("折叠后的搜索记录仍带「共 N 处 / 是否完整」，不会让模型忘记搜过什么", async () => {
  await withRepo(mkRepo(3, 2, 60), async (ctx) => {
    await searchCode(ctx, "needle");
    const saved = getFoldTracker(ctx).searchCollectors.get(searchKeyOf("needle", undefined, undefined))!;
    assert.match(saved.collector.formatFolded(saved.query, saved.subPath), /共 6 处匹配（3 个文件，结果完整）/);
  });
  await withRepo(mkRepo(1, 30, 60), async (ctx) => {
    await searchCode(ctx, "needle");
    const saved = getFoldTracker(ctx).searchCollectors.get(searchKeyOf("needle", undefined, undefined))!;
    const folded = saved.collector.formatFolded(saved.query, saved.subPath);
    assert.match(folded, /共 30 处匹配（1 个文件，被截断/);
    assert.match(folded, /\(30 处匹配\)/); // 文件行显示真实总数，不是已保存的 5 条
  });
});

test("search_code 的结果比其它工具输出更早折叠（只保留最近 3 条工具输出的原文）", async () => {
  await withRepo(mkRepo(40, 1, 150), async (ctx) => {
    const out = await searchCode(ctx, "needle");
    assert.ok(out.length >= 1500, `len ${out.length}`);
    const mk = (laterTools: number): any[] => {
      const msgs: any[] = [
        { role: "assistant", content: null, tool_calls: [{ id: "s1", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "needle" }) } }] },
        { role: "tool", tool_call_id: "s1", content: out },
      ];
      for (let i = 0; i < laterTools; i++) {
        msgs.push({ role: "assistant", content: null, tool_calls: [{ id: "x" + i, type: "function", function: { name: "list_files", arguments: "{}" } }] });
        msgs.push({ role: "tool", tool_call_id: "x" + i, content: "ok" });
      }
      return msgs;
    };
    const recent = mk(2); // 搜索结果之后只有 2 条工具输出：保持原样
    foldOldToolOutputs(recent, ctx, 1000);
    assert.equal(recent[1].content, out);
    const older = mk(3); // 之后有 3 条：它不在最近 3 条之内 → 折叠
    foldOldToolOutputs(older, ctx, 1000);
    assert.match(older[1].content, /^\[已折叠搜索记录/);
    assert.match(older[1].content, /共 40 处匹配/);
    assert.ok(older[1].content.length < out.length);
  });
});

test("schema：max_results 说明了上限和每文件上限，search_code 说明了不搜噪音文件", () => {
  const def: any = TOOLS.find((t: any) => t.function.name === "search_code");
  assert.match(def.function.parameters.properties.max_results.description, /上限 100/);
  assert.match(def.function.parameters.properties.max_results.description, /每个文件最多显示 5 条/);
  assert.match(def.function.description, /不搜锁文件、压缩文件、生成文件/);
});
