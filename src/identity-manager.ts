import { createHash, randomUUID } from "node:crypto";
import { mkdir, access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { check } from "proper-lockfile";
import { claimIdentity, provision, startDaemon } from "./backend.ts";
import { assertDeletable, destroyData, exists, hasSigner } from "./identity-data.ts";
import type { Bridge, Context } from "./bridge.ts";
import type { ConnectOptions, IdentityOptions } from "./commands.ts";
import { IdentityRegistry, type Attachment, type IdentityRecord } from "./registry.ts";
import { ConcordRpc } from "./rpc.ts";
import type { Binding } from "./types.ts";
import { resolve as currentRuntime, serializeSession } from "./runtime.ts";

/** What a release stopped, so a failed transfer can put it back. */
interface Source {
  binding?: Binding;
  runtime?: Bridge;
}

const MISSING_KEY =
  "This identity's key is missing from its data directory, so it cannot sign. Restore the key, or detach, forget, or delete the identity.";

/** Operator operations; keys and membership are always owned by the daemon. */
export class IdentityManager {
  constructor(
    readonly ctx: Context,
    readonly bridge: Bridge,
    readonly registry: IdentityRegistry,
    readonly binary: string,
    readonly root: string,
    readonly defaults: IdentityOptions,
    readonly configured: Map<string, IdentityOptions & { dataDir: string }>,
    readonly signal: AbortSignal,
  ) {}

  async create(label: string): Promise<IdentityRecord> {
    if ((await this.registry.list()).some((identity) => identity.label === label))
      throw new Error(`Another identity is already labeled ${label}.`);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const dataDir = join(await realpath(this.root), `identity-${randomUUID()}`);
    try {
      await provision(this.binary, dataDir, this.signal);
      const signer = await new ConcordRpc(dataDir).call<{ pubkey?: string }>("signer.status", {}, this.signal);
      return await this.registry.register({ dataDir, label, pubkey: signer.pubkey });
    } catch (error) {
      // Nothing else has seen this fresh key, so do not leave it behind unlisted.
      await destroyData(dataDir).catch((cleanup) => {
        throw new AggregateError(
          [error, cleanup],
          `Identity creation failed: ${String(error)}; unregistered data remains in ${dataDir}.`,
        );
      });
      throw error;
    }
  }

  /** Release a session's identity, including one whose binding this location can no longer see. */
  async disconnect(sessionID: string): Promise<void> {
    if (await this.bridge.get(sessionID)) return this.bridge.disconnect(sessionID);
    const held = (await this.registry.list()).filter((identity) => identity.attachment?.sessionID === sessionID);
    if (!held.length) throw new Error("Session is not connected.");
    for (const identity of held) await this.release(identity, sessionID, sessionID);
  }

  /** Detach an identity from whichever session holds it, keeping its keys, memberships, and checkpoints. */
  async detach(id: string, from: string, heldSession?: string): Promise<IdentityRecord> {
    const identity = await this.exact(id);
    if (!identity.attachment) throw new Error("This identity is not attached to a session.");
    await this.release(identity, from, heldSession);
    return identity;
  }

  /** Drop an identity from the registry, keeping its keys and data on disk. */
  async forget(id: string, from?: string, heldSession?: string): Promise<IdentityRecord> {
    const identity = await this.exact(id);
    const alias = await this.alias(identity.dataDir);
    if (alias)
      throw new Error(
        `This identity is configured as "${alias}" and would be registered again. Remove it from the plugin's identities option first.`,
      );
    await this.release(identity, from, heldSession);
    await this.leased(identity, async () => {
      await this.registry.remove(identity.id);
    });
    await this.bridge.purgeIdentity(identity.id);
    return identity;
  }

  /** Destroy an identity's keys and data. The entry goes last, so a failed deletion can be retried. */
  async delete(id: string, confirm: string, from?: string, heldSession?: string): Promise<IdentityRecord> {
    const identity = await this.exact(id);
    if (confirm !== identity.label)
      throw new Error(`Deletion not confirmed: --confirm must be the identity's exact label, "${identity.label}".`);
    // Refuse before releasing anything, so a rejected deletion leaves the identity attached and working.
    await assertDeletable(identity.dataDir);
    await this.release(identity, from, heldSession);
    await this.leased(identity, async () => {
      this.signal.throwIfAborted();
      await destroyData(identity.dataDir);
      await this.registry.remove(identity.id);
    });
    await this.bridge.purgeIdentity(identity.id);
    return identity;
  }

  /** Lifecycle changes take the stable ID only: a label may be shared or shadowed by a configured alias. */
  private async exact(id: string): Promise<IdentityRecord> {
    const identity = await this.registry.get(id);
    if (!identity) throw new Error(`Unknown identity ID: ${id}. Run /concord identities.`);
    return identity;
  }

  private async alias(dataDir: string): Promise<string | undefined> {
    for (const [alias, options] of this.configured)
      if ((await realpath(options.dataDir).catch(() => options.dataDir)) === dataDir) return alias;
  }

  /** Hold the controller lease, and re-check under it that no session attached the identity meanwhile. */
  private async leased(identity: IdentityRecord, action: () => Promise<void>): Promise<void> {
    const release = (await exists(identity.dataDir)) ? await claimIdentity(identity.dataDir, () => {}) : undefined;
    try {
      if ((await this.exact(identity.id)).attachment)
        throw new Error("Identity was attached again. Run /concord identities.");
      await action();
    } finally {
      await release?.();
    }
  }

  private async release(identity: IdentityRecord, from?: string, heldSession?: string): Promise<void> {
    const owner = identity.attachment;
    if (owner?.sessionID !== from)
      throw new Error(
        owner
          ? `Identity is attached to ${owner.sessionID}; pass --from ${owner.sessionID} to release it.`
          : "Identity owner changed or --from does not match. Run /concord identities again.",
      );
    if (!owner) return;
    const operation = () => this.releaseOwner(identity, owner);
    if (owner.sessionID === heldSession) await operation();
    else await serializeSession(owner.sessionID, operation);
    await this.bridge.purgeIdentity(identity.id, owner.generation);
    this.bridge.errors.delete(owner.sessionID);
  }

  private async releaseOwner(identity: IdentityRecord, owner: Attachment, stopped: Source = {}): Promise<void> {
    const latest = await this.registry.get(identity.id);
    if (latest?.attachment?.generation !== owner.generation)
      throw new Error("Identity owner changed. Run /concord identities again.");
    const source = currentRuntime(owner.directory);
    const binding = await source?.get(owner.sessionID);
    if (source && binding) {
      if (binding.identityID !== identity.id || binding.generation !== owner.generation)
        throw new Error("Source attachment is unavailable; disconnect it from the owning session first.");
      stopped.binding = binding;
      stopped.runtime = source;
      await source.stop(owner.sessionID);
      stopped.binding = (await source.get(owner.sessionID)) ?? binding;
      await source.disconnect(owner.sessionID);
      return;
    }
    // No local controller: detach only if the OS lease can be acquired, which an active controller in another
    // process prevents. A missing data directory has no lease and nothing left to control.
    const release = (await exists(identity.dataDir)) ? await claimIdentity(identity.dataDir, () => {}) : undefined;
    try {
      this.signal.throwIfAborted();
      await this.registry.detach(identity.id, owner.generation);
    } finally {
      await release?.();
    }
  }

  async registerConfigured(): Promise<void> {
    // Configuration aliases are references, not keys. Register existing configured identities in place.
    for (const [alias, options] of this.configured) {
      const exists = await access(join(options.dataDir, "signer.json")).then(
        () => true,
        () => false,
      );
      if (exists) await this.registry.register({ dataDir: options.dataDir, label: alias });
    }
  }

  async list(): Promise<string> {
    const { identities: records } = await this.snapshot();
    const rows = records.map((identity) => {
      return [
        `${identity.label} [${identity.id}] — ${identity.state}`,
        `  Public key: ${identity.pubkey ?? "not yet read from daemon"}`,
        identity.sessionID
          ? `  Session: ${identity.title ?? "(untitled)"} (${identity.sessionID})\n  Folder: ${identity.directory}`
          : "  Session: unattached",
        identity.keyMissing ? "  Key: missing from its data directory" : "",
        identity.error ? `  Error: ${identity.error}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    });
    return [
      "Concord identities (global registry):",
      ...rows,
      ...(this.configured.size ? [`Configured aliases: ${[...this.configured.keys()].join(", ")}`] : []),
      records.length ? "" : 'No registered identities. Use /concord identity create "Label".',
      "Use /concord use <identity> [community], switch <identity> [community], or transfer <identity> --from <session-id> [community].",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async snapshot(sessionID?: string, signal?: AbortSignal) {
    const records = await this.registry.list();
    const identities = await Promise.all(
      records.map(async (record) => {
        const owner = record.attachment;
        const runtime = owner ? currentRuntime(owner.directory) : undefined;
        const leased = await check(record.dataDir, { realpath: true, stale: 30_000 }).catch(() => false);
        const binding = owner && runtime ? await runtime.get(owner.sessionID) : undefined;
        let sessionMissing = false;
        const session = owner
          ? await this.ctx.session
              .get(
                { sessionID: owner.sessionID },
                { signal: AbortSignal.any([this.signal, ...(signal ? [signal] : []), AbortSignal.timeout(2_000)]) },
              )
              .catch((error) => {
                if (error?._tag === "SessionNotFoundError") sessionMissing = true;
                return undefined;
              })
          : undefined;
        const moved = session?.location?.directory && session.location.directory !== owner?.directory;
        const error = owner ? runtime?.errors.get(owner.sessionID) : undefined;
        let communityStatus = {};
        if (owner && owner.sessionID === sessionID) {
          try {
            const communities = await new ConcordRpc(record.dataDir).call<
              { id: string; name?: string; status?: { phase?: string } }[]
            >(
              "community.list",
              {},
              AbortSignal.any([this.signal, ...(signal ? [signal] : []), AbortSignal.timeout(1_500)]),
            );
            communityStatus = {
              communities: communities.map((community) => ({
                id: community.id,
                name: community.name || "Unnamed community",
                status:
                  community.status?.phase === "dissolved"
                    ? "Dissolved"
                    : community.id !== binding?.community
                      ? "Joined"
                      : error
                        ? "Needs attention"
                        : owner.paused
                          ? "Paused"
                          : moved
                            ? "Transfer required"
                            : runtime?.active(owner.sessionID)
                              ? "Watching"
                              : "Not watching",
              })),
            };
          } catch {
            communityStatus = { communitiesError: "Community status unavailable" };
          }
        }
        return {
          id: record.id,
          label: record.label,
          ...(record.pubkey ? { pubkey: record.pubkey } : {}),
          state: moved
            ? "moved; transfer required"
            : owner?.paused
              ? "paused"
              : owner && runtime?.active(owner.sessionID)
                ? "active"
                : leased
                  ? "controller leased"
                  : owner
                    ? "inactive; resumable"
                    : "available",
          ...(owner ? { sessionID: owner.sessionID, directory: owner.directory } : {}),
          ...((session?.title ?? owner?.title) !== undefined ? { title: session?.title ?? owner?.title } : {}),
          ...(binding?.community ? { community: binding.community } : {}),
          ...(error ? { error } : {}),
          savedCommunities: Object.keys(record.checkpoints).length,
          ...((await hasSigner(record.dataDir)) ? {} : { keyMissing: true }),
          ...(sessionMissing ? { sessionMissing } : {}),
          ...communityStatus,
        };
      }),
    );
    const current = sessionID ? identities.find((identity) => identity.sessionID === sessionID) : undefined;
    return { identities, ...(current ? { current } : {}) };
  }

  async connect(sessionID: string, input: ConnectOptions, switching = false): Promise<string> {
    if (!input.identity)
      throw new Error(
        'Choose an existing identity with --identity <id-or-label>, or create one explicitly: /concord identity create "Label", then /concord use <identity> <community>.',
      );
    let previous = await this.bridge.get(sessionID);
    if (previous && !switching) throw new Error("Session already connected. Use /concord switch or disconnect.");
    const configured = input.identity ? this.configured.get(input.identity) : undefined;
    let identity: IdentityRecord | undefined;
    if (input.identity && !configured) {
      try {
        identity = await this.registry.resolve(input.identity);
      } catch (error) {
        throw new Error(
          `Unknown identity or ambiguous label: ${input.identity}. Use /concord identities. ${String(error)}`,
        );
      }
    }
    const settings = { ...this.defaults, ...configured };
    const hash = createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
    const dataDir = identity?.dataDir ?? configured?.dataDir ?? join(this.root, hash);
    if (previous?.dataDir === dataDir) throw new Error("This identity is already attached here. Use /concord resume.");
    if (identity?.attachment)
      throw new Error(
        `Identity is attached to ${identity.attachment.sessionID} in ${identity.attachment.directory}. Use explicit transfer.`,
      );
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (configured?.dataDir === join(this.root, "named", input.identity!))
      await mkdir(join(this.root, "named"), { recursive: true, mode: 0o700 });
    // Connecting is never key creation. New identities use the explicit create action.
    await access(join(dataDir, "signer.json")).catch(() => {
      throw new Error(
        'This identity has no existing signer. Create an identity explicitly with /concord identity create "Label".',
      );
    });
    await provision(this.binary, dataDir, this.signal);
    const rpc = new ConcordRpc(dataDir);
    const signer = await rpc.call<{ pubkey?: string }>("signer.status", {}, this.signal);
    identity = await this.registry.register({
      dataDir,
      label: input.identity ?? input.name ?? settings.name ?? `Agent-${hash.slice(0, 6)}`,
      pubkey: signer.pubkey,
    });
    if (identity.attachment)
      throw new Error(
        `Identity is attached to ${identity.attachment.sessionID} in ${identity.attachment.directory}. Use explicit transfer.`,
      );
    const release = await claimIdentity(dataDir, (error) => {
      this.bridge.errors.set(sessionID, error.message);
      void this.bridge.stop(sessionID);
    });
    let assignment: IdentityRecord | undefined;
    let disconnected = false;
    try {
      this.signal.throwIfAborted();
      const session = await this.ctx.session.get({ sessionID }, { signal: this.signal });
      await this.bridge.assertLocation(sessionID, this.signal);
      assignment = await this.registry.attach(identity.id, {
        sessionID,
        directory: this.ctx.location.directory,
        title: session.title,
        paused: false,
      });
      const saved = Object.values(identity.checkpoints ?? {});
      const reference = input.community || (saved.length === 1 ? saved[0]!.community : "");
      const community = reference
        ? await rpc.call<{ id: string }>(
            /^https?:\/\//.test(reference) ? "community.join" : "community.info",
            /^https?:\/\//.test(reference) ? { url: reference, waitLive: true } : { community: reference },
            this.signal,
          )
        : { id: "" };
      const checkpoint = identity.checkpoints?.[community.id];
      const channels = community.id
        ? await rpc.call<{ id: string; name: string; accessible: boolean }[]>(
            "channel.list",
            { community: community.id },
            this.signal,
          )
        : [];
      const selected = (community.id ? (input.channels ?? settings.channels ?? checkpoint?.channels ?? []) : []).map(
        (ref) => {
          const matches = channels.filter(
            (channel) => channel.accessible && (channel.id === ref || channel.name === ref),
          );
          if (matches.length !== 1) throw new Error(`Channel must match exactly one accessible channel: ${ref}`);
          return matches[0]!.id;
        },
      );
      const name = input.name ?? settings.name ?? checkpoint?.name ?? identity.label;
      await this.bridge.assertLocation(sessionID, this.signal);
      if (community.id) await rpc.call("nickname.set", { community: community.id, name }, this.signal);
      const binding: Binding = {
        sessionID,
        dataDir,
        identityID: identity.id,
        generation: assignment.attachment!.generation,
        directory: this.ctx.location.directory,
        name,
        community: community.id,
        channels: selected,
        // Operator authority is explicitly configured at the destination, never inherited from another session.
        controllers: settings.controllers ?? [],
        paused: false,
        since: checkpoint?.since ?? Math.floor(Date.now() / 1000),
        delivered: checkpoint?.delivered ?? [],
        gaps: checkpoint?.gaps,
      };
      this.signal.throwIfAborted();
      await this.bridge.assertLocation(sessionID, this.signal);
      if (previous) {
        await this.bridge.stop(sessionID);
        previous = (await this.bridge.get(sessionID)) ?? previous;
        disconnected = true;
        await this.bridge.disconnect(sessionID);
      }
      await this.bridge.save(binding);
      await this.bridge.start(binding, release);
      return `Attached ${name} [${identity.id}]${community.id ? ` to ${community.id}` : " (no community selected)"}. Controllers: ${binding.controllers.length}.
Public key: ${identity.pubkey ?? "unknown"}. Session: ${sessionID}. Folder: ${this.ctx.location.directory}.
Tools: concord_channels discovers destinations; concord_read reads history or threads; concord_send posts new messages;
concord_reply replies by full event ID with automatic routing. Use /concord to manage identities.
Join separately with /concord join <invite-or-community>, or let the agent use concord_join. Direct invites: concord_invites.`;
    } catch (error) {
      const failures: unknown[] = [];
      // Release only our generation, before yielding the physical controller lease.
      try {
        if (assignment?.attachment) await this.registry.release(assignment.id, assignment.attachment.generation);
      } catch (rollback) {
        failures.push(rollback);
      }
      try {
        await release();
      } catch (rollback) {
        failures.push(rollback);
      }
      try {
        if (
          disconnected &&
          previous &&
          (!previous.identityID || !(await this.registry.get(previous.identityID))?.attachment)
        ) {
          const restored =
            previous.identityID && previous.generation
              ? await this.registry.restoreAttachment(previous.identityID, {
                  sessionID: previous.sessionID,
                  directory: previous.directory ?? this.ctx.location.directory,
                  generation: previous.generation,
                  paused: previous.paused,
                })
              : false;
          if (restored) {
            await this.bridge.save(previous);
            if (!previous.paused) await this.bridge.start(previous);
          }
        }
      } catch (rollback) {
        failures.push(rollback);
      }
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          `Concord connection failed: ${String(error)}; rollback also failed.`,
        );
      throw error;
    }
  }

  async transfer(sessionID: string, reference: string, from: string, community = ""): Promise<string> {
    const identity = await this.registry.resolve(reference);
    const owner = identity.attachment;
    if (!owner || owner.sessionID !== from)
      throw new Error("Identity owner changed or --from does not match. Run /concord identities again.");
    if (owner.sessionID === sessionID && owner.directory === this.ctx.location.directory)
      throw new Error("This identity is already attached here. Use /concord resume.");
    const saved = Object.values(identity.checkpoints);
    const targetCommunity = community || (saved.length === 1 ? saved[0]!.community : "");
    if (!(await hasSigner(identity.dataDir))) throw new Error(MISSING_KEY);
    if (/^https?:\/\//.test(targetCommunity))
      throw new Error("Transfer requires an existing community name or ID, not a join invite.");
    if (targetCommunity) {
      // Validate lookup before releasing the source. This read cannot change membership, but needs a running daemon.
      await startDaemon(this.binary, identity.dataDir, this.signal);
      await new ConcordRpc(identity.dataDir).call("community.info", { community: targetCommunity }, this.signal);
    }
    const source: Source = {};
    const releaseSource = () => this.releaseOwner(identity, owner, source);
    try {
      if (from === sessionID) await releaseSource();
      else await serializeSession(from, releaseSource);
      return await this.connect(sessionID, { identity: identity.id, community: targetCommunity }, true);
    } catch (error) {
      const restore = async () => {
        const current = (await this.registry.get(identity.id))?.attachment;
        if (
          source.binding &&
          source.runtime &&
          currentRuntime(owner.directory) === source.runtime &&
          (!current || current.generation === owner.generation)
        ) {
          if (current?.generation === owner.generation || (await this.registry.restoreAttachment(identity.id, owner))) {
            await source.runtime.save(source.binding);
            if (!source.binding.paused) await source.runtime.start(source.binding);
          }
        } else if (!source.binding) {
          await this.registry.restoreAttachment(identity.id, owner);
        }
      };
      try {
        if (from === sessionID) await restore();
        else await serializeSession(from, restore);
      } catch (rollback) {
        throw new AggregateError([error, rollback], `Concord transfer failed: ${String(error)}; rollback also failed.`);
      }
      throw error;
    }
  }
}
