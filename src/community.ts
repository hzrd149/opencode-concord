import type { Bridge } from "./bridge.ts";
import { ConcordRpc } from "./rpc.ts";
import type { Binding } from "./types.ts";

function sameAttachment(left: Binding, right: Binding): boolean {
  return (
    left.identityID === right.identityID &&
    left.generation === right.generation &&
    left.dataDir === right.dataDir &&
    left.sessionID === right.sessionID
  );
}

/** Caller serializes session mutations, just as for attach, pause, and nickname. */
export async function joinCommunity(
  bridge: Bridge,
  sessionID: string,
  input: { community?: string; url?: string; inviteID?: string },
  signal?: AbortSignal,
): Promise<unknown> {
  const values = [input.community, input.url, input.inviteID].filter((value) => value !== undefined);
  if (values.length !== 1 || typeof values[0] !== "string" || !values[0].trim())
    throw new Error("Supply exactly one non-empty community, url, or inviteID.");
  const binding = await bridge.get(sessionID);
  if (!binding) throw new Error("Attach an identity to this session before joining a community.");
  const lease = await bridge.leaseSignal(sessionID, signal);
  lease.throwIfAborted();
  const rpc = new ConcordRpc(binding.dataDir);
  let membershipAttempted = false;
  let destination: string | undefined;
  try {
    const method =
      input.url !== undefined
        ? "community.join"
        : input.inviteID !== undefined
          ? "invite.directAccept"
          : "community.info";
    const params =
      input.url !== undefined
        ? { url: input.url, waitLive: true }
        : input.inviteID !== undefined
          ? { id: input.inviteID, waitLive: true }
          : { community: input.community };
    membershipAttempted = method !== "community.info";
    const result = await rpc.call<{ id: string }>(method, params, lease);
    if (!result || typeof result.id !== "string" || !result.id) throw new Error("Concord returned no community ID.");
    destination = result.id;
    lease.throwIfAborted();
    // Resolve the channel surface before changing the session's destination. An empty
    // selection means all accessible channels, including ones added later.
    await rpc.call("channel.list", { community: destination }, lease);
    lease.throwIfAborted();
    await bridge.assertLocation(sessionID, lease);
    await rpc.call("nickname.set", { community: destination, name: binding.name }, lease);
    lease.throwIfAborted();
    await bridge.stop(sessionID);
    // Stopping flushes the watcher's cursor; the binding read before network I/O is stale.
    const latest = await bridge.get(sessionID);
    if (!latest || !sameAttachment(binding, latest) || latest.paused || latest.community !== binding.community)
      throw new Error("Identity attachment changed while activating the community.");
    let next: Binding | undefined;
    try {
      signal?.throwIfAborted();
      await bridge.assertLocation(sessionID, signal);
      const checkpoint =
        latest.community === destination
          ? latest
          : latest.identityID
            ? (await bridge.registry?.get(latest.identityID))?.checkpoints[destination]
            : undefined;
      next = {
        ...latest,
        community: destination,
        channels: [],
        since: checkpoint?.since ?? Math.floor(Date.now() / 1000),
        delivered: structuredClone(checkpoint?.delivered ?? []),
        gaps: structuredClone(checkpoint?.gaps),
      };
      await bridge.save(next);
    } catch (error) {
      // save can fail after persisting the checkpoint or even the session binding.
      // Never restore over a successor assignment or a separately changed destination.
      const current = await bridge.get(sessionID);
      if (
        current &&
        sameAttachment(latest, current) &&
        !current.paused &&
        (current.community === latest.community || current.community === next?.community)
      ) {
        try {
          await bridge.save(latest);
          await bridge.start(latest);
        } catch (restoreError) {
          throw new Error(`Could not restore the previous session binding: ${String(restoreError)}`, { cause: error });
        }
      }
      throw error;
    }
    await bridge.start(next);
    return { community: destination, channels: [], identityID: latest.identityID };
  } catch (error) {
    if (membershipAttempted || destination)
      throw new Error(
        `Community activation failed: ${String(error)}. ${
          membershipAttempted ? "Membership may already be saved; it has not been rolled back. " : ""
        }Previous community membership is retained.`,
        { cause: error },
      );
    throw error;
  }
}

export async function listDirectInvites(bridge: Bridge, sessionID: string, signal?: AbortSignal): Promise<unknown> {
  const binding = await bridge.get(sessionID);
  if (!binding) throw new Error("Attach an identity to this session before listing direct invites.");
  return new ConcordRpc(binding.dataDir).call("invite.directList", {}, signal);
}
