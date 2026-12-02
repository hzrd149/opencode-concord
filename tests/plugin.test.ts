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
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.trim());
      calls.push(request);
      const results: Record<string, unknown> = {
        "signer.status": { type: "key" },
        "community.info": { id: "community" },
        "channel.list": [{ id: "channel", name: "general", accessible: true }],
        "nickname.set": {},
        "message.send": { id: "sent" },
        "thread.reply": { id: "sent-thread" },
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
  let cleanup: (() => Promise<void> | void) | void = undefined;
  const ctx = {
    options: { binary: "/bin/true", identityRoot: dir },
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
    session: {
      get: async () => ({ id: "ses_test" }),
      synthetic: async () => {},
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
    await invoke(`connect ${JSON.stringify({ community: "Team", dataDir: dir, name: "Builder" })}`);
    await watched.promise;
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
            },
          },
        },
      }) + "\n",
    );
    expect((await admitted.promise).delivery).toBe("queue");
    await tools
      .get("concord_reply")
      .execute({ eventID, text: "Hello!" }, { sessionID: "ses_test", signal: new AbortController().signal });
    const sent = calls.find((c) => c.method === "message.send");
    expect(sent.params).toMatchObject({ community: "community", channel: "channel", replyTo: eventID, text: "Hello!" });
    await cleanup?.();
    cleanup = undefined;
    watched = Promise.withResolvers<void>();
    cleanup = await plugin.setup(ctx);
    await watched.promise;
    const watchCalls = calls.filter((c) => c.method === "watch");
    expect(watchCalls[1].params.skip).toContain(eventID);
    await invoke("pause");
    await expect(
      tools
        .get("concord_reply")
        .execute({ eventID, text: "Paused reply" }, { sessionID: "ses_test", signal: new AbortController().signal }),
    ).rejects.toThrow("active identity lease");
    watched = Promise.withResolvers<void>();
    await invoke("resume");
    await watched.promise;
    data.get(`route/ses_test/${eventID}`).thread = "thread-root";
    await tools
      .get("concord_reply")
      .execute({ eventID, text: "Thread reply" }, { sessionID: "ses_test", signal: new AbortController().signal });
    expect(calls.find((c) => c.method === "thread.reply").params.target).toBe(eventID);
    await invoke("disconnect");
    expect(data.size).toBe(0);
    expect(calls.some((c) => c.method === "signer.setKey")).toBe(false);
    expect(calls.some((c) => c.method === "community.leave")).toBe(false);
  } finally {
    await cleanup?.();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
