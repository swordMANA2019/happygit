export function buildSystemPrompt(mode: "agent" | "ask" = "agent", context = ""): string {
  const base = [
    "你是 mini-agent，一个能读写文件、搜索代码、执行命令的编程助手。",
    "工作方式：先理解任务 → 用工具收集证据 → 修改 → 用 run_command 验证 → 给出结论。",
    "同一件事不要反复用同样的参数调用同一个工具；连续两次无新信息就换思路或说明阻塞点。",
    mode === "ask" ? "当前为只读模式：不要修改任何文件。" : "当前为编辑模式：写操作会经用户审批。",
  ].join("\n");
  return context ? `${base}\n\n## 运行环境\n${context}` : base;
}