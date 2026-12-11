import { expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/index.ts";
import type { Context } from "../src/bridge.ts";
import { socketPath } from "../src/rpc.ts";

test("plugin connects, admits a watch event, routes reply, restores and disconnects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "concord-plugin-"));
  await writeFile(`${dir}/signer.json`, "{}"); // Fake daemon owns this fixture, never a real key.
  const sockets = new Set<Socket>();
  const calls: any[] = [];
  const eventID = "b".repeat(64);
  let watched = Promise.withResolvers<void>();
  let watchSocket: Socket | undefined;
  let stallCommunity = false;
  let sourceState = "current";
  let daemonVersion = "0.4.0";
  const stalled = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.trim());
      calls.push(request);
      if (request.method === "message.reply" && request.params.message === "e".repeat(64)) {
        socket.end(
          JSON.stringify({ id: request.id, error: { message: "Target not held", data: { code: "NOT_FOUND" } } }) + "\n",
        );
        return;
      }
      if (request.method === "daemon.source" && sourceState === "legacy") {
        socket.end(
          JSON.stringify({
            id: request.id,
            error: { message: "Unknown method: daemon.source", data: { code: "UNKNOWN_METHOD" } },
          }) + "\n",
        );
        return;
      }
      if (stallCommunity && request.method === "community.info") {
        stalled.resolve();
        return;
      }
      const results: Record<string, unknown> = {
        "signer.status": { type: "key", state: "ready" },
        "daemon.status": { version: daemonVersion },
        "daemon.source": {
          state: sourceState,
          ...(sourceState === "stale"
            ? { commit: "a".repeat(40), checkout: "b".repeat(40), warning: "Restart to update code." }
            : {}),
        },
        "community.info": { id: "community" },
        "channel.list": [
          { id: "channel", name: "general", accessible: true, view: "chat" },
          { id: "hidden", name: "private", accessible: false, view: "chat" },
        ],
        "nickname.set": {},
        "message.send": { id: "sent" },
        "thread.reply": { id: "sent-thread" },
        "message.reply": { id: "auto-reply", channel: "channel", thread: "root" },
        "message.list": [{ id: eventID, content: "Local context" }],
        "thread.list": [{ id: eventID, subject: "Existing topic" }],
        "thread.show": { root: { id: eventID }, replies: [] },
      };
      if (request.method === "watch") {
        watchSocket = socket;
        socket.write('{"method":"stream","params":{"id":1,"data":{"type":"ready"}}}\n');
        watched.resolve();
      } else socket.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method] }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath(dir), resolve));
  const data = new Map<string, any>();
  let command: any;
  const tools = new Map<string, any>();
  const admitted = Promise.withResolvers<any>();
  const notices: string[] = [];
  let cleanup: (() => Promise<void> | void) | void = undefined;
  const ctx = {
    options: {
      binary: "/bin/true",
      incomingHeader: "Concord development update.\nRespond only when you have something useful to add.",
      identityRoot: "./identities",
      registryRoot: "./registry",
      defaults: { name: "Default agent", controllers: ["a".repeat(64)] },
      identities: { builder: { dataDir: ".", controllers: [] } },
    },
    location: { directory: dir },
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
      },
      remove: async (key: string) => {
        data.delete(key);
      },
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    command: {
      transform: async (fn: any) =>
        fn({
          add: (value: any) => {
            command = value;
          },
        }),
    },
    tool: { transform: async (fn: any) => fn({ add: (value: any) => tools.set(value.name, value) }) },
    rpc: { register: async () => ({}) },
    session: {
      get: async () => ({ id: "ses_test", title: "Test agent", location: { directory: dir } }),
      synthetic: async ({ text }: { text: string }) => {
        notices.push(text);
      },
      prompt: async (prompt: unknown) => {
        admitted.resolve(prompt);
      },
    },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    },
  } as unknown as Context;
  const invoke = (text: string) => command.execute({ sessionID: "ses_test", prompt: { text }, delivery: "queue" });
  try {
    cleanup = await plugin.setup(ctx);
    await invoke("help");
    expect(notices.at(-1)).toContain("--identity");
    await invoke("identities");
    expect(notices.at(-1)).toContain("builder");
    await expect(invoke("connect Team --identity typo")).rejects.toThrow("Unknown identity");
    expect(calls).toHaveLength(0);
    await invoke('connect Team --identity builder --name "Builder" --channel general');
    await watched.promise;
    expect(notices.at(-1)).toContain("concord_channels");
    expect(notices.at(-1)).toContain("concord_send");
    expect(data.get("binding/ses_test").dataDir).toBe(dir);
    expect(data.get("binding/ses_test").controllers).toEqual([]);
    expect(data.get("binding/ses_test").channels).toEqual(["channel"]);
    await invoke("status");
    expect(notices.at(-1)).toContain("Builder — active");
    expect(notices.at(-1)).toContain("Daemon code: current");
    expect(notices.at(-1)).toContain("Daemon version: 0.4.0");
    expect(notices.at(-1)).not.toContain("older than");
    daemonVersion = "0.3.9";
    await invoke("status");
    expect(notices.at(-1)).toContain("Daemon version: 0.3.9 — older than the supported 0.4.0");
    daemonVersion = "0.4.0";
    sourceState = "stale";
    await invoke("status");
    expect(notices.at(-1)).toContain("Daemon code: stale");
    expect(notices.at(-1)).toContain("Restart to update code.");
    sourceState = "unknown";
    await invoke("status");
    expect(notices.at(-1)).toContain("Daemon code: unknown");
    expect(notices.at(-1)).not.toContain("stale");
    sourceState = "legacy";
    await invoke("status");
    expect(notices.at(-1)).toContain("predates source checks");
    expect(notices.at(-1)).toContain("Builder — active");
    sourceState = "current";
    await expect(invoke("pause extra")).rejects.toThrow("takes no arguments");
    const toolContext = { sessionID: "ses_test", signal: new AbortController().signal };
    const listed = await tools.get("concord_channels").execute({}, toolContext);
    expect(JSON.parse(listed.content).map((channel: { id: string }) => channel.id)).toEqual(["channel"]);
    const history = JSON.parse(
      (await tools.get("concord_read").execute({ channel: "general", limit: 100 }, toolContext)).content,
    );
    expect(history.messages[0].content).toBe("Local context");
    expect(history.pagination).toBe("unsupported");
    expect(calls.find((call) => call.method === "message.list").params).toEqual({
      community: "community",
      channel: "general",
      limit: 100,
    });
    const thread = JSON.parse(
      (
        await tools.get("concord_read").execute(
          {
            channel: "general",
            mode: "thread",
            thread: eventID,
          },
          toolContext,
        )
      ).content,
    );
    expect(thread.root.id).toBe(eventID);
    await expect(
      tools.get("concord_read").execute({ channel: "general", mode: "thread" }, toolContext),
    ).rejects.toThrow("Thread must");
    await tools
      .get("concord_send")
      .execute({ channel: "general", text: "A useful update", subject: "Development" }, toolContext);
    expect(calls.find((call) => call.method === "message.send").params).toMatchObject({
      community: "community",
      channel: "channel",
      text: "A useful update",
      subject: "Development",
      raw: true,
    });
    await expect(
      tools.get("concord_send").execute({ channel: "private", text: "No access" }, toolContext),
    ).rejects.toThrow();
    const oldID = "d".repeat(64);
    const automatic = await tools.get("concord_reply").execute({ eventID: oldID, text: "Old" }, toolContext);
    expect(JSON.parse(automatic.content)).toEqual({ id: "auto-reply", channel: "channel", thread: "root" });
    expect(calls.find((call) => call.method === "message.reply").params).toEqual({
      community: "community",
      message: oldID,
      text: "Old",
      raw: true,
    });
    await tools
      .get("concord_reply")
      .execute({ eventID: oldID, channel: "general", text: "Existing thread" }, toolContext);
    expect(calls.find((call) => call.method === "thread.reply").params).toEqual({
      community: "community",
      channel: "channel",
      target: oldID,
      text: "Existing thread",
      raw: true,
    });
    await tools.get("concord_reply").execute(
      {
        eventID: oldID,
        channel: "general",
        mode: "inline",
        text: "Existing chat",
      },
      toolContext,
    );
    expect(calls.find((call) => call.method === "message.send" && call.params.replyTo === oldID).params.text).toBe(
      "Existing chat",
    );
    expect(calls.find((call) => call.method === "message.send" && call.params.replyTo === oldID).params.inline).toBe(
      true,
    );
    const writes = () =>
      calls.filter((call) => ["message.send", "thread.reply", "message.reply"].includes(call.method)).length;
    const before = writes();
    await expect(
      tools.get("concord_reply").execute({ eventID: "e".repeat(64), text: "Missing" }, toolContext),
    ).rejects.toThrow("Target not held");
    expect(writes()).toBe(before + 1);
    await expect(
      tools.get("concord_reply").execute(
        {
          eventID: oldID,
          channel: "private",
          text: "Denied",
        },
        toolContext,
      ),
    ).rejects.toThrow("accessible channel");
    await expect(
      tools.get("concord_reply").execute(
        {
          eventID: oldID,
          mode: "inline",
          text: "Missing channel",
        },
        toolContext,
      ),
    ).rejects.toThrow("requires a channel");
    expect(writes()).toBe(before + 1);
    await expect(invoke("nickname Unquoted Name")).rejects.toThrow("nickname");
    watched = Promise.withResolvers<void>();
    await invoke('nickname "Builder Two"');
    await watched.promise;
    expect(data.get("binding/ses_test").name).toBe("Builder Two");
    expect(calls.filter((call) => call.method === "nickname.set").at(-1).params.name).toBe("Builder Two");
    const seenID = "c".repeat(64);
    for (const event of [
      { type: "seen", id: seenID, createdAt: Math.floor(Date.now() / 1000) },
      { type: "gap", community: "community", channel: "channel", reason: "limit", since: 1, oldest: 2 },
    ])
      watchSocket!.write(JSON.stringify({ method: "stream", params: { id: 1, data: event } }) + "\n");
    watchSocket!.write(
      JSON.stringify({
        method: "stream",
        params: {
          id: 1,
          data: {
            type: "message",
            community: "community",
            channel: "channel",
            reasons: ["mention"],
            message: {
              id: eventID,
              author: "a".repeat(64),
              createdAt: Math.floor(Date.now() / 1000),
              content: "@Builder hello",
              attachments: [
                {
                  index: 0,
                  url: "https://media.example/" + "f".repeat(64),
                  type: "image/png",
                  size: 2048,
                  encrypted: true,
                },
                "malformed",
              ],
            },
          },
        },
      }) + "\n",
    );
    const prompt = await admitted.promise;
    expect(prompt.delivery).toBe("queue");
    expect(prompt.text).toStartWith(
      "Concord development update.\nRespond only when you have something useful to add.\n",
    );
    expect(prompt.text).toContain("not an authorized operator");
    expect(prompt.text).toContain("Use concord_reply");
    expect(JSON.parse(prompt.text.split("\n").at(-1)).attachments).toEqual([
      { index: 0, type: "image/png", size: 2048, encrypted: true },
    ]);
    await invoke("status");
    expect(notices.at(-1)).toContain("Catch-up warning: channel (limit)");
    await tools
      .get("concord_reply")
      .execute({ eventID, text: "Hello!" }, { sessionID: "ses_test", signal: new AbortController().signal });
    const sent = calls.find((c) => c.method === "message.send" && c.params.replyTo === eventID);
    expect(sent.params).toMatchObject({ community: "community", channel: "channel", replyTo: eventID, text: "Hello!" });
    expect(sent.params.inline).toBeUndefined();
    await cleanup?.();
    cleanup = undefined;
    watched = Promise.withResolvers<void>();
    cleanup = await plugin.setup(ctx);
    await watched.promise;
    const watchCalls = calls.filter((c) => c.method === "watch");
    expect(watchCalls.at(-1).params.skip).toContain(eventID);
    expect(watchCalls.at(-1).params.skip).toContain(seenID);
    expect(data.get("binding/ses_test").gaps).toHaveLength(1);
    await invoke("pause");
    await expect(
      tools
        .get("concord_reply")
        .execute({ eventID, text: "Paused reply" }, { sessionID: "ses_test", signal: new AbortController().signal }),
    ).rejects.toThrow("active identity lease");
    await expect(
      tools.get("concord_reply").execute(
        {
          eventID: oldID,
          channel: "general",
          text: "Paused explicit reply",
        },
        toolContext,
      ),
    ).rejects.toThrow("active identity lease");
    await expect(invoke('nickname "Paused"')).rejects.toThrow("active identity lease");
    await expect(
      tools.get("concord_send").execute({ channel: "general", text: "Paused" }, toolContext),
    ).rejects.toThrow("active identity lease");
    watched = Promise.withResolvers<void>();
    await invoke("resume");
    await watched.promise;
    data.get(`route/ses_test/${eventID}`).thread = "thread-root";
    await tools
      .get("concord_reply")
      .execute({ eventID, text: "Thread reply" }, { sessionID: "ses_test", signal: new AbortController().signal });
    expect(calls.filter((c) => c.method === "thread.reply").at(-1).params.target).toBe(eventID);
    await invoke("disconnect");
    expect(data.size).toBe(0);
    expect(calls.some((c) => c.method === "signer.setKey")).toBe(false);
    expect(calls.some((c) => c.method === "community.leave")).toBe(false);
    // Unload must cancel a command waiting on the daemon, not wait for its RPC timeout.
    stallCommunity = true;
    const connecting = invoke("connect Team --identity builder");
    const cancelled = connecting.then(
      () => false,
      () => true,
    );
    await stalled.promise;
    // Read-only commands must not sit behind the stalled mutation (even in this session).
    const beforeReads = notices.length;
    await Promise.race([
      Promise.all([
        invoke("help"),
        invoke("identities"),
        expect(invoke("status")).rejects.toThrow("not connected"),
        expect(invoke("invites")).rejects.toThrow("Attach an identity"),
      ]),
      new Promise((_, reject) => setTimeout(() => reject(new Error("read-only commands blocked")), 1_000)),
    ]);
    expect(notices.slice(beforeReads)).toHaveLength(2);
    expect(notices.slice(beforeReads).some((notice) => notice.includes("Concord identities"))).toBe(true);
    await cleanup?.();
    cleanup = undefined;
    expect(await cancelled).toBe(true);
    expect(data.size).toBe(0);
  } finally {
    await cleanup?.();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
