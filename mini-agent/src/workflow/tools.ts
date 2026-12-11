import { DynamicStructuredTool } from "@langchain/core/tools";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { dispatchTool } from "../tools/dispatch.js";
import type { ToolCtx } from "../tools/context.ts";

/**
 * OpenAI 工具定义 + dispatch → LangChain 可执行工具
 * ctx 从运行时 configurable 中注入，不写死
 *
 * delegate 工具用惰性 import 取，不在模块顶层静态 import subagent.js：
 * 否则 tools.ts ↔ subagent.ts 形成循环导入，tsx(esbuild) 下 __name helper
 * 尚未初始化就被调用，运行时报 "__name is not a function"。
 */
let delegateToolPromise: Promise<DynamicStructuredTool> | null = null;

function loadDelegateTool(): Promise<DynamicStructuredTool> {
  delegateToolPromise ??= import("./subagent.js").then((m) => m.delegateTool);
  return delegateToolPromise;
}

export function toLangChainTools(openAiTools: ChatCompletionTool[]): DynamicStructuredTool[] {
  return openAiTools.map((tool) => {
    const fn = tool.function;

    if (fn.name === "delegate") {
      // 惰性加载：首次用到时才 import subagent.js，此时模块图已初始化完毕
      return new DynamicStructuredTool({
        name: fn.name,
        description: fn.description ?? "",
        schema: fn.parameters as Record<string, unknown>,
        func: async (args: Record<string, unknown>, _runManager?: unknown, config?: ToolRunConfig) => {
          const delegate = await loadDelegateTool();
          return delegate.invoke(args, config);
        },
      });
    }

    return new DynamicStructuredTool({
      name: fn.name,
      description: fn.description ?? "",
      schema: fn.parameters as Record<string, unknown>,

      // 核心适配：从 config 取 ctx，调用原生 dispatch
      // 签名是 (input, runManager, config)，config 在第三位
      func: async (
        args: Record<string, unknown>,
        _runManager?: unknown,
        config?: ToolRunConfig,
      ): Promise<string> => {
        const ctx: ToolCtx | undefined = config?.configurable?.toolCtx;
        if (!ctx) throw new Error("Tool context not found");
        return dispatchTool(fn.name, args, ctx);
      },
    });
  });
}

/** LangChain 传给工具函数的运行时配置（只用到 configurable.toolCtx） */
type ToolRunConfig = { configurable?: { toolCtx?: ToolCtx } };