// src/checks.ts —— 判断"跑过的命令能证明什么"。纯函数，不依赖任何引擎。
//
// 验证的价值在于"改动若有错，这个检查会失败"。tsc / lint / build 只能证明"能编译、风格对"，
// 证明不了逻辑正确，所以把命令分成三类：
//   trivial    —— 看看而已（ls / cat / grep / git status…），不算验证；
//   static     —— 静态检查（tsc / eslint / ruff / cargo check / npm run build…）：要跑，但不能证明逻辑；
//   behavioral —— 其余（运行测试、脚本、程序、curl…）：真的执行了代码，才能证明行为。

export type CommandKind = "trivial" | "static" | "behavioral";

const TRIVIAL = /^\s*(cat|ls|dir|type|echo|pwd|cd|head|tail|wc|find|tree|which|where|grep|rg|findstr|select-string|get-content|get-childitem|git\s+(status|diff|log|show))\b/i;

const STATIC: RegExp[] = [
  /\b(tsc|eslint|oxlint|tslint|prettier|biome|stylelint|ruff|flake8|pylint|mypy|pyright|black|isort|gofmt|golint|staticcheck|rubocop|shellcheck|clippy)\b/i,
  /\b(npm|yarn|pnpm|bun)\s+(run\s+)?(lint|typecheck|type-check|tsc|build|compile|check|format)\b/i,
  /\bcargo\s+(check|clippy|fmt|build)\b/i,
  /\bgo\s+(vet|build|fmt)\b/i,
  /\bdotnet\s+build\b/i,
  /\bmvn\s+(-\S+\s+)*(compile|checkstyle:\S+)\b/i,
  /\bpython3?\s+-m\s+(py_compile|compileall)\b/i,
  /\bnode\s+(--check|-c)\b/i,
];

function kindOfSegment(seg: string): CommandKind {
  if (TRIVIAL.test(seg)) return "trivial";
  return STATIC.some((re) => re.test(seg)) ? "static" : "behavioral";
}

/** 复合命令（a && b ; c | d）里只要有一段是行为性的，整条就算行为性：`tsc && node test.js` 跑了测试 */
export function classifyCommand(command: string): CommandKind {
  const kinds = String(command ?? "").split(/&&|\|\||;|\|/).filter((s) => s.trim()).map(kindOfSegment);
  if (kinds.includes("behavioral")) return "behavioral";
  if (kinds.includes("static")) return "static";
  return "trivial";
}

// ---------- 改动风险：决定要不要追加"行为验证" ----------

const LOW_RISK_EXT = /\.(md|markdown|txt|rst|css|scss|less)$/i;
const COMMENT_ONLY_LINE = /^[+-]\s*(\/\/|#(\s|$)|\/\*|\*(\s|\/|$)|<!--|--\s|$)/;

/**
 * low：只改文档 / 纯样式，或 diff 里除注释和空行外没有任何改动——静态检查（或不检查）就够了。
 * normal：其余。判断不了的一律按 normal 处理。
 */
export function changeRisk(files: string[], diff = ""): "low" | "normal" {
  if (files.length > 0 && files.every((f) => LOW_RISK_EXT.test(f))) return "low";
  const changed = diff.split("\n").filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"));
  if (changed.length > 0 && changed.every((l) => COMMENT_ONLY_LINE.test(l))) return "low";
  return "normal";
}
