import { expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import plugin from "../src/index.ts";
import type { Context } from "../src/bridge.ts";
import { socketPath } from "../src/rpc.ts";
import { IdentityRegistry } from "../src/registry.ts";
import { check, lock } from "proper-lockfile";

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
        if (request.method === "daemon.stop") {
          // The real daemon replies, keeps disposing, and removes its pid file last.
          socket.end(JSON.stringify({ id: request.id, result: { stopping: true } }) + "\n");
          await delay(30);
          await result.close();
          await rm(join(dir, "daemon.pid"), { force: true });
          return;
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
    await writeFile(join(dir, "daemon.pid"), `${process.pid}\n`);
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
    const tools = new Map<string, any>();
    const rpcHandlers = new Map<string, (input: unknown, context: { signal: AbortSignal }) => Promise<any>>();
    const notices: string[] = [];
    const posts: string[] = [];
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
      tool: { transform: async (fn: any) => fn({ add: (value: any) => tools.set(value.name, value) }) },
      session: {
        get: async ({ sessionID: id }: { sessionID: string }) => {
          const session = sessions.get(id);
          if (!session) throw Object.assign(new Error(`Missing session ${id}`), { _tag: "SessionNotFoundError" });
          return session;
        },
        synthetic: async ({ text }: { text: string }) => {
          posts.push(text);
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
      posts,
      close,
      snapshot: (input: { sessionID?: string } = { sessionID }) => {
        const handler = rpcHandlers.get("snapshot");
        if (!handler) throw new Error("Status snapshot RPC was not registered");
        return handler(input, { signal: new AbortController().signal });
      },
      invoke: async (text: string, from: string | undefined = sessionID) => {
        const result = await rpcHandlers.get("command")!(
          { text, ...(from ? { sessionID: from } : {}) },
          { signal: new AbortController().signal },
        );
        if (result.error) throw new Error(result.error);
        notices.push(result.text);
      },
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
    root,
    data,
    sessions,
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

const NAME = "0123456789abcdef01234567";
const present = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

test("delete stops the daemon, destroys the keys, and clears the entry and session state", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon(NAME);
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "Old Agent" });
    const a = await f.setup("project-a", "ses_a");
    const b = await f.setup("project-b", "ses_b");
    await a.invoke(`use ${id} Team`);
    await until(() => daemon.watches.length === 1);
    f.data.set("route/ses_a/event", { channel: "channel" });
    await expect(b.invoke(`identity delete ${id}`)).rejects.toThrow("--confirm");
    await expect(b.invoke(`identity delete ${id} --confirm "Old agent" --from ses_a`)).rejects.toThrow("exact label");
    await expect(b.invoke(`identity delete ${id} --confirm "Old Agent"`)).rejects.toThrow("--from ses_a");
    await expect(b.invoke('identity delete "Old Agent" --confirm "Old Agent" --from ses_a')).rejects.toThrow("Unknown");
    await a.send();
    // From the home screen, while another session is actively using it.
    await b.invoke(`identity delete ${id} --confirm "Old Agent" --from ses_a`, "");
    expect(daemon.calls.filter((call) => call.method === "daemon.stop")).toHaveLength(1);
    expect(await present(daemon.dir)).toBe(false);
    expect((await readdir(f.root)).filter((name) => name.startsWith(NAME))).toEqual([]);
    expect(await f.registry.list()).toEqual([]);
    expect([...f.data.keys()]).toEqual([]);
    await expect(a.send()).rejects.toThrow();
    expect(b.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("delete refuses unrecognized data before releasing anything", async () => {
  const f = await fixture();
  try {
    const foreign = await f.daemon("builder");
    const mixed = await f.daemon(NAME);
    await writeFile(join(mixed.dir, "notes.txt"), "mine");
    const a = await f.setup("project-a", "ses_a");
    for (const [daemon, reason] of [
      [foreign, "did not create"],
      [mixed, "notes.txt"],
    ] as const) {
      const { id } = await f.registry.register({ dataDir: daemon.dir, label: daemon.dir.slice(-8) });
      await a.invoke(`use ${id}`);
      await expect(a.invoke(`identity delete ${id} --confirm "${daemon.dir.slice(-8)}" --from ses_a`)).rejects.toThrow(
        reason,
      );
      expect((await f.registry.get(id))?.attachment?.sessionID).toBe("ses_a");
      expect(await present(join(daemon.dir, "signer.json"))).toBe(true);
      expect(daemon.calls.some((call) => call.method === "daemon.stop")).toBe(false);
      await a.invoke("disconnect");
    }
    // A directory replaced by a link must not lead the removal elsewhere.
    const target = join(await realpath(f.root), "f".repeat(24));
    await mkdir(target);
    const { id } = await f.registry.register({ dataDir: target, label: "linked" });
    await rm(target, { recursive: true });
    await symlink(foreign.dir, target);
    await expect(a.invoke(`identity delete ${id} --confirm linked`)).rejects.toThrow("plain directory");
    expect(await present(join(foreign.dir, "signer.json"))).toBe(true);
  } finally {
    await f.close();
  }
});

test("delete finishes an interrupted removal and cleans up after a crashed daemon", async () => {
  const f = await fixture();
  try {
    const root = await realpath(f.root);
    const a = await f.setup("project-a", "ses_a");
    const interrupted = join(root, "a".repeat(24));
    await mkdir(interrupted);
    const first = await f.registry.register({ dataDir: interrupted, label: "interrupted" });
    await rm(interrupted, { recursive: true });
    await mkdir(`${interrupted}.deleting`);
    await writeFile(join(`${interrupted}.deleting`, "signer.json"), "{}");
    await a.invoke(`identity delete ${first.id} --confirm interrupted`);
    expect(await present(`${interrupted}.deleting`)).toBe(false);

    const crashed = join(root, "b".repeat(24));
    await mkdir(crashed);
    const child = Bun.spawn(["/bin/true"]);
    await child.exited;
    await writeFile(join(crashed, "daemon.pid"), `${child.pid}\n`);
    const second = await f.registry.register({ dataDir: crashed, label: "crashed" });
    expect((await a.snapshot()).identities[0]).toMatchObject({ label: "crashed", keyMissing: true });
    await a.invoke(`identity delete ${second.id} --confirm crashed`);
    expect(await present(crashed)).toBe(false);
    expect(await f.registry.list()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("another process's lease blocks detach, forget and delete", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon(NAME);
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "busy" });
    await f.registry.attach(id, { sessionID: "ses_far", directory: join(f.root, "elsewhere") });
    const a = await f.setup("project-a", "ses_a");
    const release = await lock(daemon.dir, { realpath: true });
    for (const command of ["detach", "forget", "delete"])
      await expect(
        a.invoke(`identity ${command} ${id} ${command === "delete" ? "--confirm busy " : ""}--from ses_far`),
      ).rejects.toThrow("in use by another controller");
    expect((await f.registry.get(id))?.attachment?.sessionID).toBe("ses_far");
    expect(await present(join(daemon.dir, "signer.json"))).toBe(true);
    await release();
    await a.invoke(`identity detach ${id} --from ses_far`);
    expect((await f.registry.get(id))?.attachment).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("forget keeps the keys, stays forgotten, and refuses configured aliases", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const configured = await f.setup("project-a", "ses_a", { builder: { dataDir: daemon.dir } });
    const id = (await f.registry.list())[0]!.id;
    await expect(configured.invoke(`identity forget ${id}`)).rejects.toThrow('configured as "builder"');
    const b = await f.setup("project-b", "ses_b");
    await b.invoke(`use ${id} Team`);
    await until(() => daemon.watches.length === 1);
    await b.invoke(`identity forget ${id} --from ses_b`);
    expect(b.notices.at(-1)).toContain(daemon.dir);
    await delay(50);
    expect(await f.registry.list()).toEqual([]);
    expect(f.data.has("binding/ses_b")).toBe(false);
    expect(await present(join(daemon.dir, "signer.json"))).toBe(true);
    expect(daemon.calls.some((call) => call.method === "daemon.stop")).toBe(false);
  } finally {
    await f.close();
  }
});

test("an identity whose data directory is gone can be detached without recreating it", async () => {
  const f = await fixture();
  try {
    const dir = join(await realpath(f.root), "c".repeat(24));
    await mkdir(dir);
    const { id } = await f.registry.register({ dataDir: dir, label: "lost" });
    await f.registry.attach(id, { sessionID: "ses_gone", directory: join(f.root, "elsewhere") });
    await rm(dir, { recursive: true });
    const a = await f.setup("project-a", "ses_a");
    expect((await a.snapshot()).identities[0]).toMatchObject({ keyMissing: true, sessionMissing: true });
    await expect(a.invoke(`transfer ${id} --from ses_gone`)).rejects.toThrow("key is missing");
    await a.invoke(`identity detach ${id} --from ses_gone`);
    expect(await present(dir)).toBe(false);
    expect((await f.registry.get(id))?.attachment).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("a moved session can disconnect or reattach its identity in the new folder", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "mover" });
    const a = await f.setup("project-a", "ses_a");
    await a.invoke(`use ${id}`);
    // Setup in the second folder also moves the session there.
    const b = await f.setup("project-b", "ses_a");
    expect((await b.snapshot()).current.state).toStartWith("moved");
    await b.invoke(`transfer ${id} --from ses_a`);
    expect((await f.registry.get(id))?.attachment?.directory).toBe(b.directory);
    const c = await f.setup("project-c", "ses_a");
    await c.invoke("disconnect");
    expect((await f.registry.get(id))?.attachment).toBeUndefined();
    expect(f.data.has("binding/ses_a")).toBe(false);
    await expect(c.invoke("disconnect")).rejects.toThrow("not connected");
  } finally {
    await f.close();
  }
});

test("transfer starts a stopped daemon before checking the community", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "idle" });
    const a = await f.setup("project-a", "ses_a");
    await a.invoke(`use ${id} Team`);
    await a.invoke("pause");
    await daemon.close();
    // The fake executable records that it ran; the daemon it would start stays down.
    const marker = join(f.root, "started");
    const binary = join(f.root, "start-concord");
    await writeFile(binary, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
    const b = await f.setup("project-b", "ses_b", {}, [], binary);
    await expect(b.invoke(`transfer ${id} --from ses_a`)).rejects.toThrow();
    expect(await present(marker)).toBe(true);
    expect((await f.registry.get(id))?.attachment?.sessionID).toBe("ses_a");
  } finally {
    await f.close();
  }
});

test("a watcher holds an identity whose key disappeared instead of starting an empty daemon", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "wiped" });
    const a = await f.setup("project-a", "ses_a");
    await a.invoke(`use ${id}`);
    await a.invoke("pause");
    await rm(join(daemon.dir, "signer.json"));
    await a.invoke("resume");
    await delay(50);
    expect((await a.snapshot()).current).toMatchObject({ keyMissing: true, error: expect.stringContaining("missing") });
  } finally {
    await f.close();
  }
});

test("failed creation leaves no directory, and duplicate labels are refused", async () => {
  const f = await fixture();
  try {
    const a = await f.setup("project-a", "ses_a", {}, [], "/bin/false");
    await expect(a.invoke('identity create "Broken"', "")).rejects.toThrow("Could not start");
    expect(await readdir(join(f.root, "identities"))).toEqual([]);
    for (const label of ["one", "two"]) await f.registry.register({ dataDir: (await f.daemon(label)).dir, label });
    await expect(a.invoke('identity create "one"')).rejects.toThrow("already labeled");
    await expect(a.invoke('identity rename two "one"')).rejects.toThrow("already labeled");
    expect(await a.snapshot({})).not.toHaveProperty("current");
    await expect(a.invoke("use one", "")).rejects.toThrow("Open a session");
  } finally {
    await f.close();
  }
});

test("session changes are posted for the agent; identity management is not", async () => {
  const f = await fixture();
  try {
    const daemon = await f.daemon("builder");
    const { id } = await f.registry.register({ dataDir: daemon.dir, label: "poster" });
    const a = await f.setup("project-a", "ses_a");
    await a.invoke("identities");
    await a.invoke(`identity rename ${id} "Renamed"`);
    expect(a.posts).toEqual([]);
    await a.invoke(`use ${id}`);
    expect(a.posts).toHaveLength(1);
  } finally {
    await f.close();
  }
});
