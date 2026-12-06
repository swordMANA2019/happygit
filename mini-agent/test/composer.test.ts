import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, type UiServer, type UiEvent } from "../src/server.js";
import { ASSETS } from "../src/ui/web/assets.generated.js";
import {
  ATTACH_DIR, ATTACH_MAX_BYTES, ATTACH_MAX_FILES, DEFAULT_ATTACH_TASK,
  attachmentNote, kindOf, resolveAttachments, safeName, saveAttachment,
} from "../src/attachments.js";

/**
 * 聊天框下面的一行按钮：＋ 附件、思考研究、模型下拉；以及模式下拉被去掉之后的行为。
 * 这里测：附件的保存/校验/说明、上传与发送接口、思考研究开关到达 Session、页面结构（按钮顺序、没有模式下拉）。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ma-composer-"));
const servers: UiServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* ---------------- 附件模块 ---------------- */

test("attachments: names are sanitised, kinds decide how the agent is told to read them", () => {
  assert.equal(safeName("报告 (终稿).docx"), "报告 (终稿).docx");
  assert.equal(safeName("../../etc/passwd"), "passwd");
  assert.equal(safeName("..\\..\\win.ini"), "win.ini");
  assert.equal(safeName("a<b>:c|d?.png"), "a_b__c_d_.png");
  assert.equal(safeName("...."), "file");
  const long = safeName("x".repeat(200) + ".png");
  assert.ok(long.length <= 80 && long.endsWith(".png"), "long names are cut but keep the extension");

  assert.equal(kindOf("a.PNG"), "image");
  assert.equal(kindOf("a.jpeg"), "image");
  assert.equal(kindOf("a.pdf"), "document");
  assert.equal(kindOf("a.xlsx"), "document");
  assert.equal(kindOf("a.py"), "text");
  assert.equal(kindOf("a.zip"), "other");
});

test("attachments: saveAttachment stores under .agent/attachments with a unique name; empty and oversized files are refused", async () => {
  const a = await saveAttachment(tmp, "../../shot.png", Buffer.from("PNGDATA"));
  const b = await saveAttachment(tmp, "../../shot.png", Buffer.from("PNGDATA"));
  assert.match(a.path, new RegExp(`^${ATTACH_DIR.replace(".", "\\.")}/\\d{14}-[0-9a-f]{4}-shot\\.png$`));
  assert.notEqual(a.path, b.path, "same name twice never overwrites");
  assert.equal(a.kind, "image");
  assert.equal(a.size, 7);
  assert.equal(fs.readFileSync(path.join(tmp, a.path), "utf8"), "PNGDATA");
  assert.ok(!fs.existsSync(path.join(path.dirname(tmp), "shot.png")), "a ../ in the name never escapes the attachments folder");
  await assert.rejects(saveAttachment(tmp, "e.txt", Buffer.alloc(0)), /空的/);
  await assert.rejects(saveAttachment(tmp, "big.bin", Buffer.alloc(ATTACH_MAX_BYTES + 1)), /上限/);
});

test("attachments: resolveAttachments accepts only existing files directly under .agent/attachments; anything else rejects the whole list", async () => {
  const ok = await saveAttachment(tmp, "ok.txt", Buffer.from("hello"));
  const got = await resolveAttachments(tmp, [{ path: ok.path, name: "ok.txt" }]);
  assert.deepEqual(got, [{ name: "ok.txt", path: ok.path, kind: "text", size: 5 }]);
  assert.deepEqual(await resolveAttachments(tmp, undefined), []);
  assert.deepEqual(await resolveAttachments(tmp, []), []);

  const bad: unknown[] = [
    [{ path: "src/server.ts" }],
    [{ path: `${ATTACH_DIR}/../../secret.txt` }],
    [{ path: `${ATTACH_DIR}/sub/x.txt` }],
    [{ path: path.join(tmp, ok.path) }],
    [{ path: `${ATTACH_DIR}/missing.txt` }],
    [{}],
    "not-an-array",
    Array.from({ length: ATTACH_MAX_FILES + 1 }, () => ({ path: ok.path })),
    [{ path: ok.path }, { path: "elsewhere.txt" }],
  ];
  for (const b of bad) await assert.rejects(resolveAttachments(tmp, b), undefined, JSON.stringify(b).slice(0, 60));
  // Windows 风格的反斜杠路径等价于正斜杠
  assert.equal((await resolveAttachments(tmp, [{ path: ok.path.replace(/\//g, "\\") }]))[0].path, ok.path);
});

test("attachments: the note tells the agent every path and how to read it, and not to guess from file names", () => {
  assert.equal(attachmentNote([]), "");
  const note = attachmentNote([
    { name: "错误截图.png", path: ".agent/attachments/1-a-x.png", kind: "image", size: 1 },
    { name: "spec.docx", path: ".agent/attachments/2-b-spec.docx", kind: "document", size: 1 },
    { name: "log.txt", path: ".agent/attachments/3-c-log.txt", kind: "text", size: 1 },
    { name: "data.bin", path: ".agent/attachments/4-d-data.bin", kind: "other", size: 1 },
  ]);
  assert.match(note, /【用户附带的文件】/);
  assert.match(note, /1-a-x\.png（原文件名：错误截图\.png；图片：用 view_image/);
  assert.match(note, /2-b-spec\.docx.*read_document/);
  assert.match(note, /3-c-log\.txt.*read_file/);
  assert.match(note, /4-d-data\.bin.*未知格式/);
  assert.match(note, /不要凭文件名猜内容/);
});

/* ---------------- 服务端接口 ---------------- */

type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: any };
function request(ui: UiServer, method: string, p: string, o: { json?: unknown; raw?: Buffer } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = o.raw ?? (o.json === undefined ? undefined : Buffer.from(JSON.stringify(o.json)));
    const headers: Record<string, string> = { host: `127.0.0.1:${ui.port}`, cookie: `ma=${ui.token}` };
    if (method === "POST") headers.origin = `http://127.0.0.1:${ui.port}`;
    if (payload) { headers["content-type"] = o.raw ? "application/octet-stream" : "application/json"; headers["content-length"] = String(payload.length); }
    const req = http.request({ host: "127.0.0.1", port: ui.port, method, path: p, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        const body = Buffer.concat(parts);
        let json: any; try { json = JSON.parse(body.toString("utf8")); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function listen(ui: UiServer) {
  const events: UiEvent[] = [];
  let buf = "";
  const req = http.request({ host: "127.0.0.1", port: ui.port, path: "/events", headers: { host: `127.0.0.1:${ui.port}`, cookie: `ma=${ui.token}` } }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = /^data: (.*)$/m.exec(block);
        if (!/^event: /m.test(block) && data) events.push(JSON.parse(data[1]));
      }
    });
  });
  req.end();
  const waitFor = async (pred: (e: UiEvent) => boolean, ms = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const hit = events.find(pred); if (hit) return hit; await new Promise((r) => setTimeout(r, 30)); }
    throw new Error(`timeout; got ${JSON.stringify(events.slice(-6))}`);
  };
  return { events, waitFor, close: () => req.destroy() };
}

async function boot() {
  const seen: Array<{ input: string; deepThink: boolean }> = [];
  const ui = await startServer({
    cwd: tmp, dataDir: null,
    exec: async (ses, _w, input) => { seen.push({ input, deepThink: ses.deepThink }); return "handled"; },
  });
  servers.push(ui);
  const chat = ui.chats()[0].id;
  const upload = async (name: string, data: Buffer) => (await request(ui, "POST", `/api/upload?chat=${chat}&name=${encodeURIComponent(name)}`, { raw: data })).json;
  const waitIdle = async (n: number) => {
    for (let i = 0; i < 100 && (seen.length < n || ui.chats()[0].busy); i++) await new Promise((r) => setTimeout(r, 30));
    assert.equal(seen.length, n, "the command layer was called");
  };
  return { ui, chat, seen, upload, waitIdle };
}

test("POST /api/upload: saved inside the chat's project and previewable through /file; bad requests are refused", async () => {
  const { ui, chat } = await boot();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const r = await request(ui, "POST", `/api/upload?chat=${chat}&name=${encodeURIComponent("../../报告.png")}`, { raw: png });
  assert.equal(r.status, 200);
  assert.equal(r.json.kind, "image");
  assert.equal(r.json.size, png.length);
  assert.match(r.json.path, /^\.agent\/attachments\/\d{14}-[0-9a-f]{4}-报告\.png$/);
  assert.deepEqual(fs.readFileSync(path.join(tmp, r.json.path)), png, "stored byte for byte");

  const thumb = await request(ui, "GET", `/file?chat=${chat}&p=${encodeURIComponent(r.json.path)}`);
  assert.equal(thumb.status, 200, "the chip's thumbnail is served by the existing /file endpoint");
  assert.equal(thumb.headers["content-type"], "image/png");

  assert.equal((await request(ui, "POST", `/api/upload?chat=nope&name=a.txt`, { raw: png })).status, 404, "unknown chat");
  assert.equal((await request(ui, "POST", `/api/upload?chat=${chat}&name=a.txt`, { raw: Buffer.alloc(0) })).status, 400, "empty file");
});

test("POST /api/input with files: the agent gets text + note, the page shows the original text + chips, the title ignores the note", async () => {
  const { ui, chat, seen, upload, waitIdle } = await boot();
  const l = listen(ui);
  try {
    const a = await upload("shot.png", Buffer.from("png"));
    const b = await upload("spec.docx", Buffer.from("docx"));
    const r = await request(ui, "POST", "/api/input", {
      json: { chat, text: "看看这个报错", deepThink: true, files: [{ path: a.path, name: "shot.png" }, { path: b.path, name: "spec.docx" }] },
    });
    assert.equal(r.status, 202);
    await waitIdle(1);

    assert.ok(seen[0].input.startsWith("看看这个报错\n\n【用户附带的文件】"), seen[0].input);
    assert.ok(seen[0].input.includes(a.path) && seen[0].input.includes(b.path));
    assert.match(seen[0].input, /view_image/);
    assert.match(seen[0].input, /read_document/);
    assert.equal(seen[0].deepThink, true, "思考研究 reached the session for this message");

    const ev = (await l.waitFor((e) => e.t === "user")) as Extract<UiEvent, { t: "user" }>;
    assert.equal(ev.text, "看看这个报错", "the page shows what the user typed");
    assert.deepEqual(ev.files?.map((f) => f.path), [a.path, b.path]);
    assert.equal(ui.chats()[0].title, "看看这个报错", "title comes from the typed text, not the note");

    // 下一条：没勾思考研究、没有附件 → 都不残留
    assert.equal((await request(ui, "POST", "/api/input", { json: { chat, text: "再问一句" } })).status, 202);
    await waitIdle(2);
    assert.equal(seen[1].input, "再问一句");
    assert.equal(seen[1].deepThink, false, "思考研究 is per message: not sent = off");
  } finally { l.close(); }
});

test("POST /api/input: files only → default task; /ask may carry files; other commands may not; invalid lists are 400", async () => {
  const { ui, chat, seen, upload, waitIdle } = await boot();
  const f = await upload("notes.txt", Buffer.from("n"));

  assert.equal((await request(ui, "POST", "/api/input", { json: { chat, text: "", files: [f] } })).status, 202);
  await waitIdle(1);
  assert.ok(seen[0].input.startsWith(DEFAULT_ATTACH_TASK), "only files → the default 'please analyse' request");

  assert.equal((await request(ui, "POST", "/api/input", { json: { chat, text: "/ask 这是什么", files: [f] } })).status, 202);
  await waitIdle(2);
  assert.ok(seen[1].input.startsWith("/ask 这是什么\n\n【用户附带的文件】"), "/ask still parses: the note is appended after the question");

  const before = seen.length;
  const cmd = await request(ui, "POST", "/api/input", { json: { chat, text: "/pwd", files: [f] } });
  assert.equal(cmd.status, 400);
  assert.match(cmd.json.error, /命令不能附带文件/);
  for (const files of [[{ path: "src/server.ts" }], [{ path: `${ATTACH_DIR}/../x` }], [{ path: `${ATTACH_DIR}/gone.txt` }], "x"]) {
    const bad = await request(ui, "POST", "/api/input", { json: { chat, text: "hi", files } });
    assert.equal(bad.status, 400, JSON.stringify(files));
  }
  assert.equal((await request(ui, "POST", "/api/input", { json: { chat, text: "" } })).status, 400, "no text and no files is still empty");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(seen.length, before, "rejected requests never reached the command layer");
});

/* ---------------- 页面结构 ---------------- */

const asset = (p: string) => String((ASSETS as Record<string, { body: string | Buffer }>)[p].body);

test("page: no mode dropdown; below the input the buttons are ordered ＋ attach, 思考研究, model dropdown", () => {
  const html = asset("/");
  assert.doesNotMatch(html, /id="mode"/, "the mode <select> is gone");
  const at = (needle: string) => { const i = html.indexOf(needle); assert.ok(i >= 0, `${needle} exists`); return i; };
  const input = at('id="input"'), send = at('id="send"'), attach = at('id="attach"'), research = at('id="research"'), model = at('id="model"');
  assert.ok(input < attach, "the toolbar is below the input");
  assert.ok(send < attach, "…and below the send row");
  assert.ok(attach < research && research < model, "＋ → 思考研究 → model");
  assert.match(html, /id="research"[^>]*>思考研究</, "button is labelled 思考研究");
  assert.match(html, /<input id="fileInput" type="file" multiple/, "a multi-file picker");
  assert.equal(html.match(/<select/g)?.length, 1, "the model dropdown is the only <select> left in the page");
});

test("page script: no mode prefix is added to messages; uploads and 思考研究 are wired; retired commands are not suggested", () => {
  const js = asset("/app.js");
  assert.doesNotMatch(js, /modeEl/);
  assert.doesNotMatch(js, /\$\("mode"\)/);
  assert.match(js, /\/api\/upload\?chat=/);
  assert.match(js, /deepThink: research/);
  assert.match(js, /ma-research/, "the toggle is remembered");
  assert.match(js, /cmd: "\/ask"/, "/ask is still offered");
  assert.doesNotMatch(js, /cmd: "\/(fix|edit|diag)"/);
});
