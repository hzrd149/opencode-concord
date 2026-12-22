import { access, lstat, readFile, readdir, realpath, rename, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConcordRpc, socketPath } from "./rpc.ts";

/** Directory names this plugin gives identities: explicit creations, and the older per-session hash. */
const OWN_NAME = /^(?:identity-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{24})$/;
/** Everything the Concord CLI keeps at the top of an identity directory, including interrupted writes and backups. */
const CONCORD_FILE =
  /^(?:accounts|cursors|media|signer\.json(?:\..+\.bak)?|config\.json(?:\..+\.tmp)?|daemon\.(?:lock|log|pid|sock))$/;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export async function hasSigner(dataDir: string): Promise<boolean> {
  return access(join(dataDir, "signer.json")).then(
    () => true,
    () => false,
  );
}

/** Refuse to recursively remove anything except an identity directory this plugin created. */
export async function assertDeletable(dataDir: string): Promise<void> {
  const refuse = (reason: string) =>
    new Error(
      `Refusing to delete ${dataDir}: ${reason}. Nothing was deleted; use forget and remove the data yourself.`,
    );
  if (!OWN_NAME.test(basename(dataDir))) throw refuse("this plugin did not create that directory");
  if (!(await exists(dataDir))) return;
  const info = await lstat(dataDir);
  if (!info.isDirectory() || (await realpath(dataDir)) !== dataDir) throw refuse("it is not a plain directory");
  if (process.getuid && info.uid !== process.getuid()) throw refuse("it belongs to another user");
  const unknown = (await readdir(dataDir)).filter((name) => !CONCORD_FILE.test(name));
  if (unknown.length) throw refuse(`it contains files Concord does not own (${unknown.join(", ")})`);
}

/** Stop an identity's daemon and wait until it has finished writing; the RPC reply arrives well before that. */
export async function stopDaemon(dataDir: string, timeout = 20_000): Promise<void> {
  try {
    await new ConcordRpc(dataDir).call("daemon.stop", {}, AbortSignal.timeout(5_000));
  } catch (error) {
    if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  // Removing the pid file is the daemon's last step. A crashed daemon leaves one naming a dead process.
  const deadline = Date.now() + timeout;
  for (;;) {
    const text = await readFile(join(dataDir, "daemon.pid"), "utf8").catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (text === undefined) return;
    const pid = Number(text.trim());
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) return;
    if (Date.now() >= deadline) throw new Error(`The Concord daemon for ${dataDir} did not stop in time.`);
    await delay(100);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Irreversibly destroy an identity's keys and data. The caller holds its lease. Moving the directory aside first
 * means a daemon started late finds no key; an interrupted removal is finished by calling this again.
 */
export async function destroyData(dataDir: string): Promise<void> {
  await assertDeletable(dataDir);
  const doomed = `${dataDir}.deleting`;
  if (await exists(dataDir)) {
    await stopDaemon(dataDir);
    await rm(doomed, { recursive: true, force: true });
    await rename(dataDir, doomed);
  }
  await rm(doomed, { recursive: true, force: true });
  const socket = socketPath(dataDir);
  if (dirname(socket) !== dataDir) {
    // Long paths put the socket in its own runtime directory. Leftovers there hold no identity data.
    await unlink(socket).catch(() => {});
    await rmdir(dirname(socket)).catch(() => {});
  }
}
