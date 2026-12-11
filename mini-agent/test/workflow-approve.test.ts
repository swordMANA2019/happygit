import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolCall } from "@langchain/core/messages";

/**
 * approve 节点的审批判定（precheckApproval / parseDecision / rejectRisky）。
 * 这些是纯函数，直接构造 ToolCall 与 ToolCtx 即可覆盖各分支，不需要跑整张图。
 *
 * 判定语义与 native 完全一致：复用 policy.ts 的 classify()/decide()——
 *   deny  路径不合法（越界/受保护/不存在）→ 直接拒绝，不打扰用户
 *   ask   破坏性或高风险（删除、新建配置类、高风险评分）→ 询问用户
 *   allow 其余自动放行（Agent 模式默认授权改代码）
 */

let precheckApproval: typeof import("../src/workflow/graph.js").precheckApproval;
let parseDecision: typeof import("../src/workflow/graph.js").parseDecision;
let rejectRisky: typeof import("../src/workflow/graph.js").rejectRisky;
let mkCtx: (over?: object) => any;
let root = "";

before(async () => {
  process.env.OPENAI_API_KEY = "test";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "approve-"));
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n");
  ({ precheckApproval, parseDecision, rejectRisky } = await import("../src/workflow/graph.js"));
  const { Workspace } = await import("../src/workspace.js");
  const { JobManager } = await import("../src/tools/jobs.js");
  const { emptyState } = await import("../src/taskstate.js");
  mkCtx = (over = {}) => ({
    root, sessionId: "t", mode: "agent", extraRoots: new Set(), task: "t",
    workspace: new Workspace(root), approved: new Set(), state: emptyState(),
    model: "m", jobs: new JobManager(), usedSkills: new Set(), pendingImages: [],
    commandRuns: 0, depth: 0, tools: [], ...over,
  });
});

const call = (name: string, args: Record<string, unknown>, id = "c1"): ToolCall =>
  ({ name, args, id }) as ToolCall;

test("只读工具不需要审批", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("read_file", { path: "a.txt" })], ctx, false);
  assert.equal(pre.kind, "allow");
});

test("普通代码修改与 native 一致：低风险直接放行", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("edit_file", { path: "a.txt" })], ctx, false);
  assert.equal(pre.kind, "allow");
});

test("删除文件需要询问（与 native decide 的 ask 一致）", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("delete_file", { path: "a.txt" })], ctx, false);
  assert.equal(pre.kind, "ask");
  assert.equal(pre.kind === "ask" && pre.calls.length, 1);
});

test("新建配置类文件需要询问", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("write_file", { path: "package.json" })], ctx, false);
  assert.equal(pre.kind, "ask");
});

test("autoApprove 时写工具直接放行", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("delete_file", { path: "a.txt" })], ctx, true);
  assert.equal(pre.kind, "allow");
});

test("已授权路径不再询问", () => {
  const ctx = mkCtx();
  // 用高风险场景验证 approved 分支：新建配置类文件默认 ask，授权后 allow
  ctx.approved.add(path.join(root, "package.json"));
  const pre = precheckApproval([call("write_file", { path: "package.json" })], ctx, false);
  assert.equal(pre.kind, "allow");
});

test("删除操作即使已授权仍询问（与 native decide 的判定顺序一致）", () => {
  const ctx = mkCtx();
  ctx.approved.add(path.join(root, "a.txt"));
  const pre = precheckApproval([call("delete_file", { path: "a.txt" })], ctx, false);
  assert.equal(pre.kind, "ask");
});

test("越界路径直接拒绝（与 native decide 的 deny 一致）", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("write_file", { path: "../outside.txt" })], ctx, false);
  assert.equal(pre.kind, "reject");
});

test("受保护路径直接拒绝", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("write_file", { path: ".git/config" })], ctx, false);
  assert.equal(pre.kind, "reject");
});

test("无法解析路径的写操作 fail-closed 拒绝", () => {
  const ctx = mkCtx();
  // 没有 path 参数 → 构造不出 FileOp → 拒绝
  const pre = precheckApproval([call("write_file", {})], ctx, false);
  assert.equal(pre.kind, "reject");
});

test("没有 ctx 时写操作 fail-closed 拒绝", () => {
  const pre = precheckApproval([call("write_file", { path: "a.txt" })], undefined, false);
  assert.equal(pre.kind, "reject");
});

test("run_command 不在写工具白名单内，不触发审批", () => {
  const ctx = mkCtx();
  const pre = precheckApproval([call("run_command", { command: "ls" })], ctx, false);
  assert.equal(pre.kind, "allow");
});

test("parseDecision 识别各种 resume 值", () => {
  assert.equal(parseDecision({ approved: "approved" }), "approved");
  assert.equal(parseDecision({ approved: "always" }), "always");
  assert.equal(parseDecision({ approved: "rejected" }), "rejected");
  assert.equal(parseDecision(true), "approved");
  assert.equal(parseDecision("yes"), "approved");
  assert.equal(parseDecision("always"), "always");
  // 无法识别一律拒绝（fail-closed）
  assert.equal(parseDecision("no"), "rejected");
  assert.equal(parseDecision(undefined), "rejected");
  assert.equal(parseDecision({}), "rejected");
});

test("rejectRisky 回填每个被拒调用的 tool 消息", () => {
  const out = rejectRisky([call("write_file", { path: "a.txt" }, "id1"), call("edit_file", { path: "b.txt" }, "id2")]);
  assert.equal(out.approval, "rejected");
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0].tool_call_id, "id1");
  assert.match(String(out.messages[0].content), /已拒绝/);
});

/**
 * preApproved：图审批节点已问过用户的一次性授权。
 * 关键安全性质——它只能把 ask 提升为 allow，绝不能越过 deny。
 */
test("preApproved 把 ask 提升为 allow（图已问过用户，工具层不再重复询问）", async () => {
  const { decide } = await import("../src/policy.js");
  const { classify } = await import("../src/policy.js");
  const { resolvePath } = await import("../src/guard.js");
  const abs = path.join(root, "a.txt");
  const op = classify({
    path: "a.txt", action: "delete", before: "hello\n", after: "", reason: "删除文件",
    resolved: resolvePath(root, "a.txt", { intent: "write", create: true }),
  });
  // 没有授权时：delete 一律 ask
  assert.equal(decide(op).verdict, "ask");
  // 一次性授权后：allow
  assert.equal(decide(op, undefined, new Set([abs])).verdict, "allow");
});

test("preApproved 不能越过 deny：越界路径即使被预先授权仍然拒绝", async () => {
  const { decide, classify } = await import("../src/policy.js");
  const { resolvePath } = await import("../src/guard.js");
  const resolved = resolvePath(root, "../outside.txt", { intent: "write", create: true });
  const op = classify({
    path: "../outside.txt", action: "create", before: "", after: "x", reason: "",
    resolved,
  });
  // 即使把解析出的绝对路径塞进 preApproved，deny 依然优先
  const d = decide(op, undefined, new Set([resolved.abs]));
  assert.equal(d.verdict, "deny");
});

test("preApproved 不能越过 deny：受保护路径即使被预先授权仍然拒绝", async () => {
  const { decide, classify } = await import("../src/policy.js");
  const { resolvePath } = await import("../src/guard.js");
  const resolved = resolvePath(root, ".git/config", { intent: "write", create: true });
  const op = classify({
    path: ".git/config", action: "edit", before: "", after: "x", reason: "",
    resolved,
  });
  const d = decide(op, undefined, new Set([resolved.abs]));
  assert.equal(d.verdict, "deny");
});

test("preApproved 不影响 approved 的既有语义", async () => {
  const { decide, classify } = await import("../src/policy.js");
  const { resolvePath } = await import("../src/guard.js");
  const abs = path.join(root, "package.json");
  const op = classify({
    path: "package.json", action: "create", before: "", after: "{}", reason: "",
    resolved: resolvePath(root, "package.json", { intent: "write", create: true }),
  });
  // 新建配置类文件默认 ask
  assert.equal(decide(op).verdict, "ask");
  // approved（always）放行
  assert.equal(decide(op, new Set([abs])).verdict, "allow");
  // 只给 preApproved 也放行（一次性）
  assert.equal(decide(op, undefined, new Set([abs])).verdict, "allow");
});
