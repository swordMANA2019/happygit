import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildFileDiff, renderFileDiffHtml, summaryRows, renderHtml, type FileDiff } from "../src/ui/diffview.js";
import type { FileChange } from "../src/workspace.js";

/**
 * 变更摘要（Web 界面里"每个文件一行、点击展开 diff"）的数据层：
 *   - summaryRows()：把 FileDiff[] 变成页面渲染用的行数据（rel/kind/±/binary/html）
 *   - renderFileDiffHtml()：单行展开后要塞进 <details> 的正文片段
 *   - renderHtml()：/diff html 的自包含页面（重构后 A/D/M 标签、.content 包裹、caret、单文件 open）
 *
 * 页面侧（app.js 的 diffsummary 分支）如何把这些数据变成可点击的 <details>/<summary>，
 * 由 test/diffview-page.test.ts 覆盖。
 */

const change = (o: Partial<FileChange> & Pick<FileChange, "rel" | "kind">): FileChange => ({
  abs: path.join("/tmp/repo", o.rel),
  before: null,
  after: null,
  binary: false,
  ...o,
});

const diffOf = (o: Partial<FileChange> & Pick<FileChange, "rel" | "kind">): FileDiff => buildFileDiff(change(o));

/* =========================== summaryRows =========================== */

test("summaryRows: 每个文件一行，带上 rel/kind/±计数，以及展开后要显示的 html 正文", () => {
  const rows = summaryRows([
    diffOf({ rel: "src/a.ts", kind: "modified", before: "a\nb\n", after: "a\nc\n" }),
    diffOf({ rel: "src/b.ts", kind: "added", before: null, after: "new\n" }),
    diffOf({ rel: "src/c.ts", kind: "deleted", before: "gone\n", after: null }),
  ]);

  assert.equal(rows.length, 3, "一个文件一行");
  assert.deepEqual(rows.map((r) => r.rel), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.deepEqual(rows.map((r) => r.kind), ["modified", "added", "deleted"]);
  assert.deepEqual(rows.map((r) => [r.added, r.deleted]), [[1, 1], [1, 0], [0, 1]]);
  assert.deepEqual(rows.map((r) => r.binary), [false, false, false]);
  // 每行自带正文，页面不必再请求 /diff
  for (const r of rows) assert.ok(r.html.length > 0, `${r.rel} 的 html 不应为空`);
});

test("summaryRows: 空列表返回空数组（页面据此不渲染摘要卡片）", () => {
  assert.deepEqual(summaryRows([]), []);
});

test("summaryRows: 二进制文件的行标记 binary，正文是提示而不是 diff 表格", () => {
  const [row] = summaryRows([diffOf({ rel: "logo.png", kind: "modified", binary: true })]);
  assert.equal(row.binary, true);
  assert.equal(row.added, 0);
  assert.equal(row.deleted, 0);
  assert.match(row.html, /<div class="note">二进制文件，不显示内容<\/div>/);
  assert.doesNotMatch(row.html, /<table>/, "二进制文件没有可展开的 diff 行");
});

test("summaryRows: 内容没有差异时正文是提示，不产生空表格", () => {
  const [row] = summaryRows([diffOf({ rel: "same.ts", kind: "modified", before: "x\n", after: "x\n" })]);
  assert.equal(row.added, 0);
  assert.equal(row.deleted, 0);
  assert.match(row.html, /<div class="note">内容没有差异<\/div>/);
  assert.doesNotMatch(row.html, /<table>/);
});

/* =========================== renderFileDiffHtml =========================== */

test("renderFileDiffHtml: 每个 hunk 一个 .hunk 头 + 一张 table，行按 add/del/ctx 分类", () => {
  const html = renderFileDiffHtml(diffOf({ rel: "a.ts", kind: "modified", before: "a\nb\n", after: "a\nc\n" }));

  assert.match(html, /<div class="hunk">@@ -1,2 \+1,2 @@<\/div>/);
  assert.match(html, /<table>/);
  assert.match(html, /<tr class="ctx">/, "未变的上下文行");
  assert.match(html, /<tr class="del">.*<td class="c">b<\/td>/, "删除行");
  assert.match(html, /<tr class="add">.*<td class="c">c<\/td>/, "新增行");
});

test("renderFileDiffHtml: 新旧行号分别落在两个 td.n 里，删除行没有新行号、新增行没有旧行号", () => {
  const html = renderFileDiffHtml(diffOf({ rel: "a.ts", kind: "modified", before: "a\nb\n", after: "a\nc\n" }));

  // 删除行 b：旧行号 2，新行号为空
  assert.match(html, /<tr class="del"><td class="n">2<\/td><td class="n"><\/td>/);
  // 新增行 c：旧行号为空，新行号 2
  assert.match(html, /<tr class="add"><td class="n"><\/td><td class="n">2<\/td>/);
  // 上下文行 a：旧 1 / 新 1
  assert.match(html, /<tr class="ctx"><td class="n">1<\/td><td class="n">1<\/td>/);
});

test("renderFileDiffHtml: 相隔很远的改动拆成多个 hunk，各自带自己的 @@ 头", () => {
  const before = Array.from({ length: 40 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
  const after = before.replace("line2\n", "line2-changed\n").replace("line38\n", "line38-changed\n");
  const html = renderFileDiffHtml(diffOf({ rel: "big.ts", kind: "modified", before, after }));

  const hunks = html.match(/<div class="hunk">/g) ?? [];
  assert.equal(hunks.length, 2, "两处相距很远的改动应拆成两个 hunk");
  assert.match(html, /@@ -1,5 \+1,5 @@/);
  assert.match(html, /@@ -35,6 \+35,6 @@/);
});

test("renderFileDiffHtml: 行内变化用 <mark> 标出，且内容经过 HTML 转义", () => {
  const html = renderFileDiffHtml(diffOf({ rel: "a.ts", kind: "modified", before: "const x = 1;\n", after: "const x = 2;\n" }));
  assert.match(html, /<mark>1<\/mark>/, "只有真正变化的字符被标记");
  assert.match(html, /<mark>2<\/mark>/);

  const hostile = renderFileDiffHtml(diffOf({ rel: "x.ts", kind: "added", before: null, after: '<script>alert("pwn")</script>\n' }));
  assert.doesNotMatch(hostile, /<script>/, "代码内容不能作为活标签进入页面");
  assert.match(hostile, /&lt;script&gt;/);
});

test("renderFileDiffHtml: 空行渲染成 &nbsp;，避免表格行塌陷", () => {
  const html = renderFileDiffHtml(diffOf({ rel: "a.ts", kind: "added", before: null, after: "x\n\ny\n" }));
  assert.match(html, /<td class="c">&nbsp;<\/td>/, "空行有占位内容");
});

/* =========================== renderHtml 回归 =========================== */

test("renderHtml: 每个文件一个 <details>，summary 里带 A/D/M 标签、路径、±统计和 caret", () => {
  const html = renderHtml(
    [
      diffOf({ rel: "src/a.ts", kind: "modified", before: "a\n", after: "b\n" }),
      diffOf({ rel: "src/b.ts", kind: "added", before: null, after: "new\n" }),
      diffOf({ rel: "src/c.ts", kind: "deleted", before: "gone\n", after: null }),
    ],
    "变更",
  );

  assert.equal((html.match(/<details/g) ?? []).length, 3, "一个文件一个 details");
  assert.equal((html.match(/<summary>/g) ?? []).length, 3, "每个 details 一个可点击的 summary");

  assert.match(html, /<span class="k k-modified">M<\/span>/, "修改显示 M");
  assert.match(html, /<span class="k k-added">A<\/span>/, "新建显示 A");
  assert.match(html, /<span class="k k-deleted">D<\/span>/, "删除显示 D");

  assert.match(html, /<span class="path">src\/a\.ts<\/span>/);
  assert.match(html, /<span class="stat"><span class="a">\+1<\/span> <span class="d">−1<\/span><\/span>/);
  assert.match(html, /<span class="caret"><\/span>/, "caret 由 CSS 的 ::before 画 ▸/▾");
});

test("renderHtml: 正文包在 .content 里（滚动容器），二进制与无差异都退化成 .note", () => {
  const html = renderHtml(
    [
      diffOf({ rel: "a.ts", kind: "modified", before: "a\n", after: "b\n" }),
      diffOf({ rel: "logo.png", kind: "modified", binary: true }),
      diffOf({ rel: "same.ts", kind: "modified", before: "x\n", after: "x\n" }),
    ],
    "变更",
  );

  assert.match(html, /<div class="content"><div class="hunk">/, "有差异时 .content 里是 hunk + table");
  assert.match(html, /<div class="content"><div class="note">二进制文件，不显示内容<\/div><\/div>/);
  assert.match(html, /<div class="content"><div class="note">内容没有差异<\/div><\/div>/);
});

test("renderHtml: 只有一个文件时默认展开（open），多个文件时全部折叠", () => {
  const one = renderHtml([diffOf({ rel: "a.ts", kind: "modified", before: "a\n", after: "b\n" })], "变更");
  assert.match(one, /<details open>/, "单文件直接展开，省一次点击");

  const two = renderHtml(
    [
      diffOf({ rel: "a.ts", kind: "modified", before: "a\n", after: "b\n" }),
      diffOf({ rel: "b.ts", kind: "modified", before: "x\n", after: "y\n" }),
    ],
    "变更",
  );
  assert.doesNotMatch(two, /<details open>/, "多文件默认折叠");
  assert.equal((two.match(/<details>/g) ?? []).length, 2);
});

test("renderHtml: 标题与路径都转义，恶意文件名不能注入标签", () => {
  const html = renderHtml([diffOf({ rel: "<img src=x onerror=alert(1)>.ts", kind: "added", before: null, after: "x\n" })], "<script>t</script>");
  assert.doesNotMatch(html, /<script>t<\/script>/);
  assert.match(html, /&lt;script&gt;t&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;\.ts/);
});

test("renderHtml: 空列表也产出合法页面（没有 details，但结构完整）", () => {
  const html = renderHtml([], "变更");
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<main><\/main>/);
  assert.doesNotMatch(html, /<details/);
});
