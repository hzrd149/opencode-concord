import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge, type Context } from "../src/bridge.ts";
import { IdentityManager } from "../src/identity-manager.ts";
import { IdentityRegistry } from "../src/registry.ts";
import { ConcordRpc, socketPath } from "../src/rpc.ts";
import { register, unregister, serializeSession } from "../src/runtime.ts";
import type { Binding } from "../src/types.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class RecordingBridge extends Bridge {
  readonly starts: Binding[] = [];

  override async start(binding: Binding, release?: () => Promise<void>) {
    this.starts.push(structuredClone(binding));
    await release?.();
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "concord-ownership-"));
  const directory = join(root, "destination");
  await mkdir(directory);
  const registry = new IdentityRegistry(join(root, "registry"));
  const data = new Map<string, unknown>();
  const sessions = new Map<string, string>();
  const admissions: string[] = [];
  const closers: (() => Promise<void>)[] = [];
  let scanned: (() => void) | undefined;
  let failRemove = false;
  let removeFailure: (() => Promise<void>) | undefined;
  let routeSaved: (() => void) | undefined;
  const watchers: Socket[] = [];
  const watching = deferred();
  const ctx = {
    location: { directory },
    storage: {
      get: async (key: string) => structuredClone(data.get(key)),
      set: async (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
        if (key.startsWith("route/")) routeSaved?.();
      },
      remove: async (key: string) => {
        if (failRemove) {
          failRemove = false;
          await removeFailure?.();
          throw new Error("injected storage removal failure");
        }
        data.delete(key);
      },
      scan: async ({ prefix }: { prefix: string }) => {
        const entries = [...data]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value: structuredClone(value) }));
        scanned?.();
        return { entries };
      },
    },
    session: {
      prompt: async () => {
        admissions.push("prompt");
      },
      interrupt: async () => {
        admissions.push("interrupt");
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const location = sessions.get(sessionID);
        if (!location) throw Object.assign(new Error("Session deleted"), { _tag: "SessionNotFoundError" });
        return { id: sessionID, title: sessionID, location: { directory: location } };
      },
    },
  } as unknown as Context;
  const bridge = new RecordingBridge(ctx, "/bin/true", undefined, registry);

  async function identity(label: string) {
    const dataDir = join(root, label);
    await mkdir(dataDir);
    await writeFile(join(dataDir, "signer.json"), "preserved-key-fixture");
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        const request = JSON.parse(buffer.trim());
        if (request.method === "watch") {
          watchers.push(socket);
          watching.resolve();
          return;
        }
        const result: Record<string, unknown> = {
          "signer.status": { type: "key", state: "ready", pubkey: "a".repeat(64) },
          "community.info": { id: "community" },
          "channel.list": [{ id: "channel", name: "general", accessible: true }],
          "nickname.set": {},
        };
        socket.end(`${JSON.stringify({ id: request.id, result: result[request.method] })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath(dataDir), resolve));
    closers.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return registry.register({ dataDir, label, pubkey: "a".repeat(64) });
  }

  async function attach(label: string, paused = false, ownerDirectory = directory) {
    const record = await identity(label);
    const sessionID = `${root}:${label}`;
    sessions.set(sessionID, ownerDirectory);
    const assigned = await registry.attach(record.id, {
      sessionID,
      directory: ownerDirectory,
      title: label,
      paused,
    });
    const binding: Binding = {
      sessionID,
      directory: ownerDirectory,
      identityID: record.id,
      generation: assigned.attachment!.generation,
      dataDir: record.dataDir,
      name: label,
      community: "community",
      channels: [],
      controllers: [],
      paused,
      since: 123,
      delivered: [["b".repeat(64), 123]],
    };
    await bridge.save(binding);
    return binding;
  }

  return {
    root,
    directory,
    registry,
    data,
    sessions,
    admissions,
    bridge,
    watchers,
    watching,
    onRouteSaved(callback: () => void) {
      routeSaved = callback;
    },
    identity,
    attach,
    onScan(callback: () => void) {
      scanned = callback;
    },
    failNextRemove(callback?: () => Promise<void>) {
      failRemove = true;
      removeFailure = callback;
    },
    manager(channels?: string[]) {
      return new IdentityManager(
        ctx,
        bridge,
        registry,
        "/bin/true",
        join(root, "identities"),
        channels ? { channels } : {},
        new Map(),
        new AbortController().signal,
      );
    },
    async close() {
      await bridge.close();
      for (const close of closers) await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("restore rereads a pause committed after its scan but before acquiring the session queue", async () => {
  const f = await fixture();
  const release = deferred();
  let blocker: Promise<void> | undefined;
  let restore: Promise<void> | undefined;
  try {
    const binding = await f.attach("restore");
    blocker = serializeSession(binding.sessionID, () => release.promise);
    const scanned = deferred();
    f.onScan(scanned.resolve);
    restore = f.bridge.restore();
    await scanned.promise;
    binding.paused = true;
    await f.registry.setPaused(binding.identityID!, binding.generation!, true);
    await f.bridge.save(binding);
    release.resolve();
    await restore;
    expect(f.bridge.starts).toEqual([]);
    expect(await f.bridge.get(binding.sessionID)).toMatchObject({ paused: true });
  } finally {
    release.resolve();
    await blocker;
    await restore;
    await f.close();
  }
});

test("ownership fencing rejects an old running generation even when a newer binding exists", async () => {
  const f = await fixture();
  try {
    const old = await f.attach("generation");
    await f.registry.detach(old.identityID!, old.generation!);
    const fresh = await f.registry.attach(old.identityID!, {
      sessionID: old.sessionID,
      directory: f.directory,
    });
    const current = { ...old, generation: fresh.attachment!.generation };
    await f.bridge.save(current);
    expect(await f.bridge.get(old.sessionID)).toEqual(current);
    const bridge = f.bridge as unknown as { owns(binding: Binding): Promise<boolean> };
    expect(await bridge.owns(old)).toBe(false);
    expect(await bridge.owns(current)).toBe(true);
    old.controllers = ["c".repeat(64)];
    for (const content of ["ordinary discussion", "!concord stop"]) {
      await expect(
        f.bridge.deliver(
          old,
          {
            type: "message",
            community: old.community,
            channel: "channel",
            reasons: [],
            message: { id: "d".repeat(64), author: "c".repeat(64), createdAt: 124, content },
          },
          new ConcordRpc(old.dataDir),
        ),
      ).rejects.toThrow("stale controller");
    }
    expect(f.admissions).toEqual([]);
    f.data.set(`binding/${old.sessionID}`, old);
    expect(await bridge.owns(current)).toBe(false);
  } finally {
    await f.close();
  }
});

test("restore detaches a confirmed deleted session without deleting its checkpoint or signer", async () => {
  const f = await fixture();
  try {
    const binding = await f.attach("deleted");
    f.sessions.delete(binding.sessionID);
    await f.bridge.restore();
    const record = await f.registry.get(binding.identityID!);
    expect(record?.attachment).toBeUndefined();
    expect(record?.checkpoints.community).toMatchObject({ since: 123, delivered: binding.delivered });
    expect(await readFile(join(binding.dataDir, "signer.json"), "utf8")).toBe("preserved-key-fixture");
    expect(f.bridge.starts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("confirmed deletion releases registry ownership even when the local binding is already absent", async () => {
  const f = await fixture();
  try {
    const binding = await f.attach("missing-binding", true);
    f.data.delete(`binding/${binding.sessionID}`);
    f.sessions.delete(binding.sessionID);
    await f.bridge.forgetDeleted(binding.sessionID);
    await f.bridge.forgetDeleted(binding.sessionID);
    const record = await f.registry.get(binding.identityID!);
    expect(record?.attachment).toBeUndefined();
    expect(record?.checkpoints.community?.delivered).toEqual(binding.delivered);
  } finally {
    await f.close();
  }
});

test("stale deleted-session cleanup and rollback cannot replace a successor attachment", async () => {
  const f = await fixture();
  try {
    const binding = await f.attach("successor");
    const snapshot = await f.registry.list();
    const original = snapshot[0]!.attachment!;
    await f.registry.detach(binding.identityID!, binding.generation!);
    const successor = await f.registry.attach(binding.identityID!, {
      sessionID: `${f.root}:successor`,
      directory: f.directory,
      paused: true,
    });
    f.registry.list = async () => structuredClone(snapshot);
    await f.bridge.forgetDeleted(binding.sessionID);
    expect((await f.registry.get(binding.identityID!))?.attachment).toEqual(successor.attachment);
    expect(await f.registry.restoreAttachment(binding.identityID!, original)).toBe(false);
    expect((await f.registry.get(binding.identityID!))?.attachment).toEqual(successor.attachment);
  } finally {
    await f.close();
  }
});

test("failed switch restores the old assignment when storage removal fails after registry detach", async () => {
  const f = await fixture();
  try {
    const original = await f.attach("original");
    const target = await f.identity("target");
    f.failNextRemove();
    await expect(
      f.manager().connect(original.sessionID, { identity: target.id, community: "community" }, true),
    ).rejects.toThrow("injected storage removal failure");
    const restored = await f.bridge.get(original.sessionID);
    expect(restored).toMatchObject({
      identityID: original.identityID,
      since: original.since,
      delivered: original.delivered,
      paused: false,
    });
    expect((await f.registry.get(original.identityID!))?.attachment?.generation).toBe(restored?.generation);
    expect((await f.registry.get(target.id))?.attachment).toBeUndefined();
    expect(f.bridge.starts).toHaveLength(1);
    expect(f.bridge.starts[0]?.identityID).toBe(original.identityID);
  } finally {
    await f.close();
  }
});

test("failed offline transfer restores the exact paused attachment and leaves its old binding usable", async () => {
  const f = await fixture();
  try {
    const original = await f.attach("offline", true, join(f.root, "offline-folder"));
    const before = await f.registry.get(original.identityID!);
    const destination = `${f.root}:destination`;
    f.sessions.set(destination, f.directory);
    await expect(
      f.manager(["nonexistent-channel"]).transfer(destination, original.identityID!, original.sessionID),
    ).rejects.toThrow("Channel must match exactly one accessible channel");
    const after = await f.registry.get(original.identityID!);
    expect(after?.attachment).toEqual(before?.attachment);
    expect(after?.checkpoints).toEqual(before?.checkpoints);
    expect(f.data.get(`binding/${original.sessionID}`)).toEqual(original);
    expect(f.data.has(`binding/${destination}`)).toBe(false);
    expect(f.bridge.starts).toEqual([]);
    expect(await readFile(join(original.dataDir, "signer.json"), "utf8")).toBe("preserved-key-fixture");
  } finally {
    await f.close();
  }
});

test("moved sessions reject discussion, steering, stop controls and writes while retaining the assignment", async () => {
  const f = await fixture();
  try {
    const binding = await f.attach("moved");
    binding.controllers = ["c".repeat(64)];
    await f.bridge.save(binding);
    const before = await f.registry.get(binding.identityID!);
    f.sessions.set(binding.sessionID, join(f.root, "new-location"));
    for (const content of ["discussion", "!concord stop", "!concord status"]) {
      await expect(
        f.bridge.deliver(
          binding,
          {
            type: "message",
            community: binding.community,
            channel: "channel",
            reasons: [],
            message: { id: "d".repeat(64), author: "c".repeat(64), createdAt: 124, content },
          },
          new ConcordRpc(binding.dataDir),
        ),
      ).rejects.toThrow("stale controller");
    }
    // Movement during durable routing must also fence admission, not just entry to deliver.
    f.sessions.set(binding.sessionID, f.directory);
    f.onRouteSaved(() => f.sessions.set(binding.sessionID, join(f.root, "new-location")));
    await expect(
      f.bridge.deliver(
        binding,
        {
          type: "message",
          community: binding.community,
          channel: "channel",
          reasons: [],
          message: { id: "e".repeat(64), author: "c".repeat(64), createdAt: 124, content: "steer" },
        },
        new ConcordRpc(binding.dataDir),
      ),
    ).rejects.toThrow("transfer required");
    expect(f.admissions).toEqual([]);
    expect(await f.registry.get(binding.identityID!)).toEqual(before);
    expect((await f.manager().snapshot()).identities[0]?.state).toBe("moved; transfer required");
  } finally {
    await f.close();
  }
});

test("an active stream stops on movement and outgoing writes cannot use the old controller", async () => {
  const f = await fixture();
  const bridge = new Bridge(f.bridge.ctx, "/bin/true", undefined, f.registry);
  try {
    const binding = await f.attach("stream-move");
    await bridge.start(binding);
    await f.watching.promise;
    f.sessions.set(binding.sessionID, join(f.root, "new-location"));
    await expect(bridge.send(binding.sessionID, "general", "blocked")).rejects.toThrow("transfer required");
    await expect(bridge.reply(binding.sessionID, "d".repeat(64), "blocked")).rejects.toThrow("transfer required");
    await expect(bridge.react(binding.sessionID, "d".repeat(64), "+", undefined, "general")).rejects.toThrow(
      "transfer required",
    );
    await expect(bridge.nickname(binding.sessionID, "blocked")).rejects.toThrow("transfer required");
    f.watchers[0]!.write(
      `${JSON.stringify({
        method: "stream",
        params: {
          id: 1,
          data: {
            type: "message",
            community: binding.community,
            channel: "channel",
            reasons: [],
            message: { id: "d".repeat(64), author: "c".repeat(64), createdAt: 124, content: "blocked" },
          },
        },
      })}\n`,
    );
    // stop waits for the task; let it process the queued event first.
    for (let i = 0; i < 100 && bridge.active(binding.sessionID); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bridge.active(binding.sessionID)).toBe(false);
    expect(f.admissions).toEqual([]);
    expect((await f.registry.get(binding.identityID!))?.attachment?.generation).toBe(binding.generation);
  } finally {
    await bridge.close();
    await f.close();
  }
});

test("online transfer rolls back source removal failure without stealing a successor", async () => {
  for (const successor of [false, true]) {
    const f = await fixture();
    try {
      const original = await f.attach("online");
      await register(f.directory, f.bridge);
      const destination = `${f.root}:destination`;
      // Destination can be in another runtime; failure occurs before its connection starts.
      const manager = f.manager();
      const destinationDirectory = join(f.root, "other-folder");
      const destinationBridge = new RecordingBridge(
        {
          ...f.bridge.ctx,
          location: { ...f.bridge.ctx.location, directory: destinationDirectory },
        } as Context,
        "/bin/true",
        undefined,
        f.registry,
      );
      const destinationManager = new IdentityManager(
        destinationBridge.ctx,
        destinationBridge,
        f.registry,
        "/bin/true",
        join(f.root, "identities"),
        {},
        new Map(),
        new AbortController().signal,
      );
      let successorGeneration: string | undefined;
      f.failNextRemove(
        successor
          ? async () => {
              const assigned = await f.registry.attach(original.identityID!, {
                sessionID: `${f.root}:successor`,
                directory: destinationDirectory,
              });
              successorGeneration = assigned.attachment!.generation;
            }
          : undefined,
      );
      await expect(destinationManager.transfer(destination, original.identityID!, original.sessionID)).rejects.toThrow(
        "injected storage removal failure",
      );
      const current = await f.registry.get(original.identityID!);
      if (successor) {
        expect(current?.attachment?.generation).toBe(successorGeneration);
        expect(f.bridge.starts).toHaveLength(0);
      } else {
        expect(current?.attachment?.generation).toBe(original.generation);
        expect(await f.bridge.get(original.sessionID)).toEqual(original);
        expect(f.bridge.starts).toHaveLength(1);
      }
      expect((await manager.snapshot()).identities).toHaveLength(1);
    } finally {
      await unregister(f.directory, f.bridge);
      await f.close();
    }
  }
});

test("connect rollback reports original and cleanup failures together", async () => {
  const f = await fixture();
  try {
    const original = await f.attach("rollback-source");
    const target = await f.identity("rollback-target");
    f.failNextRemove();
    f.registry.release = async () => {
      throw new Error("injected registry cleanup failure");
    };
    let failure: unknown;
    try {
      await f.manager().connect(original.sessionID, { identity: target.id, community: "community" }, true);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(String)).toEqual([
      "Error: injected storage removal failure",
      "Error: injected registry cleanup failure",
    ]);
    expect(await f.bridge.get(original.sessionID)).toMatchObject({ identityID: original.identityID });
  } finally {
    await f.close();
  }
});

test("connect rollback releases only its own generation, never a concurrent successor", async () => {
  const f = await fixture();
  try {
    const original = await f.attach("source-successor");
    const target = await f.identity("target-successor");
    let successorGeneration: string | undefined;
    f.failNextRemove(async () => {
      const assigned = await f.registry.get(target.id);
      await f.registry.detach(target.id, assigned!.attachment!.generation);
      const successor = await f.registry.attach(target.id, {
        sessionID: `${f.root}:successor`,
        directory: f.directory,
      });
      successorGeneration = successor.attachment!.generation;
    });
    await expect(
      f.manager().connect(original.sessionID, { identity: target.id, community: "community" }, true),
    ).rejects.toThrow("injected storage removal failure");
    expect((await f.registry.get(target.id))?.attachment?.generation).toBe(successorGeneration);
    expect(await f.bridge.get(original.sessionID)).toMatchObject({ identityID: original.identityID });
  } finally {
    await f.close();
  }
});
