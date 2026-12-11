import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import plugin from "../src/index.ts";
import type { Context } from "../src/bridge.ts";
import { socketPath } from "../src/rpc.ts";
import { IdentityRegistry } from "../src/registry.ts";
import { check } from "proper-lockfile";

function expectNoUndefined(value: unknown) {
  expect(value).not.toBeUndefined();
  if (value && typeof value === "object") for (const child of Object.values(value)) expectNoUndefined(child);
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for fake daemon or durable binding");
    await delay(5);
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "concord-identities-"));
  const data = new Map<string, any>();
  const sessions = new Map<string, { id: string; title: string; location: { directory: string } }>();
  const cleanups: (() => Promise<void> | void)[] = [];
  const daemons: { close(): Promise<void> }[] = [];

  async function daemon(name: string, pubkey = "a".repeat(64), fresh = false) {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    if (!fresh) await writeFile(join(dir, "signer.json"), "{}");
    let provisioned = !fresh;
    const sockets = new Set<Socket>();
    const calls: any[] = [];
    const watches: Socket[] = [];
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", async (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        const request = JSON.parse(buffer.trim());
        calls.push(request);
        if (request.method === "signer.setKey") {
          provisioned = true;
          await writeFile(join(dir, "signer.json"), "{}");
        }
        if (request.method === "watch") {
          // Concord 0.4.0 ends a watch, without resuming it, when the daemon signs as someone else.
          if (request.params.signer && request.params.signer !== result.pubkey) {
            socket.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: null }) + "\n");
            return;
          }
          watches.push(socket);
          socket.write('{"method":"stream","params":{"id":1,"data":{"type":"ready"}}}\n');
          return;
        }
        if (request.method === "community.info" && request.params.community === "missing") {
          socket.end(JSON.stringify({ id: request.id, error: { message: "Community not found" } }) + "\n");
          return;
        }
        const results: Record<string, unknown> = {
          "signer.status": provisioned
            ? { type: "key", state: "ready", pubkey: result.pubkey }
            : { type: "none", state: "none" },
          "signer.setKey": { type: "key", state: "ready", pubkey: result.pubkey },
          "daemon.status": { version: "0.4.0" },
          "daemon.source": { state: "current" },
          "community.info": { id: request.params.community === "Team2" ? "community2" : "community" },
          "channel.list": [{ id: "channel", name: "general", accessible: true, view: "chat" }],
          "nickname.set": {},
          "message.send": { id: "sent" },
        };
        socket.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: results[request.method] }) + "\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath(dir), resolve));
    const result = {
      dir,
      pubkey,
      calls,
      watches,
      emit(event: unknown) {
        watches.at(-1)!.write(JSON.stringify({ method: "stream", params: { id: 1, data: event } }) + "\n");
      },
      /** End the latest watch the way Concord 0.4.0 does when it replaces its client or signer. */
      endWatch() {
        watches.at(-1)!.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }) + "\n");
      },
      async close() {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
    daemons.push(result);
    return result;
  }

  async function bootstrap() {
    const path = join(root, "bootstrap.sock");
    const created: Awaited<ReturnType<typeof daemon>>[] = [];
    const failures: unknown[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", async (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        try {
          const dir = JSON.parse(buffer.trim()) as string;
          if (!created.some((item) => item.dir === dir))
            created.push(await daemon(relative(root, dir), "e".repeat(64), true));
          socket.end("ready\n");
        } catch (error) {
          failures.push(error);
          socket.destroy();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const binary = join(root, "fake-concord");
    await writeFile(
      binary,
      `#!${process.execPath}
import { connect } from "node:net";
const socket = connect(${JSON.stringify(path)});
socket.on("connect", () => socket.write(JSON.stringify(process.argv[process.argv.indexOf("--data-dir") + 1]) + "\\n"));
socket.on("data", () => socket.end());
socket.on("error", () => process.exit(1));
`,
      { mode: 0o700 },
    );
    return { binary, created, failures };
  }

  async function setup(
    folder: string,
    sessionID: string,
    identities: Record<string, unknown> = {},
    controllers: string[] = [],
    binary = "/bin/true",
  ) {
    const directory = join(root, folder);
    await mkdir(directory, { recursive: true });
    sessions.set(sessionID, { id: sessionID, title: `Title ${sessionID}`, location: { directory } });
    let command: any;
    const tools = new Map<string, any>();
    const rpcHandlers = new Map<string, (input: unknown, context: { signal: AbortSignal }) => Promise<any>>();
    const notices: string[] = [];
    const ctx = {
      options: {
        binary,
        registryRoot: join(root, "registry"),
        identityRoot: join(root, "identities"),
        defaults: { controllers },
        identities,
      },
      location: { directory },
      rpc: {
        register: async (
          _definition: unknown,
          handlers: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<any>>,
        ) => {
          for (const [name, handler] of Object.entries(handlers)) rpcHandlers.set(name, handler);
          return {};
        },
      },
      storage: {
        get: async (key: string) => structuredClone(data.get(key)),
        set: async (key: string, value: unknown) => {
          data.set(key, structuredClone(value));
        },
        remove: async (key: string) => {
          data.delete(key);
        },
        scan: async ({ prefix }: { prefix: string }) => ({
          entries: [...data]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value: structuredClone(value) })),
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
        get: async ({ sessionID: id }: { sessionID: string }) => {
          const session = sessions.get(id);
          if (!session) throw new Error(`Missing session ${id}`);
          return session;
        },
        synthetic: async ({ text }: { text: string }) => {
          notices.push(text);
        },
        prompt: async () => {},
      },
      event: {
        subscribe: async function* ({ signal }: { signal: AbortSignal }) {
          if (!signal.aborted)
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
    } as unknown as Context;
    let cleanup = await plugin.setup(ctx);
    const close = async () => {
      const fn = cleanup;
      cleanup = undefined;
      await fn?.();
    };
    cleanups.push(close);
    return {
      directory,
      tools,
      notices,
      close,
      snapshot: (input: { sessionID?: string } = { sessionID }) => {
        const handler = rpcHandlers.get("snapshot");
        if (!handler) throw new Error("Status snapshot RPC was not registered");
        return handler(input, { signal: new AbortController().signal });
      },
      invoke: (text: string) => command.execute({ sessionID, prompt: { text }, delivery: "queue" }),
      send: () =>
        tools.get("concord_send").execute(
          { channel: "general", text: "Still active" },
          {
            sessionID,
            signal: new AbortController().signal,
          },
        ),
    };
  }

  return {
    data,
    daemon,
    bootstrap,
    setup,
    registry: new IdentityRegistry(join(root, "registry")),
    async close() {
      try {
        for (const close of cleanups.reverse()) await close();
      } finally {
        for (const daemon of daemons) await daemon.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("global identities show owner metadata across folders and retain attachment while paused", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const original = structuredClone(f.data.get("binding/ses_a"));
    expect(original.identityID).toBeString();
    expect(original.generation).toBeString();
    expect(original.directory).toBe(a.directory);
    const b = await f.setup("project-b", "ses_b");
    await b.invoke("identities");
    for (const text of [original.identityID, "builder", "ses_a", "Title ses_a", a.directory, daemon.pubkey])
      expect(b.notices.at(-1)).toContain(text);
    // Shared storage must not cause the second location to restore the first location's watcher.
    expect(daemon.watches).toHaveLength(1);
    await expect(b.invoke(`use ${original.identityID} Team`)).rejects.toThrow();
    expect(f.data.has("binding/ses_b")).toBe(false);
    await a.invoke("pause");
    await b.invoke("identities");
    expect(b.notices.at(-1)).toContain("paused");
    expect(b.notices.at(-1)).toContain("ses_a");
    await expect(b.invoke("use builder Team")).rejects.toThrow();
    await expect(a.send()).rejects.toThrow("active identity lease");
    await a.invoke("resume");
    await until(() => daemon.watches.length === 2);
    expect(f.data.get("binding/ses_a")).toMatchObject({
      identityID: original.identityID,
      generation: original.generation,
      paused: false,
    });
    await a.send();
  } finally {
    await f.close();
  }
});

test("disconnect preserves registry and cursor for reattachment with destination controllers only", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } }, ["b".repeat(64)]);
    const b = await f.setup("project-b", "ses_b", {}, ["c".repeat(64)]);
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const eventID = "d".repeat(64);
    daemon.emit({ type: "seen", id: eventID, createdAt: Math.floor(Date.now() / 1000) });
    await until(() => f.data.get("binding/ses_a")?.delivered.some(([id]: [string, number]) => id === eventID));
    const saved = structuredClone(f.data.get("binding/ses_a"));
    await a.invoke("disconnect");
    expect(f.data.has("binding/ses_a")).toBe(false);
    await b.invoke("identities");
    expect(b.notices.at(-1)).toContain(saved.identityID);
    expect(b.notices.at(-1)).toContain(daemon.pubkey);
    expect(b.notices.at(-1)).toContain("unattached");
    await b.invoke(`use ${saved.identityID}`);
    await until(() => daemon.watches.length === 2);
    expect(f.data.get("binding/ses_b")).toMatchObject({
      identityID: saved.identityID,
      directory: b.directory,
      since: saved.since,
      delivered: saved.delivered,
      controllers: ["c".repeat(64)],
    });
    expect(f.data.get("binding/ses_b").generation).not.toBe(saved.generation);
    const watch = daemon.calls.filter((call) => call.method === "watch").at(-1);
    expect(watch.params.skip).toContain(eventID);
    expect(watch.params.since).toBe(saved.since);
    expect(daemon.calls.some((call) => ["signer.setKey", "community.leave"].includes(call.method))).toBe(false);
    await b.send();
  } finally {
    await f.close();
  }
});

test("failed identity switch preserves the original active attachment", async () => {
  const f = await fixture();
  try {
    const first = await f.daemon("first");
    const second = await f.daemon("second", "b".repeat(64));
    const a = await f.setup("project-a", "ses_a", {
      first: { dataDir: first.dir },
      second: { dataDir: second.dir },
    });
    await a.invoke("connect Team --identity first");
    await until(() => first.watches.length === 1);
    const saved = structuredClone(f.data.get("binding/ses_a"));
    await expect(a.invoke("switch second missing")).rejects.toThrow("Community not found");
    expect(f.data.get("binding/ses_a")).toEqual(saved);
    await a.send();
    expect(first.calls.some((call) => call.method === "message.send")).toBe(true);
    expect(second.calls.some((call) => call.method === "message.send")).toBe(false);
    expect(second.watches).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("stale tool snapshot routes through replacement bridge and old cleanup leaves replacement active", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const aliases = { builder: { dataDir: daemon.dir } };
    const old = await f.setup("project-a", "ses_a", aliases);
    await old.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const current = await f.setup("project-a", "ses_a", aliases);
    await until(() => daemon.watches.length === 2);
    await old.send();
    await old.close();
    await old.send();
    await current.send();
    expect(daemon.calls.filter((call) => call.method === "message.send")).toHaveLength(3);
    await current.invoke("status");
    expect(current.notices.at(-1)).toContain("active");
    await current.invoke("pause");
    await expect(old.send()).rejects.toThrow("active identity lease");
    expect(daemon.calls.filter((call) => call.method === "message.send")).toHaveLength(3);
    await current.invoke("resume");
    await until(() => daemon.watches.length === 3);
    await old.send();
  } finally {
    await f.close();
  }
});

test("successful switch releases the old identity and preserves its checkpoint for another session", async () => {
  const f = await fixture();
  try {
    const first = await f.daemon("first");
    const second = await f.daemon("second", "b".repeat(64));
    const a = await f.setup("project-a", "ses_a", {
      first: { dataDir: first.dir },
      second: { dataDir: second.dir },
    });
    await a.invoke("connect Team --identity first");
    await until(() => first.watches.length === 1);
    const eventID = "f".repeat(64);
    first.emit({ type: "seen", id: eventID, createdAt: Math.floor(Date.now() / 1000) });
    await until(() => f.data.get("binding/ses_a")?.delivered.some(([id]: [string, number]) => id === eventID));
    const original = structuredClone(f.data.get("binding/ses_a"));
    await a.invoke("switch second Team");
    await until(() => second.watches.length === 1);
    expect(f.data.get("binding/ses_a").identityID).not.toBe(original.identityID);
    expect(f.data.get("binding/ses_a").dataDir).toBe(second.dir);
    await a.send();
    expect(first.calls.filter((call) => call.method === "message.send")).toHaveLength(0);
    expect(second.calls.filter((call) => call.method === "message.send")).toHaveLength(1);
    const b = await f.setup("project-b", "ses_b");
    await b.invoke(`use ${original.identityID}`);
    await until(() => first.watches.length === 2);
    expect(f.data.get("binding/ses_b")).toMatchObject({
      identityID: original.identityID,
      dataDir: first.dir,
      since: original.since,
      delivered: original.delivered,
    });
    expect(first.calls.filter((call) => call.method === "watch").at(-1).params.skip).toContain(eventID);
    await b.send();
    await a.send();
    for (const daemon of [first, second])
      expect(daemon.calls.some((call) => ["signer.setKey", "community.leave"].includes(call.method))).toBe(false);
  } finally {
    await f.close();
  }
});

test("identity create provisions once without attaching, then supports use by quoted label", async () => {
  const f = await fixture();
  try {
    const fake = await f.bootstrap();
    const a = await f.setup("project-a", "ses_a", {}, [], fake.binary);
    await a.invoke('identity create "Independent Agent"');
    expect(fake.failures).toEqual([]);
    expect(fake.created).toHaveLength(1);
    const daemon = fake.created[0]!;
    expect(daemon.calls.filter((call) => call.method === "signer.setKey")).toHaveLength(1);
    expect(daemon.watches).toHaveLength(0);
    expect(f.data.has("binding/ses_a")).toBe(false);
    await a.invoke("identities");
    expect(a.notices.at(-1)).toContain("Independent Agent");
    expect(a.notices.at(-1)).toContain(daemon.pubkey);
    expect(a.notices.at(-1)).toContain("unattached");
    await a.invoke('use "Independent Agent"');
    const id = f.data.get("binding/ses_a").identityID;
    expect(id).toBeString();
    expect(f.data.get("binding/ses_a").community).toBe("");
    expect(daemon.watches).toHaveLength(0);
    expect(await check(daemon.dir, { realpath: true })).toBe(true);
    expect((await f.registry.get(id))?.checkpoints).toEqual({});
    expect(
      daemon.calls.some((call) => ["community.info", "community.join", "nickname.set"].includes(call.method)),
    ).toBe(false);
    await expect(a.send()).rejects.toThrow();
    await a.tools.get("concord_join").execute(
      { community: "Team" },
      {
        sessionID: "ses_a",
        signal: new AbortController().signal,
      },
    );
    await until(() => daemon.watches.length === 1);
    expect(f.data.get("binding/ses_a")).toMatchObject({ identityID: id, community: "community" });
    expect((await f.registry.get(id))?.checkpoints).not.toHaveProperty("");
    expect((await f.registry.get(id))?.checkpoints).toHaveProperty("community");
    await a.send();
    await a.invoke("disconnect");
    await a.invoke(`use ${id}`);
    await until(() => daemon.watches.length === 2);
    expect(daemon.calls.filter((call) => call.method === "signer.setKey")).toHaveLength(1);
    expect(fake.created).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("bare connect rejects before provisioning or registering an identity", async () => {
  const f = await fixture();
  try {
    const fake = await f.bootstrap();
    const a = await f.setup("project-a", "ses_a", {}, [], fake.binary);
    await expect(a.invoke("connect Team")).rejects.toThrow("identity");
    expect(fake.created).toHaveLength(0);
    expect(fake.failures).toEqual([]);
    expect(f.data.has("binding/ses_a")).toBe(false);
    expect(await f.registry.list()).toEqual([]);
    // A configured alias without a saved signer must not implicitly provision either.
    const b = await f.setup("project-b", "ses_b", { uncreated: {} }, [], fake.binary);
    await expect(b.invoke("connect Team --identity uncreated")).rejects.toThrow("existing signer");
    expect(fake.created).toHaveLength(0);
    expect(await f.registry.list()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("status snapshot RPC omits undefined optional fields recursively through identity lifecycle", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    const empty = await a.snapshot();
    expectNoUndefined(empty);
    // Configured aliases are discovered at setup, not as a side effect of a read-only command.
    expect(empty.identities).toMatchObject([{ label: "builder", state: "available" }]);
    expect(empty).not.toHaveProperty("current");
    await a.invoke("identities");
    const registered = await a.snapshot();
    expect(registered).toEqual(empty);
    expectNoUndefined(registered);
    expect(registered.identities).toHaveLength(1);
    expect(registered.identities[0]).not.toHaveProperty("pubkey");
    expect(registered.identities[0]).not.toHaveProperty("error");
    expect(registered.identities[0]).not.toHaveProperty("sessionID");
    await a.invoke("use builder");
    const attached = await a.snapshot();
    expectNoUndefined(attached);
    expect(attached.current).toMatchObject({ sessionID: "ses_a", pubkey: daemon.pubkey });
    expect(attached.current).not.toHaveProperty("community");
    expect(attached.current).not.toHaveProperty("error");
    await a.invoke("join Team");
    await until(() => daemon.watches.length === 1);
    const joined = await a.snapshot();
    expectNoUndefined(joined);
    expect(joined.current.community).toBe("community");
    await a.invoke("pause");
    const paused = await a.snapshot();
    expectNoUndefined(paused);
    expect(paused.current.state).toBe("paused");
    await a.invoke("disconnect");
    const detached = await a.snapshot();
    expectNoUndefined(detached);
    expect(detached).not.toHaveProperty("current");
    expect(detached.identities[0]).not.toHaveProperty("sessionID");
    expect(detached.identities[0]).not.toHaveProperty("directory");
    expect(detached.identities[0]).not.toHaveProperty("title");
    expect(detached.identities[0]).not.toHaveProperty("community");
  } finally {
    await f.close();
  }
});

test("use with multiple saved communities attaches without choosing one or writing an empty checkpoint", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    await a.invoke("use builder Team");
    await until(() => daemon.watches.length === 1);
    await a.invoke("join Team2");
    await until(() => daemon.watches.length === 2);
    const id = f.data.get("binding/ses_a").identityID;
    await a.invoke("disconnect");
    expect(Object.keys((await f.registry.get(id))!.checkpoints).sort()).toEqual(["community", "community2"]);
    await a.invoke(`use ${id}`);
    expect(f.data.get("binding/ses_a").community).toBe("");
    expect(await check(daemon.dir, { realpath: true })).toBe(true);
    expect(daemon.watches).toHaveLength(2);
    expect(Object.keys((await f.registry.get(id))!.checkpoints).sort()).toEqual(["community", "community2"]);
    await a.invoke("join Team");
    await until(() => daemon.watches.length === 3);
    await a.send();
  } finally {
    await f.close();
  }
});

test("renamed identity retains its stable ID and label when configured aliases are registered again", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const aliases = { builder: { dataDir: daemon.dir } };
    const a = await f.setup("project-a", "ses_a", aliases);
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const original = structuredClone(f.data.get("binding/ses_a"));
    const nicknames = daemon.calls.filter((call) => call.method === "nickname.set").length;
    await a.invoke(`identity rename ${original.identityID} "Renamed Agent"`);
    await a.invoke("identities");
    expect(a.notices.at(-1)).toContain(`Renamed Agent [${original.identityID}]`);
    expect(daemon.calls.filter((call) => call.method === "nickname.set")).toHaveLength(nicknames);
    expect(f.data.get("binding/ses_a").name).toBe(original.name);
    await a.invoke("disconnect");
    const b = await f.setup("project-b", "ses_b", aliases);
    await b.invoke("identities");
    expect(b.notices.at(-1)).toContain(`Renamed Agent [${original.identityID}]`);
    await b.invoke('use "Renamed Agent"');
    await until(() => daemon.watches.length === 2);
    expect(f.data.get("binding/ses_b").identityID).toBe(original.identityID);
    await b.invoke("identities");
    expect(b.notices.at(-1)).toContain(`Renamed Agent [${original.identityID}]`);
    expect(daemon.calls.some((call) => call.method === "signer.setKey")).toBe(false);
  } finally {
    await f.close();
  }
});

test("explicit transfer fences the old session and attaches the identity in the destination folder", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } }, ["b".repeat(64)]);
    const b = await f.setup("project-b", "ses_b");
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const original = structuredClone(f.data.get("binding/ses_a"));
    await expect(b.invoke(`transfer ${original.identityID} --from ses_wrong`)).rejects.toThrow();
    await a.send();
    await b.invoke(`transfer ${original.identityID} --from ses_a`);
    await until(() => daemon.watches.length === 2);
    expect(f.data.has("binding/ses_a")).toBe(false);
    expect(f.data.get("binding/ses_b")).toMatchObject({
      identityID: original.identityID,
      directory: b.directory,
      controllers: [],
    });
    expect(f.data.get("binding/ses_b").generation).not.toBe(original.generation);
    await expect(a.send()).rejects.toThrow();
    await b.send();
    await a.close();
    await b.send();
  } finally {
    await f.close();
  }
});

test("watch carries the identity signer and resumes its cursor after the daemon replaces its client", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    expect(daemon.calls.filter((call) => call.method === "watch").at(-1).params.signer).toBe(daemon.pubkey);
    const eventID = "d".repeat(64);
    daemon.emit({ type: "seen", id: eventID, createdAt: Math.floor(Date.now() / 1000) });
    await until(() => f.data.get("binding/ses_a")?.delivered.some(([id]: [string, number]) => id === eventID));
    daemon.endWatch();
    await until(() => daemon.watches.length === 2);
    const resumed = daemon.calls.filter((call) => call.method === "watch").at(-1);
    expect(resumed.params).toMatchObject({ signer: daemon.pubkey, since: f.data.get("binding/ses_a").since });
    expect(resumed.params.skip).toContain(eventID);
    await a.send();
  } finally {
    await f.close();
  }
});

test("a daemon that signs with another key holds delivery instead of resuming the cursor", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const a = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    await a.invoke("connect Team --identity builder");
    await until(() => daemon.watches.length === 1);
    const checks = daemon.calls.filter((call) => call.method === "signer.status").length;
    daemon.pubkey = "c".repeat(64);
    daemon.endWatch();
    await until(() => daemon.calls.filter((call) => call.method === "signer.status").length > checks);
    await delay(50);
    await a.invoke("status");
    expect(a.notices.at(-1)).toContain("different key than this identity");
    expect(daemon.watches).toHaveLength(1);
    expect(daemon.calls.some((call) => call.method === "signer.setKey")).toBe(false);
  } finally {
    await f.close();
  }
});
