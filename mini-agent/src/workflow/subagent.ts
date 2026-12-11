import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { buildGraph } from "./graph.js";
import { HumanMessage } from "@langchain/core/messages";
import { toLangChainTools } from "./tools.js";
import {TOOLS} from "../llm.js";

const READONLY_NAMES = ["read_file", "list_files", "search_code", "read_ppt", "ppt_lint", "ppt_list"];

// 子 Agent 只读：先按名字过滤掉 delegate 等写/递归工具，再转成 LangChain 工具。
// 过滤在前也避免了在 delegateTool 定义完成前就去取它（模块初始化顺序）。
const READONLY_TOOL_ARRAY = toLangChainTools(TOOLS.filter((t) => READONLY_NAMES.includes(t.function.name)));

const subGraph = buildGraph(READONLY_TOOL_ARRAY);

export const delegateTool = tool(
  async ({ task }, config) => {
    const res: any = await subGraph.invoke(
      { messages: [new HumanMessage(task)], sysPrompt: "你是只读子 Agent，只做调查与阅读，输出结论。" },
      { recursionLimit: 40, configurable: { ...config.configurable, depth: (config.configurable.depth ?? 0) + 1 } }
    );
    const last: any = res.messages.at(-1);
    return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  },
  {
    name: "delegate",
    description: "把自包含的只读调查任务交给子 Agent（独立上下文），只返回结论。可同时发多个并行执行。",
    schema: z.object({ task: z.string().describe("完整、自包含的任务描述") }),
  }
);
