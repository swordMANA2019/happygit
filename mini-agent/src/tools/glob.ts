// src/tools/glob.ts —— 最小 glob：*  **  ?  {a,b}。search_code 的 include 用。

function globToSource(g: string): string {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end < 0) { out += "\\{"; continue; }
      out += "(?:" + g.slice(i + 1, end).split(",").map(globToSource).join("|") + ")";
      i = end;
    } else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return out;
}

/** include 参数（字符串或字符串数组）→ 规整后的模式列表（最多 8 个） */
export function includePatterns(include: unknown): string[] {
  const raw = Array.isArray(include) ? include : [include];
  return raw.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean).slice(0, 8);
}

/**
 * include 模式 → 判断函数（入参是以 / 分隔的相对路径）。
 * 不含 / 的模式按【文件名】匹配（"*.js" 命中任意目录下的 js）；含 / 的按【相对路径】匹配（"src/ui/**"）。
 * 多个模式任一命中即可；模式为空 / 全无效时返回 null（表示不过滤）。
 */
export function makeIncludeMatcher(patterns: string[]): ((rel: string) => boolean) | null {
  const rules = patterns
    .map((p) => p.trim().replace(/^\.\//, "").replace(/\\/g, "/"))
    .filter(Boolean)
    .map((p) => ({ byName: !p.includes("/"), re: new RegExp(`^${globToSource(p)}$`, "i") }));
  if (rules.length === 0) return null;
  return (rel) => {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    return rules.some((r) => r.re.test(r.byName ? name : rel));
  };
}
