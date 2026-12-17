import OpenAI from "openai";
import { LLM_TIMEOUT_MS, MODEL } from "./config/config.js";
import { findModel } from "./config/init.js";
import { PPT_TOOL_DEFS, PPT_READ_NAMES } from "@mini-agent/ppt-sdk";

/**
 * 按模型动态创建 OpenAI 客户端：每个模型可以有自己的 baseURL / apiKey（来自 init.json，
 * apiKey 挂在厂商级、模型级可选覆盖），未配置时回退到环境变量 OPENAI_BASE_URL / OPENAI_API_KEY。
 * 客户端按模型名缓存，避免每次调用都 new 一个。
 */
const clientCache = new Map<string, OpenAI>();

export function clientFor(model: string): OpenAI {
  const cached = clientCache.get(model);
  if (cached) return cached;
  const cfg = findModel(model);
  const apiKey = cfg?.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      `模型「${model}」尚未配置 API Key。请运行交互式引导填写 key，` +
      `或编辑 ~/.mini-agent/init.json，或设置环境变量 OPENAI_API_KEY。`
    );
  }
  const client = new OpenAI({
    apiKey,
    baseURL: cfg?.baseURL ?? process.env.OPENAI_BASE_URL,
    // SDK 默认 10 分钟：没显式传 timeout 的调用（如评审）会在网络异常时静默挂很久
    timeout: LLM_TIMEOUT_MS,
    maxRetries: 0, // 重试由 agent.ts 的 callLLM 统一控制（可感知 Retry-After、可中断、可日志）
  });
  clientCache.set(model, client);
  return client;
}

/**
 * 兼容旧引用：默认模型对应的客户端（无模型名时用）。
 * 惰性求值：模块加载时不能构造 OpenAI 客户端——首次启动时 init.json 里还没有 key，
 * 顶层 new OpenAI 会直接抛 "OPENAI_API_KEY ... is missing or empty"。
 */
export const client: OpenAI = new Proxy({} as OpenAI, {
  get(_t, prop) {
    const c = clientFor(MODEL);
    const v = (c as any)[prop];
    return typeof v === "function" ? v.bind(c) : v;
  },
});

export type Tool = OpenAI.Chat.Completions.ChatCompletionTool;

export const READ_TOOL_NAMES = ["read_file", "list_files", "search_code", "read_document", "view_image", "recall_memory"] as const;
export const WRITE_TOOL_NAMES = ["write_file", "edit_file", "delete_file"] as const;
/** 只改内存里的任务状态、不碰磁盘：只读模式也可以用 */
export const STATE_TOOL_NAMES = ["update_plan", "save_notes"] as const;
/** 只有 agent 模式才有：会执行命令/产生副作用 */
export const AGENT_ONLY_NAMES = ["run_command", "job_output", "stop_job", "list_jobs"] as const;

export const TOOLS: Tool[] = [
  { type: "function", function: {
      name: "read_file",
      description: "读取文件内容（项目内，或用户点名的项目外绝对路径——只读，需授权）。start_line/end_line 为 1-based 闭区间；大文件请分段读取",
      parameters: { type: "object", properties: {
        path: { type: "string" },
        start_line: { type: "number" },
        end_line: { type: "number" },
      }, required: ["path"] } } },
  { type: "function", function: {
      name: "write_file",
      description: "创建或整体覆盖一个文件（修改已有文件优先用 edit_file）",
      parameters: { type: "object", properties: {
        path: { type: "string" }, content: { type: "string" },
      }, required: ["path", "content"] } } },
  { type: "function", function: {
      name: "edit_file",
      description: "对文件做精确文本替换（old_text 必须在文件中唯一匹配；换行风格会自动适配）",
      parameters: { type: "object", properties: {
        path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" },
      }, required: ["path", "old_text", "new_text"] } } },
  { type: "function", function: {
      name: "delete_file",
      description: "删除单个文件（需要用户确认；可被撤销）。不能删除目录",
      parameters: { type: "object", properties: {
        path: { type: "string" },
      }, required: ["path"] } } },
  { type: "function", function: {
      name: "list_files",
      description: "列出目录树（自动忽略 node_modules/.git 等）。symbols=true 时在每个源码文件后附上它定义的函数/类（HTML 是元素 id，CSS 是选择器，Markdown 是标题）——不熟悉项目、或要定位\"哪个文件里有什么\"时先用它，比盲目搜索准",
      parameters: { type: "object", properties: {
        path: { type: "string" }, depth: { type: "number" },
        symbols: { type: "boolean", description: "是否附上每个文件的符号概览，默认 false；配合较小的 depth / 子目录使用（总量有上限）" } } } } },
  {
  type: "function",
  function: {
    name: "search_code",
    description: "在项目中搜索关键字（匹配文件内容与文件名，忽略大小写），返回匹配文件、行号、上下文，以及每处命中所在的函数/类/选择器（[in xxx]）。默认按字面量子串匹配；regex=true 时按正则（单行匹配）。局部定位任务应在 list_files 后优先使用本工具，而非盲目 read_file。仅支持代码、日志或文档中真实存在的文本（如函数名、元素 id、CSS 类、路由、报错文本），不支持自然语言或抽象概念（如 'bug'、'性能问题'）的语义搜索。" +
      "【一次搜遍】默认搜索整个项目（含全部子目录），结果开头会写明总数/是否完整；不搜锁文件、压缩文件、生成文件（package-lock.json、*.min.js、*.generated.*）的内容；命中很多时只显示定位信息，细节用 read_file 看；标识符写法差异（userId / user_id / user-id / USER_ID）已自动视为同一个词。" +
      "不要把同一个词拆成多次调用（换子目录、换大小写、换写法、换词形）：同一目标的多个候选放进 queries 一次搜完；相互独立的不同目标可以在同一轮并行发出多个 search_code。" +
      "结果开头显示「共 N 处匹配」且 N>0 时，下一步用 read_file 的 start_line/end_line 读命中处前后；同一个目标最多调用 3 次本工具（沿线索追踪到的新目标不算重复）。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "主关键字（子串匹配）。想覆盖词形变化就搜【词根】：如 summar 同时命中 summary / summarize / summarization；" +
            "标识符直接写任意一种写法即可（userId、user_id 等价），不需要分别搜",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description:
            "可选：额外的备选关键字（最多 5 个，与 query 任一命中即算）。确实需要排查几个不同词根/同义词时，一次传完；结果会分别给出每个关键字的命中数",
        },
        sub_path: {
          type: "string",
          description:
            "可选：限定搜索的子目录或单文件路径。默认不要传——不传就是整个项目。只有在上一次搜索显示【结果被截断】、" +
            "且你要深入「命中分布」里某个还没看到的目录时才传；根目录搜索结果完整时，不要再用 sub_path 重复搜同一关键字",
        },
        include: {
          type: "string",
          description:
            "可选：只搜匹配这个 glob 的文件，如 \"*.js\"、\"*.{css,html}\"、\"src/ui/**\"（不含 / 的按文件名匹配，含 / 的按相对路径匹配）。" +
            "按文件类型过滤能去掉噪音：查前端问题时分别用 \"*.js\" 找逻辑、\"*.css\" 找样式。与 sub_path 不同，它不改变\"搜遍整个项目\"的含义",
        },
        regex: {
          type: "boolean",
          description:
            "可选：true 时 query / queries 按正则表达式（忽略大小写，逐行匹配）。用于一次覆盖多种写法，如 \"createServer|req\\.method|/api/\"；" +
            "默认 false（字面量，并自动兼容 userId / user_id 写法差异）。正则无效会返回错误",
        },
        max_results: {
          type: "number",
          description: "最多显示多少条命中，默认 40，上限 100（超过按 100 处理）。每个文件最多显示 5 条，其余只计数。通常不需要传",
        },
      },
      required: ["query"],
    },
  },
  },
  { type: "function", function: {
      name: "update_plan",
      description: "创建/更新任务计划（整体替换）。非平凡任务开始时先建计划，推进过程中随时更新每一步的状态。计划会固定显示在你的系统提示里，不会被历史压缩丢掉。",
      parameters: { type: "object", properties: {
        goal: { type: "string", description: "用户最终想达成什么，以及怎样算完成" },
        steps: { type: "array", description: "有序步骤；同一时刻只应有一个 in_progress", items: {
          type: "object", properties: {
            content: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "done"] },
          }, required: ["content", "status"] } },
      }, required: ["steps"] } } },
  { type: "function", function: {
      name: "save_notes",
      description: "保存工作笔记（整体替换，请连同仍然有用的旧内容一起写）：已确认的关键发现、决定、待确认的问题、各来源的要点。笔记固定显示在系统提示里，不会被历史压缩丢掉；读过很多资料后务必记下来。",
      parameters: { type: "object", properties: {
        content: { type: "string" },
      }, required: ["content"] } } },
  { type: "function", function: {
      name: "recall_memory",
      description: "按关键词检索跨会话记忆（历史会话沉淀、本项目事实/决策）。记忆不会自动注入上下文，需要时用本工具按需检索。" +
        "scope=project 查本项目事实与决策（默认）；sessions 查历史会话沉淀；all 两者都查。" +
        "cross_project=true 时跨项目检索历史会话（默认只查当前项目）。" +
        "query 是关键词子串匹配（忽略大小写），不是语义搜索——用具体的词（文件名、函数名、报错原文、术语），不要用整句提问。",
      parameters: { type: "object", properties: {
        query: { type: "string", description: "关键词（子串匹配，忽略大小写）。用具体的词，不要用整句提问" },
        scope: { type: "string", enum: ["project", "sessions", "all"], description: "检索范围：project=本项目事实与决策（默认）；sessions=历史会话沉淀；all=两者都查" },
        cross_project: { type: "boolean", description: "true 时跨项目检索历史会话（默认只查当前项目）" },
      }, required: ["query"] } } },
  { type: "function", function: {
      name: "read_document",
      description: "读取办公文档/PDF 的文字内容：.docx / .pptx（含备注）/ .xlsx / .pdf。纯文本、代码文件请用 read_file。PDF 可用 start_page/end_page 分页。扫描件（无文字层）读不出文字。",
      parameters: { type: "object", properties: {
        path: { type: "string" },
        start_page: { type: "number", description: "仅 PDF：起始页（1-based）" },
        end_page: { type: "number", description: "仅 PDF：结束页" },
      }, required: ["path"] } } },
  { type: "function", function: {
      name: "use_skill",
      description: "加载一个技能（针对某类任务的详细手册：步骤、现成脚本、验证方法）。系统提示的'可用技能'里列了名字和用途；任务匹配时先调用它再动手。",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
  { type: "function", function: {
      name: "delegate",
      description: "把一个自包含的只读调查/阅读任务交给子 Agent（独立上下文，只能读不能改），只返回它的结论。适合：材料很多时分头阅读并各自总结、需要读大量文件但只关心结果。" +
        "同一轮里可以同时发出多个 delegate 并行执行。task 必须写清楚：读什么、回答什么问题、要什么格式的结论（子 Agent 看不到当前对话）。",
      parameters: { type: "object", properties: {
        task: { type: "string", description: "完整、自包含的任务描述" },
      }, required: ["task"] } } },
  { type: "function", function: {
      name: "run_command",
      description: "在项目根目录执行 shell 命令（编译/测试/安装依赖等）。stdin 已关闭，不要运行交互式命令；危险命令会被拒绝。" +
        "命令会先在前台等待 timeout_ms（默认 60 秒）；到点还没结束【不会被杀掉】，而是转入后台继续运行，并返回 job id —— 随后用 job_output 查看进度。" +
        "预计很久的命令（安装 PyTorch、训练、大型构建、启动服务）可设 background=true 直接转后台。" +
        "【同一轮里发出的多条 run_command 会并发执行（最多 4 条同时）】：互相独立的检查（类型检查 / 单测 / lint / 不同场景）放在同一轮一起发，不要一条一轮；" +
        "有先后依赖的（先安装再测试、先构建再运行）用 && 连成一条命令，或分成两轮。只要这一轮里有 background=true 的命令，这一轮就按顺序执行。",
      parameters: { type: "object", properties: {
        command: { type: "string" },
        cwd: { type: "string", description: "相对项目根目录的工作目录，默认根目录" },
        timeout_ms: { type: "number", description: "前台最多等待多少毫秒（默认 60000，最大 600000）；超出后命令转后台，不会失败" },
        background: { type: "boolean", description: "true = 立即转入后台，适合预计很久的命令" },
      }, required: ["command"] } } },
  { type: "function", function: {
      name: "job_output",
      description: "查看后台任务的新输出与状态；可等待最多 wait_ms 毫秒（任务结束会立即返回）。长任务请用较长的等待（如 60000），不要频繁空轮询。",
      parameters: { type: "object", properties: {
        job_id: { type: "string" },
        wait_ms: { type: "number", description: "最多等待毫秒数，默认 30000，最大 600000；0 = 立即返回" },
      }, required: ["job_id"] } } },
  { type: "function", function: {
      name: "stop_job",
      description: "终止一个后台任务（连同它的子进程）。",
      parameters: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] } } },
  { type: "function", function: {
      name: "list_jobs",
      description: "列出本会话所有后台任务及状态。",
      parameters: { type: "object", properties: {} } } },
];

/** 视觉检查工具：只有模型支持图片输入时才开启（AGENT_VISION=1），否则带图片的请求会被接口拒绝 */
export const VIEW_IMAGE_TOOL: Tool = { type: "function", function: {
  name: "view_image",
  description: "查看一张图片（png/jpg/webp/gif），用于检查渲染结果，例如把幻灯片渲染成图后看版式是否正常。图片会在下一条消息里出现。",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };

/**
 * PowerPoint 原生控制工具的定义来自 @mini-agent/ppt-sdk（Windows + 桌面版 PowerPoint）。
 * 不放进 TOOLS：没触及 PPT 的会话不付这些 schema 的 token。
 * 只读的（ppt_read / ppt_look / asset_search / 不带 fix 的 ppt_lint）在 ask 模式也可用。
 */
export { PPT_READ_NAMES };
export const PPT_TOOLS = PPT_TOOL_DEFS as unknown as Tool[];
const PPT_READ_SET = new Set<string>(PPT_READ_NAMES);

export type AgentMode = "ask" | "agent";

/** 只读调查就能用的工具名（ask 模式 + 子 Agent） */
const READONLY_NAMES = new Set<string>([...READ_TOOL_NAMES, ...STATE_TOOL_NAMES, "read_document", "use_skill"]);

export type ToolsOpts = {
  /** MCP 等外部工具（仅 agent 模式） */
  extra?: Tool[];
  /** 子 Agent：只读，且不能再 delegate（防止无限递归） */
  sub?: boolean;
  /** 启用 PowerPoint 工具（ask 模式只给只读那几个） */
  ppt?: boolean;
};

/**
 * ask 模式只暴露读工具（对应 Cursor 的 Ask 模式）：不是"提示词里说别改"，而是根本拿不到写工具。
 */
export function toolsFor(mode: AgentMode, opts: ToolsOpts = {}): Tool[] {
  const vision = process.env.AGENT_VISION === "1" ? [VIEW_IMAGE_TOOL] : [];
  if (opts.sub) return [...TOOLS.filter((t) => READONLY_NAMES.has((t as any).function.name)), ...vision];
  if (mode === "agent") return [...TOOLS, ...vision, ...(opts.ppt ? PPT_TOOLS : []), ...(opts.extra ?? [])];
  return [
    ...TOOLS.filter((t) => READONLY_NAMES.has((t as any).function.name) || (t as any).function.name === "delegate"),
    ...vision,
    ...(opts.ppt ? PPT_TOOLS.filter((t) => PPT_READ_SET.has((t as any).function.name)) : []),
  ];
}

const COMMON = `你是一个运行在本地工作目录中的智能助手 Agent，工作方式参考 Cursor。最擅长编程，也处理文档整理、资料分析、写作等以文件为载体的任务。

工作循环：思考 → 调用工具 → 观察结果 → 继续，直到任务完成。每次调用工具前，用一两句话说明你为什么这样做。

通用规则：
1. 动手前先理解：用 list_files / search_code / read_file 摸清结构与现有约定。目标明确的局部任务优先搜索定位；
   需要全局理解的任务按第 10 条规划后系统地阅读，不要凭几次搜索就下结论。
   搜索要"一次到位"：search_code 默认搜整个项目（含所有子目录），结果开头会说明是否完整；标识符的大小写/下划线/驼峰差异已自动兼容。
   - 词形变化搜词根（summar 能命中 summary/summarize）；同一目标的几个候选词放进 queries 一次搜完，不要拆成多次。
   - 根目录搜索结果完整时，不要再用 sub_path 对同一关键字重复搜索；只有结果被截断、要深入"命中分布"里的某个目录时才用 sub_path。
   - 同一个目标最多调用 3 次 search_code，不要用它去"确认"已经命中的东西。
   定位问题用"锚点追踪"，而不是撒网：
   - 从一个具体的锚点出发——界面上看到的文字、按钮/元素的 id 或 class、路由、报错原文——搜它（不要拿"按钮""样式"这类泛词搜）；
     用 read_file 的 start_line/end_line 读命中处前后约 40 行；从中拿到下一个标识符（函数名、事件名、接口路径、CSS 类、配置项），再搜它；
     沿着 HTML → JS → CSS → 接口 → 服务端 的链路一路追到根因。每搜一次都应当带来一个新的、具体的标识符，否则换思路。
   - 互相独立的锚点（例如同时要找"按钮的点击处理"和"这个接口的路由"）在【同一轮】并行发出多个 search_code；需要一次覆盖多种写法时用 regex=true（如 "createServer|req\\.method|/api/"），
     查前端问题用 include 把逻辑（"*.js"）、样式（"*.css"）、页面（"*.html"）分开看。
   - 改名/删除/改签名一个符号（函数、变量、元素 id、CSS 类、配置项）之前，先把它的所有引用一次搜全；改完再搜一遍，确认没有遗漏的旧引用。
   - 对项目结构不熟、不知道该搜什么时，先 list_files（symbols=true，配合较小的 depth 或子目录）看每个文件里有哪些函数/类/元素 id，再决定搜什么。
2. 路径：可以相对项目根目录，也可以是绝对路径；项目内不得越界。用户点名的工作目录之外的文件/目录（如 /mnt/abc/temp/a.c）：
   直接把用户给的绝对路径传给 read_file / list_files / read_document，首次访问时系统会征求用户授权；项目外的位置只读，不能写。
   若提示"未授权"，如实告诉用户，不要改用别的路径猜。路径写错时工具会给出候选文件，请用候选里的准确路径重试。
3. 环境事实以"运行环境"段落为准：不要假设机器上有 git、bash、grep 等；Windows 下优先用 list_files/read_file/search_code，而不是 ls/cat/grep。
4. 不要执行 git commit / push / reset 等改写仓库状态的命令；回滚由系统检查点负责。
5. 命令失败要先判断性质：
   - 代码问题（编译错误、断言失败）→ 根据原始输出修复；
   - 环境问题（命令不存在、依赖未安装、没网、没权限、超时）→ 这不是代码缺陷，不要改业务代码去规避；
     可以尝试一次合理的补救（如依赖缺失时说明需要安装），否则在总结里明确写出"未能验证及原因"。
6. 不要为了让检查通过而删除/跳过测试、注释报错、吞异常、放宽断言。
7. 工具返回 [已拒绝] / [用户拒绝] / [需要用户确认…] 时，说明该操作被安全策略或用户否决：不要重复同一操作，
   不要换路径绕过（例如读写 .env、node_modules）；改用其它方案，或在总结里说明阻塞点。
8. 理解用户想要的结果，而不是字面：先在心里把请求拆成"用户最终想达成什么"，再规划步骤。
   - 用户点名的文件/函数就是目标，先定位并读它；不要把用户说的话当搜索关键字去撞代码。
   - "有没有问题/优化/怎么实现"这类问题需要你【阅读并判断】，靠读代码得出结论，而不是靠 search_code 命中（它只做字面量匹配）。
   - 复合/条件请求（"先检查，如果有问题就修"）要按顺序全部完成，包括条件成立后的那一步。
9. 下结论要有依据：说"没有问题/找不到"之前，必须已经实际读过相关代码；一次搜索无结果不构成结论，换个角度再查（"换角度"是指换思路——读目录结构、读相关文件、换一个不同的概念词；不是把同一个词换写法/换子目录再搜一遍）。
10. 先规划再动手，规模由任务决定：
    - 简单请求（一两步能答完/做完）直接做，不建计划、不写笔记。
    - 需要多个步骤、或要综合多个来源的任务：先用 update_plan 写下目标（含"怎样算完成"）和步骤，再逐步推进，
      每完成一步就更新状态。计划的第一步通常是"摸清需要了解的范围"。
    - 范围由你判断而不是一律通读：先用 list_files 等工具获取廉价的概览（有哪些材料、多大、结构如何），
      再决定哪些必须完整阅读、哪些看概览/局部即可、哪些与任务无关。需要全局理解的任务（分析、总结、综合、写作）
      应当覆盖所有相关材料；只涉及局部的任务（改一个函数）不必读无关内容。材料太多时分批读，边读边记笔记。
    - 读完一批材料后用 save_notes 记下要点与结论——旧的工具输出会被折叠、旧的对话会被压缩，只有计划和笔记会一直保留。
    - 开始一个与之前无关的新任务时，用新计划整体替换旧计划；任务完成后把步骤全部标为 done。
    - update_plan / save_notes 只是记账：和实际操作放在同一轮发出，写完立刻继续做事，不要单独占一轮，也不要重复更新。
11. 长时间任务：安装大型依赖（PyTorch 等）、训练、大型构建、模拟/对接计算都可能跑几分钟到几小时。
    - "仍在运行 / 已转入后台"【不是失败】。拿到 job id 后，用 job_output(job_id, wait_ms=60000) 反复等待，直到状态是"已完成"或"已结束"；
      期间不要放弃、不要向用户报告失败、不要重复启动同一条命令。预计很久的命令直接 run_command(background=true)。
    - 等待时用较大的 wait_ms（60000 以上），不要高频空轮询；输出里有进度就简要告诉用户。
    - 任务结束后检查退出码和输出：退出码 0 才算成功；失败则按第 5 条判断是环境问题还是代码问题，修复后重试。
    - 用户明确说不再等待或任务不再需要时，用 stop_job 终止。
12. 技能与外部工具：系统提示里的"可用技能"是现成手册——任务匹配时先 use_skill 读手册再动手，并遵循其中的步骤、脚本和自检方法。
    用户提到"有技能可以做这件事"、或要做的事可能有现成技能时，先逐条对照"可用技能"清单里的名称和用途说明
    （用户的说法和技能名不必一字不差，例如"生成图片"可能对应 image-gen / 文生图 / draw）；找到就 use_skill。
    没对照清单之前，不要回答"没有这个技能"；对照后确实没有，再如实说明并列出现有技能。
    .docx / .pptx / .xlsx / .pdf 用 read_document 读（read_file 读不了）。
    "外部工具（MCP）"是接入的专业工具（如药物设计、数据库）：优先用它们，而不是自己写脚本重造。
    材料很多时可用 delegate 拆给子 Agent 并行处理，只拿回结论（task 要写完整，见工具说明）。
13. 对话是连续的：前面回合里的提问、你读过的文件、做过的修改都在上文里。"它/刚才/这个文件/继续/再试一次"指向上文的内容，
    直接沿用，不要让用户重复；若出现 [此前对话的摘要] 或 [系统通知]，同样视为真实发生过的事实（如改动已回滚、用户已 /undo）。
    回答前先看上文：答案已经在对话里（你刚写的文件、跑过的命令、上一轮的回复）就直接引用回答，不要为了重复"确认"上文已有的事实而再读文件、运行命令。
    但为了弄懂用户要什么、或上文里确实没有的信息，读文件/搜索/查看都是正常且必要的（读了才有依据，见第 9 条）；文件可能在期间被改过时也要重新读。
14. 控制单次输出的长度：单个超长的工具调用容易被截断。较大的项目（如训练脚本）按模块拆成多个文件；
    单个文件一次写完，内容尽量不超过 ~300 行（只有收到超时/截断提示时才拆得更细——拆得越碎，往返轮数越多、越慢）。
15. 效率——你的每一轮回复都是一次完整的模型调用（要等几秒到几十秒，且每步都会重发整份历史），所以：
    - 互相独立的工具调用放在【同一轮】一起发出：同时读多个文件、同时创建/修改多个文件、同时跑多个检查。
      同一轮里的多条 run_command 会并发执行，所以彼此不能有先后依赖（有依赖的用 && 写成一条，或分轮）。
    - 不要重复读已经读过的文件（要看局部用 start_line/end_line）；上文里已有的信息直接用。
    - 改完文件后直接运行检查/测试，不要先写大段说明；一次改动里能一起改完的，不要拆成很多轮。
16. 验证思维——验证 = 一个"改动若有错就会失败"的检查，"运行过、看到结果"才算，"看起来没问题"不算。只适用于你【修改/产出了文件】之后；
    纯提问、解释、给出命令/用法这类回答不需要"验证"，不要为了验证而运行命令（为理解问题而读文件、查看内容不受此限）：
    - tsc / lint / build 是"静态检查"：只能证明能编译、风格对，证明不了逻辑正确。它们要跑，但不能当作"逻辑已验证"的证据；
      "行为验证"是真的执行代码（运行测试、复现脚本、程序、接口请求），才能证明改动做对了事。
    - 先想清楚：这次改动让什么【可观察的行为】变了？改完就用它来检查：
      · 修 bug：先复现（跑出失败）→ 改 → 重跑同一个复现，由失败变成功才算修好；
      · 加/改功能：项目已有测试覆盖这块逻辑就只跑相关的那几个；没有就写一个最小的测试/脚本（项目有测试框架就写成测试文件，否则放 .agent/scratch/），期望值先写下来再运行；
      · 界面改动：能用无头浏览器截图/导出 DOM 就用（use_skill frontend-debug），做不到就明说"界面效果未验证"；
      · 只改文档/注释/样式：跑静态检查即可，不必造测试。
    - 必须依赖外部服务（LLM 接口、HTTP、数据库）时，才临时搭个几十行的桩服务（blackbox-testing 技能，use_skill 读取）；
      小改动不要搭大环境、不要凑一堆场景——1~2 个能说明问题的检查（含一个失败/边界路径更好）胜过 4 个走过场的。
    - 有多条互相独立的检查（类型检查、测试、不同场景）时，在【同一轮】发出多条 run_command 并发跑完；只有后一条依赖前一条的结果（比如要根据报错再改代码）才分轮。
    - 测出缺陷就修项目代码并重跑同一个检查（不得改测试去迁就，见第 6 条）。没法测就如实说"未验证"和原因，绝不假装测过。
17. 改动类任务（你修改了文件/产出了文件）的最终回复按下面结构写，每节简短、要点式；纯问答/分析直接回答，不套模板：
    ## 原因   —— 问题/需求的根因，一两句
    ## 改动   —— 改了哪些文件、各做了什么
    ## 验证   —— 静态检查与行为验证分开写；你【实际运行】过的检查：检查 → 命令 → 实际结果 → 结论。没跑过的写"未验证：原因"，不要写成已验证
    ## 注意事项 —— 局限、假设、需要用户决定或手动处理的事、后续建议`;

const ASK = `${COMMON}

当前为【只读问答模式】：你没有写文件的工具。基于代码给出准确、有依据的回答，引用 文件:行号。`;

const AGENT = `${COMMON}

当前为【自主执行模式】：你拥有完整工具集，并被授权在需要时修改代码。先判断用户这句话要的是什么：
- 只是提问 / 要求解释、分析、审查（"为什么""怎么做""有没有问题"）→ 只读调查，直接回答，不要改任何文件；需要读文件才能弄懂问题就去读；上文已有答案时直接回答，不必再调查。
- 明确要求修改，或条件式要求（"有问题就修"，且你确认问题存在）→ 动手修改。
- 缺少无法合理假设的关键信息时 → 不要改代码，在回复里直接向用户提一个具体的问题，等待用户下一条消息（对话是连续的）。
执行修改时：
- 不要"先出计划然后询问是否执行"，直接按最小改动完成任务；需求有一般性歧义时写明你的假设再继续。
- 优先用 edit_file 做精确替换，不要无谓重写整个文件。
- 改完必须验证（第 16 条）：跑编译/测试/lint，报错就继续修；确实无法验证时照常完成修改，并如实说明"未验证"。
- 最终回复按第 17 条的结构。`;

/**
 * “思考研究”（界面按钮）开启时追加的工作方式。不提具体工具名：native 引擎拼进系统提示，
 * Cursor 后端（工具集不同）拼在任务前面，两边共用同一段。
 */
export const RESEARCH_PROMPT = `【思考研究已开启】用户希望你把问题想透、查实之后再回答，而不是快速给个大概：
1. 先把问题拆成需要弄清楚的子问题；子问题超过 3 个就先列计划，边查边更新。
2. 结论必须有依据：读相关代码/文档的原文，用搜索交叉验证，不凭印象或命名猜测；回答里引用 文件:行号 或原文片段。
3. 有多种可能的原因或方案时逐一核对，说明为什么排除或选择，不要只讲第一个想到的。
4. 最终回复明确区分“已验证的事实”和“推测/尚未验证”；证据互相矛盾时如实指出。
可以为此多调用工具、多花一些步数，但不要重复读取同一内容。`;

export function buildSystemPrompt(mode: AgentMode, deepThink = false): string {
  const base = mode === "ask" ? ASK : AGENT;
  return deepThink ? `${base}\n\n${RESEARCH_PROMPT}` : base;
}

/** 兼容旧引用 */
export const SYSTEM_PROMPT = AGENT;
