import { parseEnv, z } from "znv";

// 定义 schema：AGENT_KEEP_ON_FAIL 是布尔值，默认 true
export const { AGENT_KEEP_ON_FAIL } = parseEnv(process.env, {
  AGENT_KEEP_ON_FAIL: z.boolean().default(true),
});
