import { parseEnv, z } from "znv";

// 定义 schema：AGENT_KEEP_ON_FAIL 是布尔值，默认 true
export const { AGENT_KEEP_ON_FAIL, AGENT_FOLD_CLOSED } = parseEnv(process.env, {
  AGENT_KEEP_ON_FAIL: z.boolean().default(true),
  AGENT_FOLD_CLOSED:z.boolean().default(false),
});
