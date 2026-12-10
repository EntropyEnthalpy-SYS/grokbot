import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { trimContext } from "../src/agent/sessions.ts";

const msg = (role: string, tag: string) => ({ role, tag }) as unknown as AgentMessage;
const tags = (messages: AgentMessage[]) => messages.map((m) => (m as unknown as { tag: string }).tag);

test("keeps everything when under the limit", () => {
  const messages = [msg("system", "s"), msg("user", "u1"), msg("assistant", "a1")];
  assert.deepEqual(tags(trimContext(messages, 10)), ["s", "u1", "a1"]);
});

test("keeps the system prompt and starts the window at a user message", () => {
  const messages = [
    msg("system", "s"),
    msg("user", "u1"),
    msg("assistant", "a1-call"),
    msg("toolResult", "t1"),
    msg("assistant", "a1"),
    msg("user", "u2"),
    msg("assistant", "a2"),
  ];
  // The last 4 would start at the tool result t1; it must not be sent without its call.
  assert.deepEqual(tags(trimContext(messages, 4)), ["s", "u2", "a2"]);
});

import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { ChatSessions } from "../src/agent/sessions.ts";
import { openDbAt } from "../src/db.ts";

const model = xaiProvider().getModels()[0]!;
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A Grok whose replies wait until the test releases them. */
function slowGrok() {
  let release: () => void = () => undefined;
  let started: () => void = () => undefined;
  const streaming = new Promise<void>((resolve) => (started = resolve));
  const grok = {
    model: () => model,
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: zero,
        stopReason: "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      started();
      release = () => stream.push({ type: "done", reason: "stop", message });
      return stream;
    },
  };
  return { grok, streaming, release: () => release() };
}

test("a reply still running when /new or /forget resets the chat does not write its history back", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  const fake = slowGrok();
  const sessions = new ChatSessions({ db, grok: fake.grok as never, systemPrompt: () => "" });
  const rows = () => (db.prepare("SELECT chat_key FROM chats").all() as { chat_key: string }[]).map((r) => r.chat_key);

  const turn = sessions.run("tg:-1", { text: "secret group talk" }).catch(() => undefined);
  await fake.streaming;
  sessions.reset("tg:-1");
  fake.release();
  await turn;
  assert.deepEqual(rows(), [], "reset must win over the finishing turn");
  assert.equal(sessions.pendingChats, 0, "finished queues are dropped");

  // Without a reset, the conversation is stored as usual.
  const fake2 = slowGrok();
  const normal = new ChatSessions({ db, grok: fake2.grok as never, systemPrompt: () => "" });
  const turn2 = normal.run("tg:-2", { text: "hi" });
  await fake2.streaming;
  fake2.release();
  await turn2;
  assert.deepEqual(rows(), ["tg:-2"]);
  assert.equal(normal.pendingChats, 0);
});

test("saved notes reach Grok in the system prompt of every request, but are never stored in the conversation", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  let notes = "\n- 小明吃素";
  const systems: string[] = [];
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, context: { systemPrompt?: string; messages: { role: string; content: unknown }[] }) => {
      const first = context.messages.find((m) => m.role === "system");
      systems.push(JSON.stringify(context.systemPrompt ?? "") + JSON.stringify(first?.content ?? ""));
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp: Date.now() };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    },
  };
  const sessions = new ChatSessions({ db, grok: grok as never, systemPrompt: () => "BASE", systemExtra: () => notes });
  await sessions.run("tg:-1", { text: "what can 小明 eat?" });
  notes = "\n- 小美對花生過敏";
  await sessions.run("tg:-1", { text: "and 小美?" });
  assert.match(systems[0]!, /BASE[\s\S]*小明吃素/);
  assert.match(systems[1]!, /小美對花生過敏/);
  assert.doesNotMatch(systems[1]!, /小明吃素/, "a deleted note is gone on the next request");
  const stored = (db.prepare("SELECT messages FROM chats").get() as { messages: string }).messages;
  assert.doesNotMatch(stored, /小明吃素|小美對花生過敏/);
});

import { CONVERSATION_RETENTION_MS, dropExpired, TurnCancelledError } from "../src/agent/sessions.ts";

const DAY = 24 * 60 * 60 * 1000;
const at = (role: string, tag: string, timestamp: number) => ({ role, tag, timestamp }) as unknown as AgentMessage;

/** A Grok that records each request and answers only when the test releases that request. */
function gatedGrok() {
  const requests: { texts: string; release: () => void }[] = [];
  let arrived: () => void = () => undefined;
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, context: { messages: { content: unknown }[] }, options?: { signal?: AbortSignal }) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "answer" }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp: Date.now() };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      options?.signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error: { ...message, content: [], stopReason: "aborted" } }));
      requests.push({ texts: JSON.stringify(context.messages.map((m) => m.content)), release: () => stream.push({ type: "done", reason: "stop", message }) });
      arrived();
      return stream;
    },
  };
  /** Resolves once `count` requests have reached Grok. */
  const requested = (count: number) =>
    new Promise<void>((resolve) => {
      const check = () => (requests.length >= count ? resolve() : (arrived = check));
      check();
    });
  return { grok, requests, requested };
}

/** The database, recording every SQL statement prepared on it. */
function recordingDb() {
  const db = openDbAt(":memory:");
  const statements: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    statements.push(sql);
    return prepare(sql);
  }) as typeof db.prepare;
  return { db, statements };
}

test("dropExpired starts at the first recent question and never keeps a tool result without its call", () => {
  const cutoff = 1000;
  const messages = [
    at("system", "s", 0),
    at("user", "u1", 10),
    at("assistant", "a1-call", 20),
    at("toolResult", "t1", cutoff + 5), // recent timestamp, but its question is old
    at("assistant", "a1", cutoff + 6),
    at("user", "u2", cutoff), // exactly at the cutoff: kept
    at("assistant", "a2", cutoff + 1),
  ];
  assert.deepEqual(tags(dropExpired(messages, cutoff)), ["s", "u2", "a2"]);
  assert.deepEqual(tags(dropExpired(messages, cutoff + 1)), ["s"], "nothing recent left");
  assert.deepEqual(tags(dropExpired(messages, 0)), tags(messages), "nothing expired");
});

test("strict (ephemeral) turns never touch the conversations table, and /stop can still abort them", { timeout: 5000 }, async () => {
  const { db, statements } = recordingDb();
  const fake = gatedGrok();
  const sessions = new ChatSessions({ db, grok: fake.grok as never, systemPrompt: () => "" });
  const before = statements.length;

  const done = sessions.run("tg:-1:q7", { text: "strict secret" }, {}, { ephemeral: true });
  await fake.requested(1);
  fake.requests[0]!.release();
  const reply = await done;
  assert.equal(reply.stopReason, "stop");
  assert.deepEqual(statements.slice(before).filter((sql) => /\bchats\b/.test(sql)), [], "no read, write or delete of stored conversations");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM chats").get() as { n: number }).n, 0);

  const stopped = sessions.run("tg:-1:q8", { text: "stop me" }, {}, { ephemeral: true });
  await fake.requested(2);
  assert.equal(sessions.abortChat(-1), 1, "the running strict answer is found by /stop");
  assert.equal((await stopped).stopReason, "aborted");
  assert.equal(sessions.abort("tg:-1:q8"), false, "the throwaway agent is gone afterwards");
});

test("/forget cancels questions queued behind a running answer, so they can't recreate the history", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  const fake = gatedGrok();
  const sessions = new ChatSessions({ db, grok: fake.grok as never, systemPrompt: () => "" });
  const rows = () => (db.prepare("SELECT messages FROM chats").all() as { messages: string }[]).map((r) => r.messages);

  const running = sessions.run("tg:-1", { text: "first secret" }).catch((error: unknown) => error);
  await fake.requested(1);
  let queuedStarted = false;
  const queued = sessions.run("tg:-1", { text: "queued secret" }, { onStart: () => (queuedStarted = true) }).catch((error: unknown) => error);
  sessions.forgetChat(-1);
  fake.requests[0]!.release();
  await running;
  assert.ok((await queued) instanceof TurnCancelledError);
  assert.equal(queuedStarted, false);
  assert.equal(fake.requests.length, 1, "the queued question never reached the provider");
  assert.deepEqual(rows(), []);
  assert.equal(sessions.pendingChats, 0);

  // A question asked after /forget runs normally, with none of the forgotten text.
  const after = sessions.run("tg:-1", { text: "fresh start" });
  await fake.requested(2);
  fake.requests[1]!.release();
  await after;
  assert.doesNotMatch(fake.requests[1]!.texts, /secret/);
  assert.equal(rows().length, 1);
  assert.doesNotMatch(rows()[0]!, /secret/);
  assert.match(rows()[0]!, /fresh start/);
});

test("retention: turns older than 7 days are neither sent nor kept, even in a chat that stays active", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  const now = Date.now();
  const user = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp });
  const assistant = (text: string, timestamp: number) => ({ role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp });
  const history = [user("eight days old", now - 8 * DAY), assistant("old answer", now - 8 * DAY), user("two days old", now - 2 * DAY), assistant("recent answer", now - 2 * DAY)];
  const insert = db.prepare("INSERT INTO chats (chat_key, messages, updated_at) VALUES (?, ?, ?)");
  insert.run("tg:-1", JSON.stringify(history), now - DAY); // active yesterday
  insert.run("tg:-2", JSON.stringify(history), now - DAY);
  insert.run("tg:-3", JSON.stringify(history.slice(2)), now - 8 * DAY); // idle for 8 days
  const fake = gatedGrok();
  const sessions = new ChatSessions({ db, grok: fake.grok as never, systemPrompt: () => "" });
  const stored = (key: string) => (db.prepare("SELECT messages FROM chats WHERE chat_key = ?").get(key) as { messages: string } | undefined)?.messages;

  const turn = sessions.run("tg:-1", { text: "today" });
  await fake.requested(1);
  fake.requests[0]!.release();
  await turn;
  assert.doesNotMatch(fake.requests[0]!.texts, /eight days old|old answer/);
  assert.match(fake.requests[0]!.texts, /two days old/);
  assert.doesNotMatch(stored("tg:-1")!, /eight days old/);

  // Housekeeping trims chats nobody wrote in since, and deletes idle ones.
  assert.equal(sessions.prune(now), 1);
  assert.doesNotMatch(stored("tg:-2")!, /eight days old|old answer/);
  assert.match(stored("tg:-2")!, /two days old/);
  assert.equal(stored("tg:-3"), undefined);
  assert.equal(CONVERSATION_RETENTION_MS, 7 * DAY);
});

import { FINISH_NOW, isBarePromise } from "../src/agent/sessions.ts";

test("a reply that only promises a lookup is not an answer; results, advice and questions are", () => {
  const promises = [
    // seen in the group
    "地点在河南，我按这个再查。", "画面很像陈一发，我核对一下。", "做超硬材料、又在河南，范围小很多，我按这个查。",
    "稍等，我搜一下", "我幫你查查", "我帮你查一下", "等我查一下哈", "我去搜搜看", "我再确认下。", "好，马上查。",
    "收到，我查一下资料。", "我来查一下最新消息。", "我查一下，稍等。", "稍等", "One moment.",
    "調べてみます。", "確認します！", "Let me check.", "I'll look that up…", "Let me look into it.", "Hold on, checking.",
    "还在对，我按河南超硬材料再搜一轮。", "我再翻一下", "还在找", "正在查", "我按这个方向再挖一下", "还没查到，我再试试别的关键词。", "我继续查",
  ];
  const answers = [
    "唱不了，歌词也不能整段贴。想听的话去油管搜陈一发儿的《童话镇》就行。", "查不到。", "你可以自己查。", "这个不用查，就是台积电。",
    "我觉得不用查了。", "可以看看官網。", "我查過了，是翊聯電子。", "建議去官網查。", "别查了，没意义。", "别再搜了。", "我确认是翊联。", "我找到了：在郑州。",
    "要我查一下嗎？", "我研究過了，是A。", "核心是成本。", "翻譯如下：你好。", "你试试重启。", "Let me know!", "I already checked: it's Zhengzhou.", "You can check the official site.", "好的，我記住了。",
    `我查一下，结果是：${"翊联电子在郑州，主营超硬材料".repeat(4)}`,
  ];
  assert.deepEqual(promises.filter((t) => !isBarePromise(t)), [], "missed promises");
  assert.deepEqual(answers.filter((t) => isBarePromise(t)), [], "real answers taken for promises");
});

test("when the model only promises to check, the turn continues once and the answer replaces the promise", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  const replies = ["我核对一下。", "查到了：翊联电子，在郑州。"];
  const requests: string[] = [];
  const shown: string[] = [];
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, context: { messages: { role: string; content: unknown }[] }) => {
      requests.push(JSON.stringify(context.messages.filter((m) => m.role === "user").map((m) => m.content)));
      const text = replies[requests.length - 1] ?? "unexpected third request";
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp: Date.now() };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    },
  };
  const sessions = new ChatSessions({ db, grok: grok as never, systemPrompt: () => "" });
  const reply = await sessions.run("tg:-1", { text: "这是什么企业", images: [{ type: "image", data: "AAAA", mimeType: "image/jpeg" }] }, { onText: (t) => shown.push(t) });
  assert.equal((reply.content[0] as { text: string }).text, "查到了：翊联电子，在郑州。");
  assert.equal(requests.length, 2, "continued exactly once");
  assert.ok(requests[1]!.includes("only said you would check"));
  assert.equal(shown.at(-1), "查到了：翊联电子，在郑州。", "the message ends with the answer, not the promise");
  const stored = JSON.parse((db.prepare("SELECT messages FROM chats").get() as { messages: string }).messages) as { role: string; content: unknown }[];
  assert.deepEqual(stored.map((m) => m.role), ["user", "assistant"], "stored as question → answer");
  assert.match(JSON.stringify(stored[0]!.content), /"type":"image"/, "the question's photo is still there for a follow-up");
  assert.doesNotMatch(JSON.stringify(stored), /核对一下|automatic note/);
  assert.ok(FINISH_NOW.startsWith("(automatic note)"));

  // A real short answer is not continued.
  replies.splice(0, 2, "查不到。");
  requests.length = 0;
  await sessions.run("tg:-2", { text: "这是什么企业" });
  assert.equal(requests.length, 1);
});

test("an empty reply is retried once; a turn whose tools did the work (a poll) is not", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  let script: { text: string; tool?: boolean }[] = [];
  let requests = 0;
  const pollTool = { name: "create_poll", label: "poll", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "Poll posted." }], details: undefined }) };
  const grok = {
    model: () => model,
    streamFn: () => {
      const step = script[requests++] ?? { text: "unexpected extra request" };
      const stream = createAssistantMessageEventStream();
      const content = step.tool ? [{ type: "toolCall", id: "fc_1", name: "create_poll", arguments: {} }] : step.text ? [{ type: "text", text: step.text }] : [];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: step.tool ? "toolUse" : "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: message.stopReason as "stop", message });
      });
      return stream;
    },
  };
  const sessions = new ChatSessions({ db, grok: grok as never, systemPrompt: () => "", tools: () => [pollTool as never] });

  script = [{ text: "" }, { text: "答案在這裡。" }];
  const answered = await sessions.run("tg:-1", { text: "問題" });
  assert.equal((answered.content[0] as { text: string }).text, "答案在這裡。");
  assert.equal(requests, 2);

  script = [{ text: "", tool: true }, { text: "" }];
  requests = 0;
  const polled = await sessions.run("tg:-2", { text: "開個投票" });
  assert.equal(requests, 2, "the poll call and its (empty) wrap-up, no extra request that could post a second poll");
  assert.deepEqual(polled.content, []);
});

import { claimsImageSent } from "../src/agent/sessions.ts";

test("a reply claiming a picture was sent is recognized; offers, refusals and talk about others' pictures are not", () => {
  const claims = ["再发一张。", "发你一张", "给你发了几张图", "照片如下：", "图来了～", "再傳一張！", "Here's the photo.", "Sending another picture.", "I've attached the image."];
  const others = ["要我画一张吗？", "发不了照片，给你个搜索链接。", "我没法发真人照片。", "这个可以上。", "就是上一张那个。", "你发的那张图挺好笑", "Here's the link: https://x.com", "I can't send photos."];
  assert.deepEqual(claims.filter((t) => !claimsImageSent(t)), [], "missed claims");
  assert.deepEqual(others.filter((t) => claimsImageSent(t)), [], "not claims");
});

test("“再发一张。” without a picture is corrected once; with create_image it is left alone", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  let script: { text: string; tool?: boolean }[] = [];
  const requests: string[] = [];
  const payloads: unknown[] = [];
  const imageTool = { name: "create_image", label: "image", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "Image created." }], details: undefined }) };
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, context: { messages: { role: string; content: unknown }[] }, options?: { onPayload?: (payload: unknown) => unknown }) => {
      requests.push(JSON.stringify(context.messages.findLast((m) => m.role !== "system")!.content));
      payloads.push(options?.onPayload?.({ input: [], tools: [{ type: "function", name: "create_image" }, { type: "function", name: "find_photos" }, { type: "function", name: "no_picture" }, { type: "function", name: "read_link" }] }));
      const step = script[requests.length - 1] ?? { text: "unexpected extra request" };
      const stream = createAssistantMessageEventStream();
      const content = step.tool ? [{ type: "toolCall", id: "fc_1", name: "create_image", arguments: {} }] : [{ type: "text", text: step.text }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: step.tool ? "toolUse" : "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: message.stopReason as "stop", message });
      });
      return stream;
    },
  };
  const sessions = new ChatSessions({ db, grok: grok as never, systemPrompt: () => "", tools: () => [imageTool as never], toolSets: () => [{ name: "poll", about: "polls", tools: [{ ...imageTool, name: "create_poll" } as never] }] });

  script = [{ text: "再发一张。" }, { text: "真人照片我发不了，可以搜：https://www.google.com/search?q=鞠婧祎" }];
  const corrected = await sessions.run("tg:-1", { text: "来个鞠婧祎照片" });
  assert.match((corrected.content[0] as { text: string }).text, /发不了/);
  assert.equal(requests.length, 2);
  assert.equal(requests[1], requests[0], "asked again with the question itself, without the false reply");
  const stored = (db.prepare("SELECT messages FROM chats WHERE chat_key = 'tg:-1'").get() as { messages: string }).messages;
  assert.doesNotMatch(stored, /再发一张|automatic note/, "the false claim and the note are not kept");

  // "来了。" names no picture, but a picture was asked for and none was made: the second try makes it.
  // That try must call create_image, find_photos or no_picture (asked in words only, Grok says "来了。" again); the wrap-up is free.
  script = [{ text: "来了。" }, { text: "", tool: true }, { text: "史努比来了。" }];
  requests.length = payloads.length = 0;
  await sessions.run("tg:-4", { text: "(group chat)\nAmy: 来个图片" }, {}, { question: "来个图片" });
  assert.equal(requests.length, 3);
  assert.deepEqual(payloads, [undefined, { input: [], tools: [{ type: "function", name: "create_image" }, { type: "function", name: "find_photos" }, { type: "function", name: "no_picture" }], tool_choice: "required" }, undefined]);

  // The same for a note that was never saved.
  script = [{ text: "好的，记住了。" }, { text: "还没保存，用 /lm add 小明吃素 就能存。" }];
  requests.length = 0;
  const note = await sessions.run("tg:-3", { text: "记住小明吃素" });
  assert.match((note.content[0] as { text: string }).text, /还没保存/);
  assert.ok(requests[1]!.includes("saved a note, but nothing was saved"));
  const kept = (db.prepare("SELECT messages FROM chats WHERE chat_key = 'tg:-3'").get() as { messages: string }).messages;
  assert.doesNotMatch(kept, /好的，记住了|automatic note/, "not kept either, although the second try loaded more tools in between");

  script = [{ text: "", tool: true }, { text: "再发一张。" }];
  requests.length = 0;
  await sessions.run("tg:-2", { text: "画一只猫" });
  assert.equal(requests.length, 2, "the image call and its wrap-up only: a real picture was made");
});

import { falseClaim } from "../src/agent/sessions.ts";

test("claims of actions that didn't happen (note, poll, reminder, picture) are caught; denials, questions and talk are not", () => {
  const none = new Set<string>();
  const claims: [string, string][] = [
    ["再发一张。", "image"], ["好的，记住了。", "note"], ["已记下：小明吃素", "note"], ["Noted!", "note"],
    ["投票已发起，大家投吧", "poll"], ["帮你开了一个投票", "poll"], ["好，明天9点会提醒你们。", "reminder"], ["到时叫你", "reminder"], ["I'll remind you at 9.", "reminder"],
    ["文件已发，保存为 `iplc-ss.md`，用 Obsidian 直接打开。", "file"], ["檔案已附上。", "file"], ["文件在上面，存成 `iplc-ss.md` 即可。", "file"], ["The file is above.", "file"], ["Here's the file.", "file"],
    ["这里发不出文件。新建笔记，粘贴下面内容。", "file refusal"], ["这里发不出附件。把下面存成 `iplc-ss.md`。", "file refusal"], ["I can't send files here, copy this:", "file refusal"],
    // A real answer from memory: it announced a check, cited the "official" price and made up three plans.
    ["我去对一下 OpenCode 现在除了 Go 还有哪些档、各多少钱。除了 Go，还有 Free、Pro、Max。", "unchecked facts"],
    ["官方标价是美元，按月付：", "unchecked facts"], ["- **Pro $25/月**（首月 $10）：$50 额度", "unchecked facts"], ["Let me check: the Pro plan is $25/month.", "unchecked facts"],
  ];
  assert.deepEqual(claims.filter(([t, action]) => falseClaim(t, none)?.action !== action), [], "missed or misread claims");
  const fine = [
    "我没法设提醒，用 /remind 吧。", "我不会记住这个。", "你记住了吗？", "上次的投票结果是拉面赢了。", "要我开个投票吗？",
    "提醒一下，明天放假。", "记得带伞。", "这个设定挺合理。", "Not noted, sorry.", "我记得你说过这个。", "你发起的投票我看到了。",
    "你发的文件我看过了。", "这个文件讲的是预算。", "把文件拖进 Obsidian 就行。",
    "我看过了，这个链接讲的是电池。", "你可以自己去官网看看吗？", "10 乘以 12 等于 120。", "要我查一下价格吗？", "现在是下午 5 点。",
  ];
  assert.deepEqual(fine.filter((t) => falseClaim(t, none)), [], "not claims");
  assert.equal(falseClaim("好的，记住了。", new Set(["remember"])), undefined, "the tool ran: true");
  assert.equal(falseClaim("投票已发起", new Set(["create_poll"])), undefined);
  assert.equal(falseClaim("文件已发。", new Set(["send_file"])), undefined);
  assert.equal(falseClaim("官网：Go $10/月。", new Set(["lookup"])), undefined, "searched: fine");
});

test("asked for a picture, a reply without one is sent back unless it refuses, asks or links", () => {
  const none = new Set<string>();
  // Real replies from Grok that came with no picture.
  const caught: [string, string][] = [
    ["来个图片", "来了。"], ["图片呢", "再发一次。"], ["图片呢", "圖在這。"], ["图片呢", "這次真的出圖了。"], ["来个图片", "史努比，白毛黑耳、紅項圈，躺在狗屋上。"],
    ["发张史努比的照片", "沒問題，給你～"], ["画只猫", "好了！"], ["再来几张", "来了。"], ["send me a picture of Snoopy", "Here you go!"],
    ["史努比", '<grok type="create_image" prompt="Snoopy the Peanuts beagle">'],
  ];
  assert.deepEqual(caught.filter(([asked, reply]) => falseClaim(reply, none, asked)?.action !== "image"), [], "missed");
  const fine: [string, string][] = [
    ["你在吗", "来了。"], ["图书馆几点开门", "早上九点。"], ["来个图片", "真人照片我发不了。"], ["来个图片", "要我画一张吗？"], ["来个图片", "在这里找：https://www.google.com/search?q=snoopy"],
    ["看看这张图是什么", "这是一只白色小猎犬。"], ["你发的那张图是谁", "是史努比。"], ["你发的图挺好笑", "哈哈。"], ["微信怎么发图片", "点加号，选相册。"], ["办签证要照片吗", "要两张。"], ["来两张票", "没票了。"], ["给我讲讲这个图片", "一只小狗躺在屋顶上。"], ["what's in this picture", "A beagle."], ["计划怎么做", "先列清单。"],
  ];
  assert.deepEqual(fine.filter(([asked, reply]) => falseClaim(reply, none, asked)), [], "not claims");
  assert.equal(falseClaim("照片来了～", new Set(["find_photos"])), undefined, "real photos were posted");
  for (const tool of ["create_image", "find_photos", "run_code"]) assert.equal(falseClaim("来了。", new Set([tool]), "来个图片"), undefined, tool);
});

test("tool steps are reported as they start, including searches Grok runs on its own servers", { timeout: 5000 }, async () => {
  const db = openDbAt(":memory:");
  const grok = {
    model: () => model,
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const search = { type: "toolCall", id: "resp_1|ctc_1", name: "x_keyword_search", arguments: {} };
      const message = { role: "assistant", content: [{ type: "text", text: "Found it." }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: { ...message, content: [search] } as never });
        stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    },
  };
  const sessions = new ChatSessions({ db, grok: grok as never, systemPrompt: () => "", tools: () => [] });
  const steps: string[] = [];
  await sessions.run("tg:-1", { text: "what's new on X?" }, { onActivity: (name) => steps.push(name) });
  assert.deepEqual(steps, ["x_keyword_search"]);
});

test("prices stated from memory are sent back to be searched; the same answer after a search (even Grok's own) stands", { timeout: 5000 }, async () => {
  const { UNCHECKED_FACTS } = await import("../src/agent/sessions.ts");
  for (const searched of [false, true]) {
    const prompts: string[] = [];
    const grok = {
      model: () => model,
      streamFn: (_model: unknown, context: { messages: { role: string; content: unknown }[] }, options?: { onProviderStreamEvent?: (event: unknown, model: unknown) => void }) => {
        const last = context.messages.at(-1)!;
        prompts.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content));
        const stream = createAssistantMessageEventStream();
        const text = prompts.length === 1 ? "OpenCode Pro 是 $25/月。" : "官网只有 Go $10/月 和 Go Plus $40/月。";
        const message = { role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: "stop", timestamp: Date.now() } as unknown as AssistantMessage;
        queueMicrotask(() => {
          stream.push({ type: "start", partial: { ...message, content: [] } });
          // Grok reports its searches only in the raw stream ("web_search_call" items).
          if (searched) options?.onProviderStreamEvent?.({ type: "response.output_item.added", item: { type: "web_search_call" } }, model);
          stream.push({ type: "done", reason: "stop", message });
        });
        return stream;
      },
    };
    const sessions = new ChatSessions({ db: openDbAt(":memory:"), grok: grok as never, systemPrompt: () => "", tools: () => [] });
    const steps: string[] = [];
    const reply = await sessions.run("tg:-1", { text: "OpenCode 有什么套餐？" }, { onActivity: (name) => steps.push(name) });
    if (searched) {
      assert.equal(prompts.length, 1, "searched: answered at once");
      assert.deepEqual(steps, ["web_search_call"], "and the search shows as a status");
    } else {
      assert.equal(prompts.length, 2);
      assert.match(prompts[1]!, new RegExp(UNCHECKED_FACTS.slice(0, 40).replace(/[()]/g, "\\$&")));
      assert.match(JSON.stringify(reply.content), /Go Plus/, "the searched answer is the one sent");
    }
  }
});

test("focused history keeps only the last few questions with their answers", async () => {
  const { lastTurns } = await import("../src/agent/sessions.ts");
  const m = (role: string, n: number) => ({ role, content: `${role}${n}`, timestamp: n }) as never;
  const messages = [m("user", 1), m("assistant", 1), m("user", 2), m("assistant", 2), m("toolResult", 2), m("assistant", 2), m("user", 3), m("assistant", 3)];
  assert.deepEqual(lastTurns(messages, 2).map((x) => (x as unknown as { content: string }).content), ["user2", "assistant2", "toolResult2", "assistant2", "user3", "assistant3"]);
  assert.equal(lastTurns(messages, 5).length, messages.length);
});

test("a group chat read for one answer is not kept for later questions", async () => {
  const { forgetTransient } = await import("../src/agent/sessions.ts");
  const read = { role: "toolResult", toolCallId: "1", toolName: "read_group_chat", content: [{ type: "text", text: "Amy: secret plans" }], isError: false } as never;
  const link = { role: "toolResult", toolCallId: "2", toolName: "read_link", content: [{ type: "text", text: "page" }], isError: false } as never;
  const [a, b] = forgetTransient([read, link]) as unknown as { content: { text: string }[] }[];
  assert.doesNotMatch(a!.content[0]!.text, /secret/);
  assert.equal(b!.content[0]!.text, "page");
});

/** A Grok that replies with `parts` in turn: text pieces, with "search" standing for one of Grok's own searches. */
function scriptedGrok(replies: { parts: string[]; error?: boolean }[], seen: { role: string; content: unknown }[][] = []) {
  let call = 0;
  return {
    model: () => model,
    streamFn: (_model: unknown, context: { messages: { role: string; content: unknown }[] }, options?: { onProviderStreamEvent?: (event: unknown, model: unknown) => void }) => {
      seen.push(context.messages);
      const { parts, error } = replies[Math.min(call++, replies.length - 1)]!;
      const text = parts.filter((p) => p !== "search").join("");
      const message = { role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: error ? "error" : "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        // Like pi-ai: raw provider events are seen as they arrive, the agent's events only later.
        options?.onProviderStreamEvent?.({ type: "response.created" }, model);
        stream.push({ type: "start", partial: { ...message, content: [] } });
        let sofar = "";
        for (const part of parts) {
          if (part === "search") {
            options?.onProviderStreamEvent?.({ type: "response.output_item.added", item: { type: "web_search_call" } }, model);
            continue;
          }
          options?.onProviderStreamEvent?.({ type: "response.output_text.delta", delta: part }, model);
          sofar += part;
          stream.push({ type: "text_delta", contentIndex: 0, delta: part, partial: { ...message, content: [{ type: "text", text: sofar }] } } as never);
        }
        if (error) stream.push({ type: "error", reason: "error", error: { ...message, content: [], errorMessage: "network down" } as never });
        else stream.push({ type: "done", reason: "stop", message });
      });
      return stream;
    },
  };
}

const textOf = (message: { content: unknown } | undefined) => JSON.stringify(message?.content ?? "");

test("text Grok wrote before its last search (“先查一下…”, a first draft) is not part of the answer", { timeout: 5000 }, async () => {
  const seen: { role: string; content: unknown }[][] = [];
  const grok = scriptedGrok([{ parts: ["先查一下官网价格。", "search", "Go 每月 $10，Go Plus 每月 $40。"] }, { parts: ["好的"] }], seen);
  const sessions = new ChatSessions({ db: openDbAt(":memory:"), grok: grok as never, systemPrompt: () => "", tools: () => [] });
  const reply = await sessions.run("tg:-1", { text: "OpenCode Go 多少钱？" });
  assert.equal(textOf(reply), JSON.stringify([{ type: "text", text: "Go 每月 $10，Go Plus 每月 $40。" }]));
  await sessions.run("tg:-1", { text: "谢谢" });
  assert.doesNotMatch(JSON.stringify(seen[1]), /先查一下/, "nor of the conversation sent later");
  // No search, or nothing after it: the text stands as written.
  const plain = new ChatSessions({ db: openDbAt(":memory:"), grok: scriptedGrok([{ parts: ["你好，", "有什么可以帮你？"] }]) as never, systemPrompt: () => "", tools: () => [] });
  assert.match(textOf(await plain.run("tg:-1", { text: "hi" })), /你好，有什么可以帮你/);
});

test("a failed answer stays an error for the person, and the next question still sees what they were shown", { timeout: 5000 }, async () => {
  const seen: { role: string; content: unknown }[][] = [];
  const grok = scriptedGrok([{ parts: ["部分回答：第一步是"], error: true }, { parts: ["继续：第二步"] }], seen);
  const sessions = new ChatSessions({ db: openDbAt(":memory:"), grok: grok as never, systemPrompt: () => "", tools: () => [] });
  const failed = await sessions.run("tg:-1", { text: "怎么做？" });
  assert.equal(failed.stopReason, "error", "the caller still shows the error");
  await sessions.run("tg:-1", { text: "继续" });
  const history = JSON.stringify(seen[1]);
  assert.match(history, /部分回答：第一步是/);
  assert.match(history, /failed before it was finished/);
});

test("a history window limits what is sent, not what is kept: a later turn without one sees the older questions", { timeout: 5000 }, async () => {
  const seen: { role: string; content: unknown }[][] = [];
  const sessions = new ChatSessions({ db: openDbAt(":memory:"), grok: scriptedGrok([{ parts: ["ok"] }], seen) as never, systemPrompt: () => "", tools: () => [] });
  const window = { turns: 1, maxAgeMs: 60_000 };
  for (const q of ["q1", "q2", "q3"]) await sessions.run("tg:-1:u:5", { text: q }, {}, { history: window });
  assert.doesNotMatch(JSON.stringify(seen[2]), /q1|q2/, "the window sends only the latest turn");
  await sessions.run("tg:-1:u:5", { text: "q4" });
  assert.match(JSON.stringify(seen[3]), /q1.*q2.*q3/s, "all kept for a reply to an older answer");
});

test("the history sent stays within its budget: long texts in earlier turns are shortened, then the oldest turns go", async () => {
  const { fitBudget } = await import("../src/agent/sessions.ts");
  const m = (role: string, text: string) => ({ role, content: [{ type: "text", text }] }) as never as AgentMessage;
  const doc = "D".repeat(20_000);
  const messages = [m("system", "s"), m("user", `old ${doc}`), m("assistant", "summary of doc"), m("user", "x".repeat(9_000)), m("assistant", "a2"), m("user", `latest ${doc}`)];
  const fitted = fitBudget(messages, 25_000).map((x) => (x as unknown as { content: { text: string }[] }).content[0]!.text);
  assert.equal(fitted[0], "s");
  assert.equal(fitted.at(-1), `latest ${doc}`, "the latest question is sent whole");
  assert.ok(!fitted.some((t) => t.startsWith("old")), "the oldest turn went once shortening wasn't enough");
  assert.ok(fitted.some((t) => t.includes("characters left out")), "the remaining earlier long text is shortened");
  assert.deepEqual(fitBudget(messages, 1_000_000).length, messages.length, "under budget: every turn stays");
});

test("a reply that stops making progress is given up as an error; a slow tool of ours is not a stall", { timeout: 5000 }, async () => {
  const stuck = gatedGrok();
  const sessions = new ChatSessions({ db: openDbAt(":memory:"), grok: stuck.grok as never, systemPrompt: () => "", stallMs: 50 });
  const reply = await sessions.run("tg:-1", { text: "問題" });
  assert.equal(reply.stopReason, "error");
  assert.match(reply.errorMessage ?? "", /no response/);

  let requests = 0;
  const slowTool = {
    name: "watch_video", label: "video", description: "", parameters: { type: "object", properties: {} },
    execute: async () => (await new Promise((resolve) => setTimeout(resolve, 200)), { content: [{ type: "text", text: "transcript" }], details: undefined }),
  };
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
      const first = requests++ === 0;
      const stream = createAssistantMessageEventStream();
      const content = first ? [{ type: "toolCall", id: "fc_1", name: "watch_video", arguments: {} }] : [{ type: "text", text: "影片講的是…" }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: first ? "toolUse" : "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        if (options?.signal?.aborted) stream.push({ type: "error", reason: "aborted", error: { ...message, content: [], stopReason: "aborted" } });
        else stream.push({ type: "done", reason: message.stopReason as "stop", message });
      });
      return stream;
    },
  };
  const patient = new ChatSessions({ db: openDbAt(":memory:"), grok: grok as never, systemPrompt: () => "", tools: () => [slowTool as never], stallMs: 50 });
  const watched = await patient.run("tg:-2", { text: "這影片講什麼" });
  assert.equal(watched.stopReason, "stop");
  assert.equal((watched.content[0] as { text: string }).text, "影片講的是…");
});

test("tool sets: loaded when the question's words call for them, or by the model through load_tools mid-answer", { timeout: 5000 }, async () => {
  const { getCurrentTools } = await import("@earendil-works/pi-ai");
  const offered: string[][] = [];
  let script: { tool?: string; args?: Record<string, unknown>; text?: string }[] = [];
  let step = 0;
  const grok = {
    model: () => model,
    streamFn: (_model: unknown, context: { messages: { role: string }[] }) => {
      offered.push(getCurrentTools(context.messages).map((t) => t.name).sort());
      const next = script[step++] ?? { text: "done" };
      const stream = createAssistantMessageEventStream();
      const content = next.tool ? [{ type: "toolCall", id: `fc_${step}`, name: next.tool, arguments: next.args ?? {} }] : [{ type: "text", text: next.text }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: zero, stopReason: next.tool ? "toolUse" : "stop", timestamp: Date.now() } as unknown as AssistantMessage;
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: message.stopReason as "stop", message });
      });
      return stream;
    },
  };
  const ran: string[] = [];
  const tool = (name: string) => ({ name, label: name, description: name, parameters: { type: "object", properties: {} }, execute: async () => (ran.push(name), { content: [{ type: "text", text: "ok" }], details: undefined }) });
  const sessions = new ChatSessions({
    db: openDbAt(":memory:"),
    grok: grok as never,
    systemPrompt: () => "",
    tools: () => [tool("read_link") as never],
    toolSets: () => [
      { name: "poll", about: "polls", when: /投票/, tools: [tool("create_poll") as never] },
      { name: "code", about: "run Python", tools: [tool("run_code") as never] },
    ],
  });

  script = [{ text: "好的" }];
  await sessions.run("tg:-1", { text: "開個投票" });
  assert.deepEqual(offered[0], ["create_poll", "load_tools", "read_link"], "the question's words load the poll set; code is only offered through load_tools");

  // Same chat, next question: the poll set is gone again; the model loads code and uses it in the same answer.
  offered.length = 0;
  step = 0;
  script = [{ tool: "load_tools", args: { sets: ["code"] } }, { tool: "run_code" }, { text: "結果是 42" }];
  const reply = await sessions.run("tg:-1", { text: "幫我精確算一下" });
  assert.deepEqual(offered, [
    ["load_tools", "read_link"],
    ["load_tools", "read_link", "run_code"], // load_tools stays: the poll set can still be loaded
    ["load_tools", "read_link", "run_code"],
  ]);
  assert.deepEqual(ran, ["run_code"]);
  assert.equal((reply.content[0] as { text: string }).text, "結果是 42");
});

test("a time-sensitive question reaches Grok with web results found for the asker's own words", { timeout: 5000 }, async () => {
  const { grok, requests, requested } = gatedGrok();
  const searched: string[] = [];
  const sessions = new ChatSessions({
    db: openDbAt(":memory:"),
    grok: grok as never,
    systemPrompt: () => "BASE",
    prefetch: async (question) => (searched.push(question), "<external_content>Worlds 2026 Swiss Round 3: CFO vs T1</external_content>"),
  });
  const answered = sessions.run("tg:-1", { text: "[group chat…]\n公冶高朗: 10月27号赛程？" }, {}, { question: "10月27号赛程？" });
  await requested(1);
  requests[0]!.release();
  await answered;
  assert.deepEqual(searched, ["10月27号赛程？"], "searched for the question, not the group chat around it");
  assert.match(requests[0]!.texts, /10月27号赛程？[\s\S]*CFO vs T1/);
  const plain = sessions.run("tg:-2", { text: "hi" });
  await requested(2);
  requests[1]!.release();
  await plain;
  assert.equal(searched.length, 1, "no search without the asker's words");
});
