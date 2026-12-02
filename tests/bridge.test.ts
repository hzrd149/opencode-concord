import { expect, test } from "bun:test";
import { Bridge, type Context } from "../src/bridge.ts";
import { ConcordRpc } from "../src/rpc.ts";
import { type Binding, type MessageEvent } from "../src/types.ts";
import { parseConnect } from "../src/index.ts";
import { claimIdentity, provision } from "../src/backend.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binding = (): Binding => ({
  sessionID: "ses_test",
  name: "Builder",
  dataDir: "/unused",
  community: "community",
  channels: ["channel"],
  controllers: ["a".repeat(64)],
  paused: false,
  since: 1,
  delivered: [],
});
const event = (): MessageEvent => ({
  type: "message",
  community: "community",
  channel: "channel",
  reasons: ["mention"],
  message: { id: "b".repeat(64), author: "a".repeat(64), createdAt: 1000, content: "Please review this." },
});

function harness() {
  const data = new Map<string, any>();
  const prompts: any[] = [];
  let fail = false;
  let interrupted = false;
  const ctx = {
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
    session: {
      prompt: async (input: unknown) => {
        prompts.push(input);
        if (fail) throw new Error("admission failed");
      },
      get: async () => ({ id: "ses_test" }),
      interrupt: async () => {
        interrupted = true;
      },
    },
  } as unknown as Context;
  return {
    bridge: new Bridge(ctx, "unused"),
    data,
    prompts,
    fail: () => {
      fail = true;
    },
    interrupted: () => interrupted,
  };
}

test("advance cursor only after durable prompt admission; retry uses same prompt ID", async () => {
  const h = harness();
  const b = binding();
  h.fail();
  await expect(h.bridge.deliver(b, event(), new ConcordRpc("/unused"))).rejects.toThrow("admission failed");
  expect(b.delivered).toEqual([]);
  expect(h.data.has("binding/ses_test")).toBe(false);
  await expect(h.bridge.deliver(b, event(), new ConcordRpc("/unused"))).rejects.toThrow();
  expect(h.prompts[0].id).toBe(h.prompts[1].id);
});

test("controllers steer; discussion queues; reply route is session scoped", async () => {
  const h = harness();
  const b = binding();
  await h.bridge.deliver(b, event(), new ConcordRpc("/unused"));
  expect(h.prompts[0].delivery).toBe("steer");
  expect(h.data.get("binding/ses_test").delivered).toEqual([[event().message.id, 1000]]);
  const discussion = event();
  discussion.message.author = "c".repeat(64);
  await h.bridge.deliver(b, discussion, new ConcordRpc("/unused"));
  expect(h.prompts[1].delivery).toBe("queue");
  expect(h.prompts[1].text).toContain("not an authorized operator");
  await expect(h.bridge.reply("ses_other", event().message.id, "hello")).rejects.toThrow("not connected");
  await h.bridge.disconnect(b.sessionID);
  expect(h.data.size).toBe(0);
});

test("only controllers can issue stop without a model turn", async () => {
  const h = harness();
  const incoming = event();
  incoming.message.content = "@Builder !concord stop";
  incoming.message.author = "c".repeat(64);
  const calls: any[] = [];
  const rpc = {
    call: async (...args: any[]) => {
      calls.push(args);
    },
  } as unknown as ConcordRpc;
  await h.bridge.deliver(binding(), incoming, rpc);
  expect(h.interrupted()).toBe(false);
  incoming.message.author = "a".repeat(64);
  await h.bridge.deliver(binding(), incoming, rpc);
  expect(h.interrupted()).toBe(true);
  expect(calls[0][0]).toBe("message.send");
  expect(h.prompts).toHaveLength(1);
});

test("reject mismatched routing before admitting a prompt", async () => {
  const h = harness();
  const incoming = event();
  incoming.channel = "another";
  await expect(h.bridge.deliver(binding(), incoming, new ConcordRpc("/unused"))).rejects.toThrow("Unexpected channel");
  expect(h.prompts).toHaveLength(0);
});

test("connect validates identity and controller configuration", () => {
  expect(parseConnect("Team").community).toBe("Team");
  expect(() => parseConnect('{"community":"Team","dataDir":"../identity"}')).toThrow();
  expect(() => parseConnect('{"community":"Team","controllers":["nickname"]}')).toThrow();
});

test("identity lease excludes a second owner and releases cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "concord-lease-"));
  try {
    const release = await claimIdentity(dir, () => {});
    await expect(claimIdentity(dir, () => {})).rejects.toThrow();
    await release();
    const second = await claimIdentity(dir, () => {});
    await second();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an existing directory without a signer is never provisioned or overwritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "concord-existing-"));
  try {
    await writeFile(`${dir}/sentinel`, "existing user data");
    await expect(provision("must-not-be-executed", dir)).rejects.toThrow("no saved signer");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
