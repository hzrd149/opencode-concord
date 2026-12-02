import { afterEach, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConcord, type ReadRequest } from "../src/reads.ts";
import { RpcError, socketPath } from "../src/rpc.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function daemon(
  reply: (socket: Socket, request: { id: number; method: string; params: Record<string, unknown> }) => void,
) {
  const dataDir = await mkdtemp(join(tmpdir(), "concord-reads-"));
  const sockets = new Set<Socket>();
  const requests: unknown[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      requests.push(request);
      reply(socket, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath(dataDir), resolve));
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  return { binding: { dataDir, community: "bound-community" }, requests };
}

function respond(socket: Socket, result: unknown) {
  socket.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n`);
}

const message = { id: "a".repeat(64), content: "Feedback ☕", edited: true, reactions: [] };

test("history forwards only supported bounded params and preserves daemon DTOs/order", async () => {
  const { binding, requests } = await daemon((socket) => respond(socket, [message]));
  const result = await readConcord(binding, { mode: "history", channel: "feedback", limit: 150 });
  expect(requests).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "message.list",
      params: { community: "bound-community", channel: "feedback", limit: 150 },
    },
  ]);
  expect(result).toMatchObject({
    mode: "history",
    messages: [message],
    complete: false,
    pagination: "unsupported",
    limit: 150,
  });
  expect(result.gaps.join(" ")).toContain("loading");
});

test("thread listing preserves daemon summaries and reports its bounded channel scan", async () => {
  const threads = [{ ...message, subject: "Feedback", replies: 3, lastActivity: 123 }];
  const { binding, requests } = await daemon((socket) => respond(socket, threads));
  const result = await readConcord(binding, { mode: "threads", channel: "feedback", limit: 20 });
  expect(requests).toMatchObject([
    {
      method: "thread.list",
      params: { community: binding.community, channel: "feedback", limit: 20 },
    },
  ]);
  expect(result).toMatchObject({
    mode: "threads",
    threads,
    limit: 20,
    complete: false,
    pagination: "unsupported",
  });
  expect(result.gaps.join(" ")).toContain("2,000");
});

test("thread fetch uses thread.show and reports its bounded channel scan", async () => {
  const view = { root: message, replies: [{ id: "b".repeat(64), thread: message.id, content: "Reply" }] };
  const { binding, requests } = await daemon((socket) => respond(socket, view));
  const result = await readConcord(binding, { mode: "thread", channel: "feedback", thread: message.id });
  expect(requests).toMatchObject([
    {
      method: "thread.show",
      params: { community: binding.community, channel: "feedback", thread: message.id, limit: 30 },
    },
  ]);
  expect(result).toMatchObject({ mode: "thread", ...view, complete: false });
  expect(result.gaps.join(" ")).toContain("2,000");
});

test("message lookup uses exact daemon lookup and preserves projection warnings", async () => {
  const warning = "Original text only; edit and reactions outside the recent window are unavailable.";
  const { binding, requests } = await daemon((socket) =>
    socket.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: message, warnings: [warning] }) + "\n"),
  );
  const result = await readConcord(binding, {
    mode: "message",
    channel: "feedback",
    eventID: message.id.toUpperCase(),
  });
  expect(result).toMatchObject({ mode: "message", message });
  expect(result.gaps).toContain(warning);
  expect(requests).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "message.show",
      params: { community: binding.community, channel: "feedback", message: message.id },
    },
  ]);
});

test("exact lookup failures propagate without a misleading recent-window fallback", async () => {
  const { binding, requests } = await daemon((socket) =>
    socket.end(
      JSON.stringify({
        id: 1,
        error: { message: "Not held locally", data: { code: "NOT_FOUND" } },
      }) + "\n",
    ),
  );
  await expect(readConcord(binding, { mode: "message", channel: "feedback", eventID: message.id })).rejects.toThrow(
    "Not held locally",
  );
  expect(requests).toHaveLength(1);
});

test("invalid limits and references fail before opening a socket", async () => {
  const { binding, requests } = await daemon((socket) => respond(socket, []));
  for (const limit of [0, -1, 201, 1.5, NaN, Infinity]) {
    await expect(readConcord(binding, { mode: "history", channel: "feedback", limit })).rejects.toThrow("Limit");
  }
  const invalid: ReadRequest[] = [
    { mode: "history", channel: " " },
    { mode: "thread", channel: "feedback", thread: "" },
    { mode: "message", channel: "feedback", eventID: "aaaaaaaa" },
  ];
  for (const request of invalid) await expect(readConcord(binding, request)).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test("daemon permission and not-found errors propagate without fallback RPCs", async () => {
  const { binding, requests } = await daemon((socket) =>
    socket.end(
      `${JSON.stringify({
        id: 1,
        error: { message: "Channel inaccessible", data: { code: "FORBIDDEN" } },
      })}\n`,
    ),
  );
  try {
    await readConcord(binding, { mode: "thread", channel: "private", thread: message.id });
    throw new Error("Expected daemon error");
  } catch (error) {
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe("FORBIDDEN");
  }
  expect(requests).toHaveLength(1);
});

test("cancelling an in-flight read closes its socket", async () => {
  let received!: () => void;
  let closed!: () => void;
  const ready = new Promise<void>((resolve) => (received = resolve));
  const disconnected = new Promise<void>((resolve) => (closed = resolve));
  const { binding } = await daemon((socket) => {
    socket.on("end", () => socket.end());
    socket.on("close", closed);
    received();
  });
  const controller = new AbortController();
  const pending = readConcord(binding, { mode: "history", channel: "feedback" }, controller.signal);
  const rejected = pending.catch((error: unknown) => error);
  await ready;
  controller.abort();
  expect(await rejected).toBeInstanceOf(Error);
  await disconnected;
});
