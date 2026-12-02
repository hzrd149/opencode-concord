import { afterEach, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConcordRpc, RpcError, socketPath } from "../src/rpc.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function daemon(reply: (socket: Socket, request: any) => void) {
  const dir = await mkdtemp(join(tmpdir(), "concord-test-"));
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString();
      const end = buffer.indexOf("\n");
      if (end >= 0) reply(socket, JSON.parse(buffer.slice(0, end)));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath(dir), resolve));
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return new ConcordRpc(dir);
}

test("RPC handles fragmented NDJSON and preserves Unicode", async () => {
  const rpc = await daemon((socket, request) => {
    expect(request.method).toBe("community.list");
    const bytes = Buffer.from('{"jsonrpc":"2.0","id":1,"result":["☕"]}\n');
    const split = bytes.indexOf(Buffer.from("☕")) + 1;
    socket.write(bytes.subarray(0, split));
    socket.end(bytes.subarray(split));
  });
  expect(await rpc.call("community.list")).toEqual(["☕"]);
});

test("RPC exposes structured daemon errors", async () => {
  const rpc = await daemon((socket) =>
    socket.end(
      JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        error: { message: "not ready", data: { code: "NOT_READY" } },
      }) + "\n",
    ),
  );
  try {
    await rpc.call("watch");
    throw new Error("expected error");
  } catch (error) {
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe("NOT_READY");
  }
});

test("watch cancellation closes a silent socket", async () => {
  const rpc = await daemon(() => {});
  const abort = new AbortController();
  const stream = rpc.stream("watch", {}, abort.signal);
  const next = stream.next();
  abort.abort();
  await expect(next).rejects.toThrow();
});

test("watch delivers events before its final response", async () => {
  const rpc = await daemon((socket) =>
    socket.end(
      '{"method":"stream","params":{"id":1,"data":{"type":"ready"}}}\n' + '{"jsonrpc":"2.0","id":1,"result":null}\n',
    ),
  );
  const stream = rpc.stream("watch", {}, new AbortController().signal);
  expect(await stream.next()).toEqual({ value: { type: "ready" }, done: false });
  expect(await stream.next()).toEqual({ value: null, done: true });
});
