import { expect, test } from "bun:test";
import type { Bridge } from "../src/bridge.ts";
import { list, register, resolve, serializeSession, unregister } from "../src/runtime.ts";

function stub(close: () => Promise<void> = async () => {}) {
  return { close } as unknown as Bridge;
}

test("replacement waits for old close and delayed cleanup cannot evict replacement", async () => {
  const directory = `runtime-${crypto.randomUUID()}`;
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let closes = 0;
  const old = stub(async () => {
    closes++;
    closing.resolve();
    await release.promise;
  });
  const current = stub();
  await register(directory, old);
  const replacement = register(directory, current);
  await closing.promise;
  expect(resolve(directory)).toBeUndefined();
  const delayedCleanup = unregister(directory, old);
  release.resolve();
  await replacement;
  await delayedCleanup;
  expect(closes).toBe(1);
  expect(resolve(directory)).toBe(current);
  expect(list().some(([key, bridge]) => key === directory && bridge === current)).toBe(true);
  await unregister(directory, current);
  expect(resolve(directory)).toBeUndefined();
});

test("cache-busted module imports share bridges and per-session queues", async () => {
  const reloaded = await import(`../src/runtime.ts?reload=${crypto.randomUUID()}`);
  const directory = `runtime-${crypto.randomUUID()}`;
  const session = `session-${crypto.randomUUID()}`;
  const old = stub();
  const current = stub();
  await register(directory, old);
  // This models an executor retained in an old tool snapshot.
  const executor = () => resolve(directory);
  await reloaded.register(directory, current);
  expect(executor()).toBe(current);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = serializeSession(session, async () => {
    started.resolve();
    await release.promise;
    order.push("first");
    throw new Error("failed operation");
  });
  const rejected = first.catch((error: Error) => error.message);
  await started.promise;
  const second = reloaded.serializeSession(session, async () => {
    order.push("second");
  });
  await serializeSession(`${session}-other`, async () => {
    order.push("independent");
  });
  expect(order).toEqual(["independent"]);
  release.resolve();
  expect(await rejected).toBe("failed operation");
  await second;
  expect(order).toEqual(["independent", "first", "second"]);
  await reloaded.unregister(directory, current);
});

test("different locations remain independent while one replacement drains", async () => {
  const a = `runtime-${crypto.randomUUID()}`;
  const b = `runtime-${crypto.randomUUID()}`;
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const old = stub(async () => {
    closing.resolve();
    await release.promise;
  });
  const next = stub();
  const other = stub();
  await register(a, old);
  const replacement = register(a, next);
  await closing.promise;
  await register(b, other);
  expect(resolve(b)).toBe(other);
  release.resolve();
  await replacement;
  await Promise.all([unregister(a, next), unregister(b, other)]);
});
