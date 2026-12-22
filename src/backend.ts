import { mkdir, access } from "node:fs/promises";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { ConcordRpc } from "./rpc.ts";

/** Oldest released Concord CLI whose daemon RPC this plugin is tested against. */
export const MIN_CONCORD_VERSION = "0.4.0";

/** Describe a daemon's reported version, flagging releases older than the supported minimum. */
export function describeVersion(version: unknown): string {
  if (typeof version !== "string" || !version) return "Daemon version: unknown";
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(value)?.slice(1).map(Number);
  const actual = parse(version);
  const minimum = parse(MIN_CONCORD_VERSION)!;
  const older =
    actual !== undefined && (actual[0]! - minimum[0]! || actual[1]! - minimum[1]! || actual[2]! - minimum[2]!) < 0;
  return older
    ? `Daemon version: ${version} — older than the supported ${MIN_CONCORD_VERSION}; update Concord and restart this identity's daemon.`
    : `Daemon version: ${version}`;
}

/** Bootstrap via an executable; all normal operations use the socket directly. */
export async function startDaemon(binary: string, dataDir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const child = Bun.spawn([binary, "--data-dir", dataDir, "daemon", "start"], {
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, CONCORD_NSEC: undefined, CONCORD_HOME: undefined },
  });
  const timer = setTimeout(() => child.kill(), 30_000);
  const abort = () => {
    child.kill();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    // Drain stderr without exposing potentially sensitive daemon diagnostics.
    const drain = new Response(child.stderr).arrayBuffer();
    const code = await child.exited;
    await drain;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error("Could not start Concord daemon. Check the configured concord executable.");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** A heartbeat lease prevents separate plugin instances from controlling the same identity. */
export async function claimIdentity(
  dataDir: string,
  compromised: (error: Error) => void,
): Promise<() => Promise<void>> {
  try {
    return await lock(dataDir, { realpath: true, stale: 30_000, update: 10_000, onCompromised: compromised });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Never recreate a missing directory: it would look like an identity that lost its key.
    if (code === "ENOENT") throw new Error("This identity's data directory is missing.", { cause: error });
    if (code === "ELOCKED")
      throw new Error("This identity is in use by another controller. Disconnect it there first.", { cause: error });
    throw error;
  }
}

/** Only provision a key in a directory this operation created exclusively. */
export async function provision(binary: string, dataDir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let fresh = false;
  try {
    await mkdir(dataDir, { mode: 0o700 });
    fresh = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!fresh) {
    await access(join(dataDir, "signer.json")).catch(() => {
      throw new Error("Existing identity directory has no saved signer. Configure it with concord before connecting.");
    });
  }
  await startDaemon(binary, dataDir, signal);
  const rpc = new ConcordRpc(dataDir);
  const signer = await rpc.call<{ type: string }>("signer.status", {}, signal);
  if (signer.type === "none") {
    if (!fresh) throw new Error("Existing identity has no signer; refusing to replace it.");
    await rpc.call("signer.setKey", { generate: true }, signal);
  }
}
