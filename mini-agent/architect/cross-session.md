# Cross-Session 记忆系统

> 对应实现：`src/memory-store.ts`（存储/提炼/检索/注入）、`src/native/memory.ts`（会话落盘）、`src/session.ts`（接线）、`src/llm.ts` + `src/tools/dispatch.ts`（recall_memory 工具）
>
> 更新（review 修复）：会话落盘实际路径为 `.agent/conversations/<sessionId>.json`；
> title 取数与 resume 回退都校验 sessionId 归属；append 沉淀补写标题行；
> distill 阈值只计对话增量。

## 一、总览示意图

```
╔════════════════════════ 写入路径（全部后台执行，失败静默）══════════════════════════╗
║                                                                                      ║
║   用户消息（每回合）                                                                  ║
║      ║                                                                               ║
║      ├─classifySignal()──▶ signals.jsonl  ★证据池★                                   ║
║      │   纯规则分类（零 LLM 成本）：                                                  ║
║      │   correction / reject / preference / praise，每条带 project 标签 + 行号        ║
║      ║                                                                               ║
║      ║ 每回合 finally（session.ts:156-161）                                           ║
║      ├──saveConversation()──▶ .agent/conversations/<sessionId>.json  ←← 会话落盘     ║
║      │                        （工具结果折叠 ≤200 字符；旧 conversation.json 兼容写） ║
║      ║                                                                               ║
║      └──memoryWriter.schedule(model, cwd, sessionId, lastSummary(), incText, incFiles)║
║             ║                                                                        ║
║             ▼  三层独立调度（同层互斥不并发，_running 集合）                          ║
║    ┌───────────────────┬────────────────────────┬──────────────────────────┐         ║
║    │ ① sessions 层     │ ② project 层           │ ③ profile 层             │         ║
║    │ 每次·零成本       │ ≥3 信号 + 30min 节流   │ 四条件·长期慢节奏        │         ║
║    │ 复用 compactor 摘要│ LLM 归纳本项目信号     │ LLM 归纳跨项目证据       │         ║
║    │ 先切掉 ledger 清单 │ 按 projectKey 隔离     │ 每条偏好须标注证据行号   │         ║
║    ▼                   ▼                        ▼  证据<2 项目→丢弃防编造   │         ║
║    sessions/<id>.md    projects/<key>/            profile.md（≤500 字）     │         ║
║    + index.json        facts.md / decisions.md    置信度 0.5+0.1×证据数      │         ║
║    title=用户首条消息                              每天衰减 ×0.95            │         ║
║                                                    <0.5 不再注入             │         ║
╚══════════════════════════════════════════════════════════════════════════════════════╝

╔════════════════════════ 读取路径 ════════════════════════════════════════════════════╗
║                                                                                      ║
║  ① 自动注入（每回合，进系统提示 extraContext，session.ts:232）                        ║
║     loadMemoryBlock(root) ──▶ profile.md 自动段（衰减后 ≥0.5 的条目）                ║
║                             + projects/<当前项目>/facts.md（标注"仅供参考"）         ║
║     ★ 历史会话永不自动注入 —— 无关 session 全量塞上下文是浪费                        ║
║                                                                                      ║
║  ② 按需检索（模型主动调 recall_memory 工具，dispatch.ts:95-99）                      ║
║     query ──▶ recallMemory(key, query, scope, cross_project)                         ║
║       scope=project  → facts.md + decisions.md                                       ║
║       scope=sessions → 先查 index.json 按 projectKey 定位，再逐文件段落级子串匹配    ║
║       scope=all      → 两者都查；cross_project=true 才允许跨项目看会话               ║
║     返回带标签的片段：[项目事实] / [项目决策] / [会话 <id>]                           ║
╚══════════════════════════════════════════════════════════════════════════════════════╝
```

### 一轮对话的完整时序

```
用户提问
  → (读) 系统提示已含 profile + facts
  → 模型干活，需要翻旧账时调 recall_memory
  → 回合结束 finally：落盘 history → schedule 三层后台写入 → 信号分类入库
  → compactor 后台摘要旧消息 → 下一回合 lastSummary() 拿到新摘要 → 沉淀 sessions
  → （短会话没有 compactor 摘要时走 distill：增量纯 IO 暂存，攒够 800 字符
     或距首条增量超 10 分钟才调一次模型蒸馏；首次出现摘要时切换到 append 并收尾暂存）
下次新会话
  → 系统提示自动带上偏好 / 事实
  → 模型按需 recall_memory 翻旧会话
```

## 二、两类"session"文件的作用（容易混淆）

| | 会话落盘 | 会话沉淀 |
|---|---|---|
| 问题 | "这个对话怎么接续？" | "这个项目之前干过什么？" |
| 文件 | `.agent/conversations/<sessionId>.json` | `~/.mini-agent/memory/sessions/<id>.md` |
| 内容 | 对话原文 JSON（工具结果折叠 ≤200 字） | 压缩摘要正文（append 路径）或蒸馏正文+【本会话改动】固定段（短会话 distill 路径） |
| 服务对象 | `/resume`（重启后恢复对话） | `recall_memory` 的检索语料 |
| 频率 | 每回合 finally 都写 | append：摘要变化时（按最后 `##` 段去重）；distill：对话增量攒够 800 字符或 10min 超窗时蒸馏 |

- **sessions/<id>.md 里的正文就是 lastSummary() 的产出**：compactor 把较早消息压缩成 `[此前对话的摘要…]` 占位消息后，`lastSummary()` 取其正文并切掉 ledger 文件清单，由 memoryWriter 写进 sessions 层——所以沉淀零额外 LLM 成本，且天然是"整场会话干了什么"的高度浓缩。
- 两者共用一个 sessionId；落盘文件（`.agent/conversations/<id>.json`）是 index title 的来源（会话标题=用户首条消息）。回退共享 conversation.json 时必须校验 sessionId 归属，否则会把别的会话的首条提问当成本会话标题（title 进索引后不再改写，错位无法自愈）。
- 旧 `conversation.json` 仍每次覆盖写（兼容旧恢复逻辑），新代码读历史时优先 per-session 文件，且回退共享文件前校验 sessionId（旧文件无该字段保持兼容）。
- 两条沉淀路径的 note 格式统一为 `# 标题` + 正文（+固定段）；append 路径遇旧文件缺标题行会在下次追加时补写。

## 三、一般场景下模型怎么用 recall_memory

recall_memory 不自动触发——记忆不会自己进上下文，模型在**需要翻旧账**时主动调用。典型触发场景：

1. **"我之前是不是做过/改过 X？"** —— 用户问历史，或模型自己怀疑重复造轮子：
   `recall_memory(query="文件名/函数名/报错原文", scope="sessions")`
2. **"这个项目的既定做法/约束是什么？"** —— 接手任务前查项目决策，避免推翻已定方案：
   `recall_memory(query="关键词", scope="project")`（查 facts + decisions）
3. **"换个项目有没有类似经验？"** —— 默认看不到别的项目，明确需要时才：
   `recall_memory(query=..., scope="sessions", cross_project=true)`

检索语义（工具 description 里已教给模型）：
- 是**关键词子串匹配**（忽略大小写），不是语义搜索——查"性能"不会命中"卡顿"，所以要用具体词：文件名、函数名、报错原文、术语，不要整句提问。
- 返回的是**段落级片段**（按空行切分后逐段匹配），每条带来源标签，命中多于 10 条时截断并提示缩小关键词。
- 定位顺序：sessions 先查 index.json 按 projectKey 过滤（不扫全目录），再逐文件匹配——几十个会话规模足够，不值得向量检索。

## 四、现状与已知问题

- **profile/facts 目前为空**：链路是通的，但信号源是规则匹配，近期使用（分析/审查类指令）攒不下信号；profile 严格触发是设计意图（用户画像需要长期使用）。
- **存量脏数据**：sessions/ 里 d6b1f5549198a652、7fac47b02be86007 两条是修复前的 ledger 污染记录、index 里有旧垃圾 title；新逻辑只对以后的写入生效，旧数据待手动清理。另有：4cfa9ea58ad52c8d 停在"（尚未提炼出正文）"占位符（短会话未达蒸馏阈值就切到了 append 路径，没有会话结束兜底）。
- `clearConversation` 仍只删旧 conversation.json，不清 `.agent/conversations/*`。
- 检索是子串匹配：查同义词不命中，关键词要具体（工具 description 已提示模型）。
- 相邻回合产出相似摘要时仍会重复追加（dedup 只比最新段前 200 字符），有 32KB 单文件上限兜底。
- sessions/*.md 里的时间戳是 UTC（toISOString），与本地钟有偏差。
