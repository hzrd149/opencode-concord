import type { Bridge } from "./bridge.ts";

interface State {
  bridges: Map<string, Bridge>;
  directories: Map<string, Promise<void>>;
  sessions: Map<string, Promise<void>>;
}

// Keep both ownership and queues across cache-busted plugin module imports.
const symbol = Symbol.for("opencode-concord.runtime.v1");
const global = globalThis as typeof globalThis & { [symbol]?: State };
const state = (global[symbol] ??= {
  bridges: new Map(),
  directories: new Map(),
  sessions: new Map(),
});

function serialized<T>(queues: Map<string, Promise<void>>, key: string, operation: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

/** Withdraw the old incarnation before draining it; never expose overlapping owners. */
export function register(directory: string, bridge: Bridge): Promise<void> {
  return serialized(state.directories, directory, async () => {
    const previous = state.bridges.get(directory);
    if (previous === bridge) return;
    state.bridges.delete(directory);
    await previous?.close();
    state.bridges.set(directory, bridge);
  });
}

/** Resolve at execution time, not when registering a tool snapshot. */
export function resolve(directory: string): Bridge | undefined {
  return state.bridges.get(directory);
}

/** A delayed cleanup from an old setup must not remove or close its replacement. */
export function unregister(directory: string, bridge: Bridge): Promise<void> {
  return serialized(state.directories, directory, async () => {
    if (state.bridges.get(directory) !== bridge) return;
    state.bridges.delete(directory);
    await bridge.close();
  });
}

/** Snapshot for ownership reconciliation; callers must recheck after awaiting. */
export function list(): ReadonlyArray<readonly [string, Bridge]> {
  return [...state.bridges.entries()];
}

/** Resolve ownership inside the operation, after preceding session mutations finish. */
export function serializeSession<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
  return serialized(state.sessions, sessionID, operation);
}
