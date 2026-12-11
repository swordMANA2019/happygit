import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emitTrace, emitToolAction, emitToolObservation, isFailedObservation, isSubAgent,
  uiContext, type TraceEvent,
} from "../src/trace.js";

/** 在 uiContext 里跑 fn，收集它发出的所有 trace 事件 */
function collect(fn: () => void): TraceEvent[] {
  const events: TraceEvent[] = [];
  uiContext.run(
    { trace: (ev) => events.push(ev), say: () => {}, log: () => {} } as any,
    fn,
  );
  return events;
}

test("isSubAgent：主图 0 不算，子图 ≥1 算，缺省不算", () => {
  assert.equal(isSubAgent(0), false);
  assert.equal(isSubAgent(undefined), false);
  assert.equal(isSubAgent(null), false);
  assert.equal(isSubAgent(1), true);
  assert.equal(isSubAgent(2), true);
});

test("isFailedObservation：覆盖 native 的全部失败前缀", () => {
  for (const prefix of ["工具错误", "参数错误", "已拒绝", "命令失败", "命令已被终止", "未知工具", "已中断"]) {
    assert.equal(isFailedObservation(`[${prefix}] 细节`), true, `${prefix} 应判为失败`);
  }
  assert.equal(isFailedObservation("已写入 a.ts"), false);
  assert.equal(isFailedObservation("ok"), false);
});

test("emitToolAction：只发 action，参数截断后作为 text", () => {
  const events = collect(() => {
    emitToolAction(0, 3, { id: "c1", name: "read_file", args: { path: "a.ts" } });
  });
  assert.equal(events.length, 1, "action 和 observation 分开发，这里只有 action");
  assert.equal(events[0].kind, "action");
  assert.equal(events[0].step, 3);
  assert.equal(events[0].id, "c1");
  assert.equal(events[0].name, "read_file");
  assert.equal(events[0].text, '{"path":"a.ts"}');
});

test("emitToolObservation：只发 observation，ok 按失败前缀判定", () => {
  const events = collect(() => {
    emitToolObservation(0, 3, { id: "c1", name: "read_file" }, "[参数错误] 缺 path");
  });
  assert.equal(events.length, 1, "不能再补发一条 action（前端会多出一行空工具）");
  assert.equal(events[0].kind, "observation");
  assert.equal(events[0].step, 3);
  assert.equal(events[0].id, "c1");
  assert.equal(events[0].ok, false, "[参数错误] 必须标红");
});

test("emitToolObservation：成功结果 ok 为 true", () => {
  const events = collect(() => {
    emitToolObservation(0, 1, { id: "c1", name: "read_file" }, "文件内容");
  });
  assert.equal(events[0].ok, true);
});

test("emitToolAction / emitToolObservation：子 Agent 完全静默", () => {
  const events = collect(() => {
    emitToolAction(1, 3, { id: "c1", name: "read_file", args: {} });
    emitToolObservation(1, 3, { id: "c1", name: "read_file" }, "内容");
  });
  assert.deepEqual(events, []);
});

test("emitToolAction：超长参数被截断，不把整个文件内容推给前端", () => {
  const big = "x".repeat(5000);
  const events = collect(() => {
    emitToolAction(0, 1, { id: "c1", name: "write_file", args: { content: big } });
  });
  assert.ok(events[0].text.length < 1000, `实际长度 ${events[0].text.length}`);
  assert.ok(events[0].text.endsWith("…"));
});

test("emitTrace：thought 一次性发完整内容（与 native 一致，无 done:false 增量）", () => {
  const events = collect(() =>
    emitTrace({ kind: "thought", step: 1, text: "我先看看目录", detail: "思考过程" }),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "thought");
  assert.equal(events[0].text, "我先看看目录");
  assert.equal(events[0].detail, "思考过程");
  // 一次性事件不带 append/done：前端收到即完整，不需要等"结束信号"
  assert.notEqual(events[0].append, true);
  assert.notEqual(events[0].done, false);
});

test("emitTrace 在 uiContext 外不抛错（回落到 console）", () => {
  assert.doesNotThrow(() => emitTrace({ kind: "thought", text: "x" }));
});
