import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchCode, parseRegexQuery } from "../src/tools/search.js";
import { listFiles } from "../src/tools/fs.js";
import { dispatchTool } from "../src/tools/dispatch.js";
import { makeIncludeMatcher, includePatterns } from "../src/tools/glob.js";
import { enclosingSymbol, outlineOf } from "../src/tools/outline.js";
import { searchOptTag, searchKeyOf } from "../src/tools/util.js";
import { TOOLS, buildSystemPrompt } from "../src/llm.js";

/** 前端排障场景：HTML id → JS 处理函数 → CSS 选择器 → 服务端路由 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-trace-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const put = (rel: string, content: string) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
};

put("web/index.html", '<div id="app">\n  <button id="sendBtn">发送</button>\n  <ul id="msgList"></ul>\n</div>\n');
put("web/app.js",
  "const el = (id) => document.getElementById(id);\n" +
  "function wire() {\n" +
  "  el('sendBtn').addEventListener('click', () => {\n" +
  "    fetch('/api/send', { method: 'POST' });\n" +
  "  });\n" +
  "}\n" +
  "class View {\n" +
  "  render(list) {\n" +
  "    list.forEach((m) => {\n" +
  "      el('msgList').append(m);\n" +
  "    });\n" +
  "  }\n" +
  "}\n");
put("web/style.css", ".toolbar {\n  display: flex;\n}\n#sendBtn {\n  color: red;\n}\n@media (max-width: 600px) {\n  #sendBtn {\n    color: blue;\n  }\n}\n");
put("server/main.ts", "export function start() {\n  app.post('/api/send', handle);\n}\nexport const handle = async (req: any) => {\n  return req.body;\n};\n");
put("README.md", "# 项目\n\n## 使用\n\n点击 sendBtn 发送。\n");

const newCtx = () => ({ root }) as any;

// ---------------------------------------------------------------- 命中所在的函数 / 选择器

test("命中带上所在的函数 / 类方法 / 选择器：不用再读文件就知道是谁的代码", async () => {
  const out = await searchCode(newCtx(), "sendBtn");
  assert.match(out, /addEventListener[^\n]*\n?/);
  assert.match(out, /\[in wire\]/, `JS 命中在 wire() 里：\n${out}`);
  assert.match(await searchCode(newCtx(), "blue"), /color: blue;\s+\[in #sendBtn\]/, "CSS：嵌套在 @media 里的属性标出它属于哪个选择器");
  const render = await searchCode(newCtx(), "msgList");
  assert.match(render, /\[in render\]/, "类方法里的命中标注方法名（最内层）");
  const md = await searchCode(newCtx(), "点击");
  assert.match(md, /\[in 使用\]/, "Markdown 标注最近的标题");
});

test("enclosingSymbol：最内层声明；顶层行、本身就是声明的行不标注；认不出不乱标", () => {
  const js = [
    "function outer() {",
    "  const inner = (x) => {",
    "    return x + 1;",
    "  };",
    "}",
    "const top = 1;",
    "app.get('/x', (req) => {",
    "  doIt();",
    "});",
  ];
  assert.equal(enclosingSymbol(js, 2, "js"), "inner");
  assert.equal(enclosingSymbol(js, 1, "js"), "outer");
  assert.equal(enclosingSymbol(js, 0, "js"), null);   // 声明行自己
  assert.equal(enclosingSymbol(js, 5, "js"), null);   // 顶层
  assert.equal(enclosingSymbol(js, 7, "js"), null, "顶层是匿名回调：不编造名字");
  const py = ["class A:", "    def run(self):", "        x = 1", "        return x"];
  assert.equal(enclosingSymbol(py, 2, "py"), "run");
  const ctl = ["function f() {", "  if (a) {", "    go();", "  }", "}"];
  assert.equal(enclosingSymbol(ctl, 2, "js"), "f", "if (...) { 不是声明");
});

// ---------------------------------------------------------------- include

test("include：只搜匹配的文件类型（按文件名 / 按路径）", async () => {
  const js = await searchCode(newCtx(), "sendBtn", 40, undefined, undefined, { include: "*.js" });
  assert.match(js, /web[\\/]app\.js/);
  assert.doesNotMatch(js, /index\.html|style\.css|README/);
  assert.match(js, /仅 \*\.js/, "结果里说明做了过滤，模型不会误以为是全项目结果");
  const multi = await searchCode(newCtx(), "sendBtn", 40, undefined, undefined, { include: "*.{css,html}" });
  assert.match(multi, /index\.html/); assert.match(multi, /style\.css/); assert.doesNotMatch(multi, /app\.js/);
  const byPath = await searchCode(newCtx(), "handle", 40, undefined, undefined, { include: "server/**" });
  assert.match(byPath, /main\.ts/);
});

test("makeIncludeMatcher：* 不跨目录，** 跨目录，不含 / 的按文件名匹配，空模式不过滤", () => {
  const m = makeIncludeMatcher(["*.js"])!;
  assert.ok(m("a.js") && m("web/app.js") && !m("web/app.jsx") && !m("a.json"));
  const p = makeIncludeMatcher(["web/*.js"])!;
  assert.ok(p("web/app.js") && !p("web/sub/app.js") && !p("x/web/app.js"));
  const d = makeIncludeMatcher(["web/**"])!;
  assert.ok(d("web/app.js") && d("web/sub/deep/x.css") && !d("server/main.ts"));
  const d2 = makeIncludeMatcher(["**/*.ts"])!;
  assert.ok(d2("a.ts") && d2("x/y/a.ts"));
  assert.ok(makeIncludeMatcher(["*.{ts,tsx}"])!("c.tsx"));
  assert.equal(makeIncludeMatcher([]), null);
  assert.equal(makeIncludeMatcher(["  "]), null);
  assert.ok(makeIncludeMatcher(["a.b"])!("a.b") && !makeIncludeMatcher(["a.b"])!("aXb"), ". 是字面量");
  assert.deepEqual(includePatterns("*.js"), ["*.js"]);
  assert.deepEqual(includePatterns(["*.js", 3, " "]), ["*.js"]);
  assert.deepEqual(includePatterns(undefined), []);
});

test("账本：带 include 的旧搜索不能当作'已搜遍'；不带 include 的旧搜索能覆盖带 include 的新搜索", async () => {
  const a = newCtx();
  await searchCode(a, "sendBtn", 40, undefined, undefined, { include: "*.js" });
  const full = await searchCode(a, "sendBtn");
  assert.doesNotMatch(full, /已被先前的搜索覆盖/, "旧搜索只看了 js，不能覆盖全项目搜索");
  assert.match(full, /index\.html/); assert.match(full, /style\.css/);

  const b = newCtx();
  await searchCode(b, "sendBtn");
  const narrowed = await searchCode(b, "sendBtn", 40, undefined, undefined, { include: "*.css" });
  assert.match(narrowed, /已被先前的搜索覆盖/);
  assert.match(narrowed, /style\.css/);
  assert.doesNotMatch(narrowed, /app\.js|index\.html/, "推导出的子集也要按 include 过滤");
});

test("折叠历史用的搜索标识区分 include / regex", () => {
  assert.equal(searchOptTag(undefined, undefined), "");
  assert.notEqual(searchKeyOf("q", undefined, undefined, searchOptTag("*.js", false)), searchKeyOf("q", undefined, undefined, searchOptTag("*.css", false)));
  assert.notEqual(searchKeyOf("q", undefined, undefined, searchOptTag(undefined, true)), searchKeyOf("q", undefined, undefined));
});

// ---------------------------------------------------------------- regex

test("regex=true：一次覆盖多种写法；仍然是逐行匹配、忽略大小写", async () => {
  const out = await searchCode(newCtx(), "createserver|req\\.body|/api/send", 40, undefined, undefined, { regex: true });
  assert.match(out, /main\.ts/);
  assert.match(out, /app\.js/);
  assert.match(out, /req\.body/);
  const anchored = await searchCode(newCtx(), "^function wire", 40, undefined, undefined, { regex: true });
  assert.match(anchored, /app\.js/, "^ 锚定的是行首，而不是整个文件开头");
  const lit = await searchCode(newCtx(), "createserver|req\\.body");
  assert.match(lit, /未找到匹配/, "不开 regex 时 | 是字面量");
});

test("regex：无效 / 过长的正则返回明确错误，不抛异常；多个 queries 都按正则", async () => {
  const bad = await searchCode(newCtx(), "(unclosed", 40, undefined, undefined, { regex: true });
  assert.match(bad, /\[参数错误\] 正则无效/);
  assert.throws(() => parseRegexQuery("a".repeat(301)), /正则过长/);
  assert.match(await searchCode(newCtx(), "a".repeat(301), 40, undefined, undefined, { regex: true }), /正则无效/);
  const multi = await searchCode(newCtx(), "wire\\(", 40, undefined, ["class\\s+View"], { regex: true });
  assert.match(multi, /wire/); assert.match(multi, /class View/);
  const dispatched = await dispatchTool("search_code", { query: "id=\"\\w+Btn\"", regex: true, include: "*.html" }, newCtx());
  assert.match(dispatched, /index\.html/);
});

test("regex：超长的行只匹配前 2000 个字符；带嵌套量词的正则（灾难性回溯）直接拒绝", async () => {
  put("big/minified.js", "x".repeat(50_000) + "NEEDLE_AT_END\n" + "short NEEDLE_SHORT\n");
  const out = await searchCode(newCtx(), "NEEDLE_\\w+", 40, undefined, undefined, { regex: true, include: "big/**" });
  assert.match(out, /NEEDLE_SHORT/);
  assert.doesNotMatch(out, /NEEDLE_AT_END/, "第一行超长，只看前 2000 个字符，末尾的内容不在其中");
  for (const evil of ["(x+x+)+y", "(a*)*b", "(\\w+\\s?)+$", "(.+)+z"]) {
    const t0 = Date.now();
    assert.match(await searchCode(newCtx(), evil, 40, undefined, undefined, { regex: true }), /嵌套量词/, evil);
    assert.ok(Date.now() - t0 < 2000);
  }
  assert.doesNotMatch(await searchCode(newCtx(), "(foo|bar)baz+", 40, undefined, undefined, { regex: true }), /参数错误/, "普通分组不受影响");
});

// ---------------------------------------------------------------- list_files symbols

test("list_files symbols=true：每个源码文件后附符号概览；默认不附", async () => {
  const plain = await listFiles(newCtx(), ".", 3);
  assert.doesNotMatch(plain, /—/);
  const out = await listFiles(newCtx(), ".", 3, true);
  assert.match(out, /app\.js\s+— .*wire.*View/);
  assert.match(out, /index\.html\s+— .*#sendBtn.*#msgList/);
  assert.match(out, /style\.css\s+— .*\.toolbar.*#sendBtn/);
  assert.match(out, /main\.ts\s+— .*start.*handle/);
  assert.match(out, /README\.md\s+— .*项目.*使用/);
  const viaTool = await dispatchTool("list_files", { path: "web", symbols: true }, newCtx());
  assert.match(viaTool, /app\.js\s+— /);
});

test("list_files symbols：总量有上限，超出的文件只列名字并提示；敏感文件仍然不列", async () => {
  for (let i = 0; i < 160; i++) put(`many/f${String(i).padStart(3, "0")}.js`, `function fn${i}() {}\n`);
  put(".env", "SECRET=1\n");
  const out = await listFiles(newCtx(), "many", 2, true);
  const withSymbols = out.split("\n").filter((l) => /— fn\d+/.test(l)).length;
  assert.equal(withSymbols, 150);
  assert.match(out, /符号概览已达上限/);
  assert.doesNotMatch(await listFiles(newCtx(), ".", 1, true), /SECRET|\.env/);
});

test("outlineOf：顶层声明 / HTML id / Markdown 标题；多了折成 +N；不认识的返回空", () => {
  assert.equal(outlineOf("function a(){}\nfunction b(){}\n    function nested(){}\n", "js"), "a, b");
  assert.equal(outlineOf('<p id="x"></p><p id=\'y\'></p><p id="x"></p>', "html"), "#x, #y");
  assert.equal(outlineOf("# T\n## S\n#### deep\n", "md"), "T, S");
  assert.match(outlineOf(Array.from({ length: 20 }, (_, i) => `function f${i}() {}`).join("\n"), "js", 5), /f0, f1, f2, f3, f4, …\+15/);
  assert.equal(outlineOf("hello\n", "js"), "");
});

// ---------------------------------------------------------------- 提示词 / schema

test("schema 与提示词：include / regex / symbols 已暴露；锚点追踪与引用清扫写进规则", () => {
  const search: any = TOOLS.find((t: any) => t.function.name === "search_code");
  assert.equal(search.function.parameters.properties.regex.type, "boolean");
  assert.equal(search.function.parameters.properties.include.type, "string");
  assert.deepEqual(search.function.parameters.required, ["query"]);
  const ls: any = TOOLS.find((t: any) => t.function.name === "list_files");
  assert.equal(ls.function.parameters.properties.symbols.type, "boolean");

  const sys = buildSystemPrompt("agent");
  assert.match(sys, /锚点追踪/);
  assert.match(sys, /所有引用一次搜全/);
  assert.match(sys, /同一轮】并行发出多个 search_code/);
  assert.doesNotMatch(sys, /也不要并行发多个 search_code/);
  assert.doesNotMatch(sys, /下一步必须是 read_file 读命中的文件/, "旧的\"N>0 就必须读文件\"一刀切规则已替换为沿线索追踪");
  assert.doesNotMatch(sys, /差不多/);
});
