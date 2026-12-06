// src/tools/outline.ts —— 从源码文本里"认出声明"：命中处所在的函数/类/选择器、文件的符号概览。
// 纯文本启发式（不做语法分析）：认不出就返回空，宁缺毋滥。search_code 的命中标注和 list_files 的 symbols 共用。

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "else", "do", "try", "with", "await", "new", "typeof"]);

/** 逐行匹配"声明"，返回名字。顺序即优先级 */
const DECLS: RegExp[] = [
  // JS/TS：function / class / interface / enum / type / namespace
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|namespace|type)\s+([\w$]+)/,
  // JS/TS：const f = (…) => / function / async x =>
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^={]+)?=>|[\w$]+\s*=>)/,
  // Python
  /^\s*(?:async\s+)?def\s+(\w+)/,
  /^\s*class\s+(\w+)/,
  // Go / Rust
  /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+(\w+)/,
  // 类方法：  name(args) {   （排除 if/for/while 等控制语句）
  /^\s+(?:(?:public|private|protected|static|async|get|set|override|readonly)\s+)*([\w$]+)\s*\([^)]*\)\s*(?::[^{;=]+)?\{\s*$/,
];

const CSS_RULE = /^\s*([^{}@;/][^{}]*?)\s*\{\s*$/;
const MD_HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;

const indentOf = (s: string): number => {
  let n = 0;
  for (const ch of s) { if (ch === " ") n++; else if (ch === "\t") n += 2; else break; }
  return n;
};

function declName(line: string, ext: string): string | null {
  if (ext === "css" || ext === "scss" || ext === "less") {
    const m = CSS_RULE.exec(line);
    return m ? m[1].replace(/\s+/g, " ").slice(0, 60) : null;
  }
  for (const re of DECLS) {
    const m = re.exec(line);
    if (m && !KEYWORDS.has(m[1])) return m[1];
  }
  return null;
}

const MAX_LOOKBACK = 400;

/**
 * 第 idx 行（0 起）所在的最内层声明名：沿着缩进往外找——只看缩进比当前行更浅的行，
 * 找到第一个声明就是答案；这一行本身就是声明时不标注（它自己已经在输出里）。
 * Markdown 取最近的上一个标题。认不出返回 null。
 */
export function enclosingSymbol(lines: string[], idx: number, ext: string): string | null {
  if (ext === "md" || ext === "markdown") {
    for (let j = idx - 1; j >= 0 && idx - j <= MAX_LOOKBACK; j--) {
      const m = MD_HEADING.exec(lines[j]);
      if (m) return m[1].slice(0, 60);
    }
    return null;
  }
  const line = lines[idx] ?? "";
  let limit = indentOf(line);
  if (limit === 0) return null;
  for (let j = idx - 1; j >= 0 && idx - j <= MAX_LOOKBACK; j--) {
    const l = lines[j];
    if (!l.trim()) continue;
    const ind = indentOf(l);
    if (ind >= limit) continue;
    const name = declName(l, ext);
    if (name) return name;
    limit = ind;
    if (limit === 0) {
      // 已经到顶层：顶层那一行不是认得的声明（如 `app.get("/x", (req) => {`）就放弃
      return null;
    }
  }
  return null;
}

const SYMBOL_EXT = new Set(["js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "go", "rs", "java", "kt", "cs", "c", "cc", "cpp", "h", "hpp", "rb", "php", "swift", "vue", "svelte", "css", "scss", "less", "html", "htm", "md", "markdown"]);

export const hasOutline = (ext: string): boolean => SYMBOL_EXT.has(ext);

/** 文件的符号概览：顶层声明（缩进 ≤ 2）的名字；HTML 是 id；Markdown 是 1~3 级标题。最多 cap 个，多的以 +N 表示 */
export function outlineOf(text: string, ext: string, cap = 12): string {
  const names: string[] = [];
  const push = (n: string) => { if (!names.includes(n)) names.push(n); };
  if (ext === "html" || ext === "htm") {
    for (const m of text.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) push(`#${m[1]}`);
  } else if (ext === "md" || ext === "markdown") {
    for (const l of text.split(/\r?\n/)) { const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(l); if (m) push(m[2].slice(0, 40)); }
  } else {
    for (const l of text.split(/\r?\n/)) {
      if (indentOf(l) > 2 && ext !== "css" && ext !== "scss" && ext !== "less") continue;
      if (indentOf(l) > 0 && (ext === "css" || ext === "scss" || ext === "less")) continue;
      const n = declName(l, ext);
      if (n) push(n);
    }
  }
  if (names.length === 0) return "";
  const shown = names.slice(0, cap).join(", ");
  return names.length > cap ? `${shown}, …+${names.length - cap}` : shown;
}
