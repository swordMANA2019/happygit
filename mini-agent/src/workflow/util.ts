import {
  SystemMessage,
  HumanMessage,
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import { OpenAI } from "openai";


export type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export function toLangChainMessages(
  messages: Msg[]
): BaseMessage[] {
  return messages.map((msg) => {
    switch (msg.role) {
      case "system":
        return new SystemMessage(msg.content as string);

      case "user":
        return new HumanMessage({
          content: msg.content as string,
        });

      case "assistant": {
        // 处理带工具调用的 assistant 消息
        const aiMsg = new AIMessage({ content: msg.content as string || ""});
        if ("tool_calls" in msg && msg.tool_calls) {
          aiMsg.tool_calls = msg.tool_calls.map((tc) => ({
            id: tc.id,
            name: tc.function.name,
            args: JSON.parse(tc.function.arguments),
            type: "tool_call" as const,
          }));
        }
        // 兼容思考/推理内容（GLM 等模型的 reasoning_content）
        if ("reasoning_content" in msg) {
          aiMsg.additional_kwargs = {
            reasoning_content: (msg as any).reasoning_content,
          };
        }
        return aiMsg;
      }

      case "tool":
        return new ToolMessage({
          tool_call_id: msg.tool_call_id,
          content: msg.content as string,
        });

      default:
        throw new Error(`不支持的消息角色: ${(msg as any).role}`);
    }
  });
}

export function toOpenAIMessages(messages: BaseMessage[]): Msg[] {
  return messages.map((msg) => {
    if (msg instanceof SystemMessage) {
      return { role: "system", content: msg.content as string };
    }

    if (msg instanceof HumanMessage) {
      return { role: "user", content: msg.content as string };
    }

    if (msg instanceof AIMessage) {
      const result: Msg = {
        role: "assistant",
        content: msg.content as string,
      };

      // 如果有 tool_calls，也要带上
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        (result as any).tool_calls = msg.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          },
        }));
      }

      return result;
    }

    if (msg instanceof ToolMessage) {
      return {
        role: "tool",
        content: msg.content as string,
        tool_call_id: msg.tool_call_id,
        name: msg.name,
      };
    }

    throw new Error(`Unsupported message type: ${msg.type}`);
  });
}