import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bridge } from "../src/bridge.ts";
import { joinCommunity, listDirectInvites } from "../src/community.ts";
import { socketPath } from "../src/rpc.ts";
import type { Binding } from "../src/types.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "concord-community-"));
  const lease = new AbortController();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const sockets = new Set<Socket>();
  const state = {
    binding: {
      sessionID: "session",
      identityID: "identity",
      generation: "generation",
      dataDir,
      name: "Agent",
      community: "old",
      channels: ["old-channel"],
      controllers: ["operator"],
      paused: false,
      since: 10,
      delivered: [["old-event", 11]],
    } as Binding | undefined,
    checkpoints: {} as Record<string, Binding>,
    destination: "new",
    failMethod: "",
    onRequest: (_method: string) => {},
    onStop: () => {},
    failSave: false,
    failStart: false,
    stopped: 0,
    started: [] as Binding[],
    saves: [] as Binding[],
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      requests.push({ method: request.method, params: request.params });
      state.onRequest(request.method);
      const result =
        request.method === "channel.list"
          ? []
          : request.method === "invite.directList"
            ? [{ id: "pending" }]
            : { id: state.destination };
      socket.end(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          ...(state.failMethod === request.method ? { error: { message: "rpc failed" } } : { result }),
        })}\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath(dataDir), resolve));
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const bridge = {
    assertLocation: async () => {},
    get: async () => structuredClone(state.binding),
    leaseSignal: async (_sessionID: string, signal?: AbortSignal) => {
      if (!state.binding || state.binding.paused) throw new Error("No active lease");
      return signal ? AbortSignal.any([signal, lease.signal]) : lease.signal;
    },
    registry: { get: async () => ({ checkpoints: state.checkpoints }) },
    stop: async () => {
      state.stopped++;
      lease.abort();
      state.onStop();
    },
    save: async (binding: Binding) => {
      state.binding = structuredClone(binding);
      state.saves.push(structuredClone(binding));
      if (state.failSave) {
        state.failSave = false;
        throw new Error("storage failed");
      }
    },
    start: async (binding: Binding) => {
      if (state.failStart) throw new Error("lease unavailable");
      state.started.push(structuredClone(binding));
    },
  } as unknown as Bridge;
  return { bridge, state, requests, lease };
}

test("join link uses leased writes, preserves identity and activates all channels", async () => {
  const { bridge, state, requests } = await fixture();
  const before = Math.floor(Date.now() / 1000);
  await joinCommunity(bridge, "session", { url: "https://example.test/invite" });
  expect(requests).toEqual([
    { method: "community.join", params: { url: "https://example.test/invite", waitLive: true } },
    { method: "channel.list", params: { community: "new" } },
    { method: "nickname.set", params: { community: "new", name: "Agent" } },
  ]);
  expect(state.binding).toMatchObject({
    community: "new",
    identityID: "identity",
    generation: "generation",
    name: "Agent",
    controllers: ["operator"],
    channels: [],
    delivered: [],
  });
  expect(state.binding!.since).toBeGreaterThanOrEqual(before);
  expect(state.stopped).toBe(1);
  expect(state.started).toEqual([state.binding!]);
});

test("direct accept uses daemon ID result and destination checkpoint only", async () => {
  const { bridge, state, requests } = await fixture();
  state.checkpoints.new = {
    ...state.binding!,
    community: "new",
    since: 42,
    delivered: [["new-event", 50]],
    gaps: [{ type: "gap", community: "new", channel: "channel", reason: "loading", since: 42 }],
    channels: ["stale-selection"],
    name: "Old name",
    controllers: ["other"],
  };
  await joinCommunity(bridge, "session", { inviteID: "invite" });
  expect(requests[0]).toEqual({ method: "invite.directAccept", params: { id: "invite", waitLive: true } });
  expect(state.binding).toMatchObject({
    community: "new",
    since: 42,
    delivered: [["new-event", 50]],
    channels: [],
    gaps: state.checkpoints.new.gaps,
    name: "Agent",
    controllers: ["operator"],
  });
});

test("same-community activation reloads the watcher's final cursor after stopping", async () => {
  const { bridge, state, requests } = await fixture();
  state.destination = "old";
  state.onStop = () => {
    state.binding!.since = 99;
    state.binding!.delivered.push(["late-event", 100]);
  };
  await joinCommunity(bridge, "session", { community: "Old name" });
  expect(requests[0]).toEqual({ method: "community.info", params: { community: "Old name" } });
  expect(state.binding!.since).toBe(99);
  expect(state.binding!.delivered).toContainEqual(["late-event", 100]);
});

test("identity-only attachment can activate its first community", async () => {
  const { bridge, state } = await fixture();
  state.binding!.community = "";
  await joinCommunity(bridge, "session", { community: "new" });
  expect(state.binding!.community).toBe("new");
});

test("exactly one non-empty input is required before RPC or watcher changes", async () => {
  const { bridge, requests, state } = await fixture();
  for (const input of [
    {},
    { url: "" },
    { community: " " },
    { community: "one", inviteID: "two" },
    { community: "one", url: "" },
  ]) {
    await expect(joinCommunity(bridge, "session", input)).rejects.toThrow("exactly one");
  }
  expect(requests).toEqual([]);
  expect(state.stopped).toBe(0);
});

test("paused identities and caller cancellation cannot write membership", async () => {
  const { bridge, requests, state } = await fixture();
  state.binding!.paused = true;
  await expect(joinCommunity(bridge, "session", { community: "new" })).rejects.toThrow("lease");
  state.binding!.paused = false;
  await expect(joinCommunity(bridge, "session", { url: "url" }, AbortSignal.abort())).rejects.toThrow();
  expect(requests).toEqual([]);
});

test("lease loss after join prevents nickname and preserves old watcher state", async () => {
  const { bridge, requests, state, lease } = await fixture();
  state.onRequest = (method) => {
    if (method === "channel.list") lease.abort();
  };
  await expect(joinCommunity(bridge, "session", { url: "url" })).rejects.toThrow("activation failed");
  expect(requests.some((request) => request.method === "nickname.set")).toBe(false);
  expect(state.stopped).toBe(0);
  expect(state.binding!.community).toBe("old");
});

test("post-membership RPC failure reports activation failure without claiming rollback", async () => {
  const { bridge, state } = await fixture();
  state.failMethod = "nickname.set";
  await expect(joinCommunity(bridge, "session", { inviteID: "invite" })).rejects.toThrow("has not been rolled back");
  expect(state.stopped).toBe(0);
  expect(state.binding!.community).toBe("old");
});

test("partial save failure restores latest old binding and restarts it", async () => {
  const { bridge, state } = await fixture();
  state.onStop = () => {
    state.binding!.since = 88;
  };
  state.failSave = true;
  await expect(joinCommunity(bridge, "session", { url: "url" })).rejects.toThrow("activation failed");
  expect(state.binding).toMatchObject({ community: "old", since: 88 });
  expect(state.started).toEqual([state.binding!]);
});

test("successor assignment is never overwritten after the watcher stops", async () => {
  const { bridge, state } = await fixture();
  state.onStop = () => {
    state.binding!.generation = "successor";
  };
  await expect(joinCommunity(bridge, "session", { url: "url" })).rejects.toThrow("attachment changed");
  expect(state.saves).toEqual([]);
  expect(state.started).toEqual([]);
});

test("restart failure retains destination binding and reports activation failure", async () => {
  const { bridge, state } = await fixture();
  state.failStart = true;
  await expect(joinCommunity(bridge, "session", { url: "url" })).rejects.toThrow("activation failed");
  expect(state.binding!.community).toBe("new");
});

test("direct invite listing requires an attachment but no selected community or active lease", async () => {
  const { bridge, state, requests } = await fixture();
  state.binding!.community = "";
  state.binding!.paused = true;
  expect(await listDirectInvites(bridge, "session")).toEqual([{ id: "pending" }]);
  expect(requests).toEqual([{ method: "invite.directList", params: {} }]);
  state.binding = undefined;
  await expect(listDirectInvites(bridge, "session")).rejects.toThrow("Attach an identity");
});
