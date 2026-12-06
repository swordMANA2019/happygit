import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 多引擎分层（见 src/type.ts 顶部的说明）：
 *   - 三个引擎目录 native / workflow / backend，彼此不能互相 import；
 *   - 基础设施（src 下除引擎目录以外的所有文件）不能 import 任何引擎；
 *   - 只有顶层编排 session.ts / engine.ts 可以选择并调用引擎；
 *   - type.ts 只放类型，不能有运行时 import。
 * 只做静态扫描，不需要安装 @langchain 等依赖。
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const ENGINES = ["native", "workflow", "backend"] as const;
const ORCHESTRATORS = new Set(["session.ts", "engine.ts"]);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith(".ts") && e.name !== "assets.generated.ts" ? [p] : [];
  });
}

/** 文件里所有相对路径的 import / export-from / 动态 import，解析成 src 内的相对路径（去掉扩展名） */
function localImports(file: string): Array<{ spec: string; target: string; typeOnly: boolean }> {
  const text = fs.readFileSync(file, "utf8");
  const out: Array<{ spec: string; target: string; typeOnly: boolean }> = [];
  const re = /(?:^|\n)\s*(import|export)(\s+type)?\b[^;]*?\bfrom\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)|(?:^|\n)\s*import\s+["'](\.[^"']+)["']/g;
  for (const m of text.matchAll(re)) {
    const spec = m[3] ?? m[4] ?? m[5];
    const abs = path.resolve(path.dirname(file), spec);
    out.push({ spec, target: path.relative(SRC, abs).replace(/\\/g, "/").replace(/\.js$/, ""), typeOnly: !!m[2] });
  }
  return out;
}

const engineOf = (rel: string) => ENGINES.find((e) => rel === e || rel.startsWith(`${e}/`));
const files = walk(SRC).map((f) => ({ file: f, rel: path.relative(SRC, f).replace(/\\/g, "/") }));

test("layout: the three engines live in src/native, src/workflow and src/backend", () => {
  for (const e of ENGINES) assert.ok(fs.statSync(path.join(SRC, e)).isDirectory(), `src/${e} exists`);
  assert.ok(fs.existsSync(path.join(SRC, "native", "agent.ts")), "native engine: src/native/agent.ts");
  assert.ok(fs.existsSync(path.join(SRC, "workflow", "agent.ts")), "workflow engine: src/workflow/agent.ts");
  assert.ok(fs.existsSync(path.join(SRC, "backend", "cursor.ts")), "backend engine: src/backend/cursor.ts");
  assert.ok(!fs.existsSync(path.join(SRC, "agent.ts")), "no top-level agent.ts any more");
  assert.ok(!fs.existsSync(path.join(SRC, "backends")), "old src/backends is gone");
  assert.ok(files.length > 30, "scanner sees the source tree");
});

test("engines do not import each other", () => {
  const bad: string[] = [];
  for (const { file, rel } of files) {
    const mine = engineOf(rel);
    if (!mine) continue;
    for (const imp of localImports(file)) {
      const theirs = engineOf(imp.target);
      if (theirs && theirs !== mine) bad.push(`${rel} -> ${imp.spec} (${mine} must not depend on ${theirs})`);
    }
  }
  assert.deepEqual(bad, []);
});

test("shared infrastructure never imports an engine; only session / engine pick engines", () => {
  const bad: string[] = [];
  for (const { file, rel } of files) {
    if (engineOf(rel) || ORCHESTRATORS.has(rel)) continue;
    for (const imp of localImports(file)) {
      if (engineOf(imp.target)) bad.push(`${rel} -> ${imp.spec}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("the orchestrators really do use the engines (the rule above is not vacuous)", () => {
  const used = new Set<string>();
  for (const { file, rel } of files) {
    if (!ORCHESTRATORS.has(rel)) continue;
    for (const imp of localImports(file)) { const e = engineOf(imp.target); if (e) used.add(e); }
  }
  assert.ok(used.has("native"), "native is wired in");
  assert.ok(used.has("backend"), "backend (cursor) is wired in");
});

test("type.ts (the shared contract) is types only: no runtime imports", () => {
  const types = files.find((f) => f.rel === "type.ts");
  assert.ok(types, "src/type.ts exists");
  const lines = fs.readFileSync(types!.file, "utf8").split(/\r?\n/).filter((l) => /^\s*import\b/.test(l));
  assert.ok(lines.length > 0);
  for (const l of lines) assert.match(l, /^\s*import type\b/, `type-only import: ${l}`);
});

test("the scanner itself detects violations (sanity check on a synthetic example)", () => {
  const tmp = fs.mkdtempSync(path.join(SRC, "..", "arch-"));
  try {
    const f = path.join(tmp, "x.ts");
    fs.writeFileSync(f, 'import { a } from "../src/native/agent.js";\nexport * from "../src/backend/cursor.js";\nconst m = await import("../src/workflow/agent.js");\nimport type { T } from "../src/type.js";\n');
    const got = localImports(f).map((i) => `${i.target}${i.typeOnly ? ":type" : ""}`);
    assert.deepEqual(got, ["native/agent", "backend/cursor", "workflow/agent", "type:type"]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
