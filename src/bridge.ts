import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import { claimIdentity, startDaemon } from "./backend.ts";
import { hasSigner } from "./identity-data.ts";
import { ConcordRpc } from "./rpc.ts";
import type { IdentityRegistry } from "./registry.ts";
import { serializeSession } from "./runtime.ts";
import {
  acknowledge,
  acknowledgeSeen,
  finishCatchUp,
  type Binding,
  isGap,
  isMessage,
  isSeen,
  type MessageEvent,
  promptFor,
} from "./types.ts";

export type Context = Parameters<Plugin.Plugin["setup"]>[0];
const key = (sessionID: string) => `binding/${sessionID}`;
// Fail closed rather than evict uncommitted replay IDs or let a stalled catch-up grow without bound.
const MAX_CATCH_UP_IDS = 16_384;
const isReady = (event: unknown): boolean =>
  !!event && typeof event === "object" && "type" in event && event.type === "ready";
interface Route {
  community: string;
  channel: string;
  thread: string | null;
}

function routeFor(event: MessageEvent, views: ReadonlyMap<string, string>): Route {
  const message = event.message;
  const root =
    message.kind === 11 ||
    (message.kind === 9 && !message.replyTo && (message.subject !== undefined || views.get(event.channel) === "forum"));
  return { community: event.community, channel: event.channel, thread: message.thread ?? (root ? message.id : null) };
}

function sendReply(
  rpc: ConcordRpc,
  route: Route,
  eventID: string,
  text: string,
  signal?: AbortSignal,
  inline = false,
): Promise<unknown> {
  return route.thread
    ? rpc.call(
        "thread.reply",
        { community: route.community, channel: route.channel, target: eventID, text, raw: true },
        signal,
      )
    : rpc.call(
        "message.send",
        {
          community: route.community,
          channel: route.channel,
          replyTo: eventID,
          text,
          raw: true,
          ...(inline ? { inline: true } : {}),
        },
        signal,
      );
}

/** Owns one subscription per session, with sequential durable admission before cursor advance. */
export class Bridge {
  private running = new Map<string, { abort: AbortController; task: Promise<void> }>();
  private closing?: Promise<void>;
  onClose?: () => Promise<void>;
  readonly errors = new Map<string, string>();
  constructor(
    readonly ctx: Context,
    readonly binary: string,
    readonly incomingHeader?: string,
    readonly registry?: IdentityRegistry,
    readonly owners: readonly string[] = [],
  ) {}

  async get(sessionID: string): Promise<Binding | undefined> {
    const binding = (await this.ctx.storage.get(key(sessionID))) as unknown as Binding | undefined;
    if (!binding) return;
    if (binding.directory && binding.directory !== this.ctx.location.directory) return;
    if (binding.identityID && this.registry) {
      const owner = (await this.registry.get(binding.identityID))?.attachment;
      if (
        !owner ||
        owner.sessionID !== sessionID ||
        owner.generation !== binding.generation ||
        owner.directory !== this.ctx.location.directory
      )
        return;
    }
    return binding;
  }

  async assertLocation(sessionID: string, signal?: AbortSignal): Promise<void> {
    const session = await this.ctx.session.get({ sessionID }, { signal });
    if (session.location?.directory && session.location.directory !== this.ctx.location.directory)
      throw Object.assign(new Error("Session moved; explicit identity transfer required."), { code: "SESSION_MOVED" });
  }

  private async owns(binding: Binding): Promise<boolean> {
    try {
      await this.assertLocation(binding.sessionID);
    } catch {
      return false;
    }
    if (!this.registry || !binding.identityID) return true;
    const current = await this.get(binding.sessionID);
    return (
      !!current &&
      current.identityID === binding.identityID &&
      current.generation === binding.generation &&
      current.dataDir === binding.dataDir &&
      current.community === binding.community &&
      !current.paused
    );
  }

  /** Called only after authoritative session deletion, including recovery after missed delete events. */
  async forgetDeleted(sessionID: string): Promise<void> {
    await this.stop(sessionID);
    if (this.registry) {
      for (const identity of await this.registry.list()) {
        const owner = identity.attachment;
        if (owner?.sessionID === sessionID && owner.directory === this.ctx.location.directory)
          await this.registry.release(identity.id, owner.generation);
      }
    }
    const stored = (await this.ctx.storage.get(key(sessionID))) as unknown as Binding | undefined;
    if (!stored?.directory || stored.directory === this.ctx.location.directory)
      await this.ctx.storage.remove(key(sessionID));
  }

  active(sessionID: string): boolean {
    const run = this.running.get(sessionID);
    return !!run && !run.abort.signal.aborted;
  }

  async leaseSignal(sessionID: string, signal?: AbortSignal): Promise<AbortSignal> {
    const binding = await this.get(sessionID);
    const run = this.running.get(sessionID);
    if (!binding) throw new Error("Session has no identity. Use /concord to create or attach one.");
    if (binding.paused || !run || run.abort.signal.aborted)
      throw new Error("This session does not hold an active identity lease. Resume its Concord connection first.");
    const combined = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    combined.throwIfAborted();
    await this.assertLocation(sessionID, combined);
    return combined;
  }

  async save(binding: Binding): Promise<void> {
    if (binding.community && binding.identityID && binding.generation && this.registry)
      await this.registry.saveCheckpoint(binding.identityID, binding, binding.generation);
    await this.ctx.storage.set(key(binding.sessionID), JSON.parse(JSON.stringify(binding)));
  }

  /** Register legacy keys in place, never provision or replace them during restore. */
  async adopt(binding: Binding): Promise<Binding> {
    if (!this.registry) return binding;
    const session = await this.ctx.session.get({ sessionID: binding.sessionID });
    if (session.location?.directory && session.location.directory !== this.ctx.location.directory)
      throw new Error("Session belongs to another OpenCode location.");
    const identity = await this.registry.register({ dataDir: binding.dataDir, label: binding.name });
    const record = await this.registry.attach(identity.id, {
      sessionID: binding.sessionID,
      directory: this.ctx.location.directory,
      title: session.title,
      paused: binding.paused,
    });
    return {
      ...binding,
      directory: this.ctx.location.directory,
      identityID: record.id,
      generation: record.attachment!.generation,
    };
  }

  async restore(): Promise<void> {
    let after: string | undefined;
    do {
      const page = await this.ctx.storage.scan({ prefix: "binding/", after, limit: 100 });
      for (const entry of page.entries) {
        let binding = entry.value as unknown as Binding;
        if (binding.directory && binding.directory !== this.ctx.location.directory) continue;
        await serializeSession(binding.sessionID, async () => {
          try {
            const latest = (await this.ctx.storage.get(key(binding.sessionID))) as unknown as Binding | undefined;
            if (!latest || (latest.directory && latest.directory !== this.ctx.location.directory)) return;
            binding = latest;
            const session = await this.ctx.session.get({ sessionID: binding.sessionID });
            if (session.location?.directory && session.location.directory !== this.ctx.location.directory) return;
            if (!binding.identityID) {
              binding = await this.adopt(binding);
              await this.save(binding);
            } else {
              const current = await this.get(binding.sessionID);
              if (!current) return;
              binding = current;
            }
            if (!binding.paused) await this.start(binding);
          } catch (error) {
            if (
              typeof error === "object" &&
              error !== null &&
              "_tag" in error &&
              error._tag === "SessionNotFoundError"
            ) {
              await this.forgetDeleted(binding.sessionID);
              return;
            }
            this.errors.set(binding.sessionID, String(error));
          }
        });
      }
      after = page.next;
    } while (after);
  }

  async start(binding: Binding, claimed?: () => Promise<void>): Promise<void> {
    if (this.closing) throw new Error("Concord controller is unloading.");
    if (this.running.has(binding.sessionID)) return;
    const abort = new AbortController();
    const release =
      claimed ??
      (await claimIdentity(binding.dataDir, (error) => {
        this.errors.set(binding.sessionID, error.message);
        abort.abort();
      }));
    const task = this.run(binding, abort, release).catch((error) => {
      if (!abort.signal.aborted) this.errors.set(binding.sessionID, String(error));
    });
    this.running.set(binding.sessionID, { abort, task });
    void task.finally(() => {
      if (this.running.get(binding.sessionID)?.task === task) this.running.delete(binding.sessionID);
    });
  }

  async stop(sessionID: string): Promise<void> {
    const run = this.running.get(sessionID);
    run?.abort.abort();
    await run?.task;
  }

  close(): Promise<void> {
    if (!this.closing) {
      for (const run of this.running.values()) run.abort.abort();
      this.closing = (async () => {
        await this.onClose?.();
        await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
      })();
    }
    return this.closing;
  }

  async disconnect(sessionID: string): Promise<void> {
    const binding = await this.get(sessionID);
    if (!binding) return;
    await this.stop(sessionID);
    if (binding.identityID && binding.generation && this.registry)
      await this.registry.detach(binding.identityID, binding.generation);
    await this.purge(sessionID);
    this.errors.delete(sessionID);
  }

  /** Remove stored bindings of a released identity, whichever location saved them. */
  async purgeIdentity(identityID: string, generation?: string): Promise<void> {
    const sessions: string[] = [];
    let after: string | undefined;
    do {
      const page = await this.ctx.storage.scan({ prefix: "binding/", after, limit: 100 });
      for (const entry of page.entries) {
        const binding = entry.value as unknown as Binding;
        if (binding.identityID === identityID && (!generation || binding.generation === generation))
          sessions.push(binding.sessionID);
      }
      after = page.next;
    } while (after);
    for (const sessionID of sessions) await this.purge(sessionID);
  }

  private async purge(sessionID: string): Promise<void> {
    await this.ctx.storage.remove(key(sessionID));
    let after: string | undefined;
    do {
      const page = await this.ctx.storage.scan({ prefix: `route/${sessionID}/`, after, limit: 100 });
      for (const entry of page.entries) await this.ctx.storage.remove(entry.key);
      after = page.next;
    } while (after);
  }

  private async run(binding: Binding, abort: AbortController, release: () => Promise<void>): Promise<void> {
    const rpc = new ConcordRpc(binding.dataDir);
    try {
      while (!abort.signal.aborted) {
        try {
          await this.assertLocation(binding.sessionID, abort.signal);
          if (!(await this.owns(binding))) {
            this.errors.set(binding.sessionID, "Identity assignment or session location changed; transfer required.");
            abort.abort();
            break;
          }
          // Starting a daemon without its key would leave an identity that looks active but cannot sign.
          if (!(await hasSigner(binding.dataDir)))
            throw new Error("This identity's key is missing from its data directory.");
          await startDaemon(this.binary, binding.dataDir, abort.signal);
          abort.signal.throwIfAborted();
          await this.assertLocation(binding.sessionID, abort.signal);
          // The registry rejects a daemon that now signs as another key, so a cursor never crosses identities.
          let signer: string | undefined;
          if (binding.identityID && this.registry) {
            const status = await rpc.call<{ pubkey?: string }>("signer.status", {}, abort.signal);
            const identity = await this.registry
              .confirmSigner(binding.identityID, status.pubkey)
              .catch((error: unknown) => {
                if (error instanceof Error && error.message === "Identity pubkey mismatch")
                  throw new Error(
                    "Concord daemon now signs with a different key than this identity; delivery is held until its signer is restored.",
                  );
                throw error;
              });
            signer = identity.pubkey;
          }
          if (!binding.community) {
            this.errors.delete(binding.sessionID);
            await new Promise<void>((resolve) => {
              if (abort.signal.aborted) resolve();
              else abort.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            break;
          }
          const channels = await rpc.call<{ id: string; view: string }[]>(
            "channel.list",
            { community: binding.community },
            abort.signal,
          );
          const views = new Map(channels.map((channel) => [channel.id, channel.view]));
          let catchingUp = true;
          for await (const event of rpc.stream(
            "watch",
            {
              community: binding.community,
              channels: binding.channels.length ? binding.channels : undefined,
              forMe: true,
              self: false,
              since: binding.since,
              skip: binding.delivered.map(([id]) => id),
              // Concord 0.4.0 ends the stream instead of resuming under a different signer.
              ...(signer ? { signer } : {}),
            },
            abort.signal,
          )) {
            if (!(await this.owns(binding))) {
              this.errors.set(binding.sessionID, "Identity assignment changed; controller stopped.");
              abort.abort();
              break;
            }
            this.errors.delete(binding.sessionID);
            await this.observe(binding, event, rpc, abort.signal, views, catchingUp);
            if (isReady(event)) catchingUp = false;
          }
          // The daemon ends a watch when it replaces its client or signer; reconnect and resume from the cursor.
          if (!abort.signal.aborted) await delay(500, undefined, { signal: abort.signal }).catch(() => {});
        } catch (error) {
          if (abort.signal.aborted) break;
          if (error instanceof Error && "code" in error && error.code === "SESSION_MOVED") {
            this.errors.set(binding.sessionID, error.message);
            abort.abort();
            break;
          }
          if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionNotFoundError") {
            if (binding.identityID && binding.generation && this.registry)
              await this.registry.release(binding.identityID, binding.generation);
            await this.ctx.storage.remove(key(binding.sessionID));
            break;
          }
          this.errors.set(binding.sessionID, error instanceof Error ? error.message : "Connection failed");
          await delay(2_000, undefined, { signal: abort.signal }).catch(() => {});
        }
      }
    } finally {
      await release();
    }
  }

  /** Persist cursor-only events without admitting a prompt. Gap warnings survive reconnects. */
  async observe(
    binding: Binding,
    event: unknown,
    rpc: ConcordRpc,
    signal?: AbortSignal,
    views: ReadonlyMap<string, string> = new Map(),
    catchingUp = false,
  ): Promise<void> {
    if (catchingUp && isReady(event)) {
      const next = { ...binding, delivered: [...binding.delivered] };
      finishCatchUp(next);
      await this.save(next);
      Object.assign(binding, next);
    } else if (isSeen(event)) {
      if (binding.delivered.some(([id]) => id === event.id)) return;
      if (catchingUp) this.checkCatchUpCapacity(binding);
      const next = { ...binding, delivered: [...binding.delivered] };
      acknowledgeSeen(next, event, !catchingUp);
      await this.save(next);
      Object.assign(binding, next);
    } else if (isGap(event)) {
      this.checkPlace(binding, event);
      const gap = {
        type: event.type,
        community: event.community,
        channel: event.channel,
        reason: event.reason,
        since: event.since,
        oldest: event.oldest,
      };
      const next = {
        ...binding,
        gaps: [...(binding.gaps ?? []).filter((held) => held.channel !== event.channel), gap].slice(-64),
      };
      await this.save(next);
      Object.assign(binding, next);
    } else if (isMessage(event)) {
      await this.deliver(binding, event, rpc, signal, views, catchingUp);
    }
  }

  private checkCatchUpCapacity(binding: Binding): void {
    if (binding.delivered.length >= MAX_CATCH_UP_IDS)
      throw new Error(
        "Concord catch-up cursor reached 16384 IDs; replay retained without advancing. Operator recovery required.",
      );
  }

  private checkPlace(binding: Binding, event: { community: string; channel: string }): void {
    if (event.community !== binding.community) throw new Error("Unexpected community in watch event");
    if (binding.channels.length && !binding.channels.includes(event.channel)) throw new Error("Unexpected channel");
  }

  async deliver(
    binding: Binding,
    event: MessageEvent,
    rpc: ConcordRpc,
    signal?: AbortSignal,
    views: ReadonlyMap<string, string> = new Map(),
    catchingUp = false,
  ): Promise<void> {
    if (!(await this.owns(binding))) throw new Error("Identity assignment changed; stale controller delivery refused.");
    this.checkPlace(binding, event);
    if (binding.delivered.some(([id]) => id === event.message.id)) return;
    if (catchingUp) this.checkCatchUpCapacity(binding);
    const route = routeFor(event, views);
    const authorized = this.owners.includes(event.message.author) || binding.controllers.includes(event.message.author);
    const control = /(?:^|\s)!concord\s+(stop|status)\s*$/.exec(event.message.content)?.[1];
    if (authorized && control) {
      await this.assertLocation(binding.sessionID, signal);
      if (control === "stop")
        await this.ctx.session.interrupt({ sessionID: binding.sessionID, resume: false }, { signal });
      const session = await this.ctx.session.get({ sessionID: binding.sessionID }, { signal });
      await this.assertLocation(binding.sessionID, signal);
      await sendReply(
        rpc,
        route,
        event.message.id,
        control === "stop" ? `${binding.name}: interrupted.` : `${binding.name}: connected to session ${session.id}.`,
        signal,
      );
    } else {
      // Persist routing before admission: replies can start as soon as the prompt is accepted.
      await this.ctx.storage.set(`route/${binding.sessionID}/${event.message.id}`, { ...route });
      await this.assertLocation(binding.sessionID, signal);
      const hash = createHash("sha256").update(`${binding.sessionID}:${event.message.id}`).digest("hex");
      await this.ctx.session.prompt(
        {
          sessionID: binding.sessionID,
          id: `msg_${hash}`,
          text: promptFor(binding, event, this.incomingHeader, this.owners),
          metadata: { source: "concord", eventID: event.message.id, author: event.message.author },
          delivery: authorized ? "steer" : "queue",
        },
        { signal },
      );
    }
    const next = { ...binding, delivered: [...binding.delivered] };
    acknowledge(next, event, !catchingUp);
    await this.save(next);
    Object.assign(binding, next);
  }

  async send(
    sessionID: string,
    channel: string,
    text: string,
    subject?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const binding = await this.get(sessionID);
    if (!binding) throw new Error("This session is not connected to Concord.");
    if (!binding.community) throw new Error("No community selected. Use /concord join or concord_join.");
    const run = this.running.get(sessionID);
    if (binding.paused || !run || run.abort.signal.aborted) {
      throw new Error(
        "This session does not hold an active identity lease. Resume its Concord connection before sending.",
      );
    }
    signal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    signal.throwIfAborted();
    const rpc = new ConcordRpc(binding.dataDir);
    const channels = await rpc.call<{ id: string; name: string; accessible: boolean }[]>(
      "channel.list",
      { community: binding.community },
      signal,
    );
    // A pause/unload during resolution must not start a new write under the old lease.
    signal.throwIfAborted();
    await this.assertLocation(sessionID, signal);
    const matches = channels.filter((entry) => entry.accessible && (entry.id === channel || entry.name === channel));
    if (matches.length !== 1) throw new Error(`Channel must match exactly one accessible channel: ${channel}`);
    return await rpc.call(
      "message.send",
      {
        community: binding.community,
        channel: matches[0].id,
        text,
        raw: true,
        ...(subject === undefined ? {} : { subject }),
      },
      signal,
    );
  }

  async nickname(sessionID: string, name: string, signal?: AbortSignal): Promise<void> {
    const binding = await this.get(sessionID);
    if (!binding) throw new Error("This session is not connected to Concord.");
    if (!binding.community) throw new Error("No community selected. Use /concord join or concord_join.");
    const run = this.running.get(sessionID);
    if (binding.paused || !run || run.abort.signal.aborted)
      throw new Error("This session does not hold an active identity lease. Resume its Concord connection first.");
    signal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    await this.assertLocation(sessionID, signal);
    await new ConcordRpc(binding.dataDir).call("nickname.set", { community: binding.community, name }, signal);
    // The watcher owns a mutable binding; stop it before updating persisted metadata.
    await this.stop(sessionID);
    const current = await this.get(sessionID);
    if (!current) return;
    current.name = name;
    await this.save(current);
    if (!current.paused) await this.start(current);
  }

  async react(
    sessionID: string,
    eventID: string,
    reaction: string,
    signal?: AbortSignal,
    channel?: string,
  ): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/.test(eventID) || !reaction.trim())
      throw new Error("A full event ID and nonempty reaction are required.");
    if (channel !== undefined && !channel.trim()) throw new Error("Channel must be nonempty.");
    const binding = await this.get(sessionID);
    if (!binding) throw new Error("This session is not connected to Concord.");
    if (!binding.community) throw new Error("No community selected. Use concord_join first.");
    const lease = await this.leaseSignal(sessionID, signal);
    const rpc = new ConcordRpc(binding.dataDir);
    if (channel === undefined) {
      const route = (await this.ctx.storage.get(`route/${sessionID}/${eventID}`)) as Route | undefined;
      if (!route) throw new Error("No saved route for this post. Supply its channel name or ID with the reaction.");
      if (route.community !== binding.community) throw new Error("Reaction route belongs to a different community.");
      channel = route.channel;
    } else {
      const channels = await rpc.call<{ id: string; name: string; accessible: boolean }[]>(
        "channel.list",
        { community: binding.community },
        lease,
      );
      const matches = channels.filter((item) => item.accessible && (item.id === channel || item.name === channel));
      if (matches.length !== 1) throw new Error("Channel must match exactly one accessible channel.");
      channel = matches[0]!.id;
    }
    lease.throwIfAborted();
    await this.assertLocation(sessionID, lease);
    return rpc.call("message.react", { community: binding.community, channel, message: eventID, reaction }, lease);
  }

  async reply(
    sessionID: string,
    eventID: string,
    text: string,
    signal?: AbortSignal,
    explicit?: { channel: string; mode?: "thread" | "inline" },
  ): Promise<unknown> {
    const binding = await this.get(sessionID);
    if (!binding) throw new Error("This session is not connected to Concord.");
    if (!binding.community) throw new Error("No community selected. Use /concord join or concord_join.");
    const run = this.running.get(sessionID);
    if (binding.paused || !run || run.abort.signal.aborted) {
      throw new Error(
        "This session does not hold an active identity lease. Resume its Concord connection before replying.",
      );
    }
    signal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    let route = (await this.ctx.storage.get(`route/${sessionID}/${eventID}`)) as Route | undefined;
    const rpc = new ConcordRpc(binding.dataDir);
    if (explicit) {
      const channels = await rpc.call<{ id: string; name: string; accessible: boolean }[]>(
        "channel.list",
        { community: binding.community },
        signal,
      );
      const matches = channels.filter(
        (entry) => entry.accessible && (entry.id === explicit.channel || entry.name === explicit.channel),
      );
      if (matches.length !== 1)
        throw new Error(`Channel must match exactly one accessible channel: ${explicit.channel}`);
      route = {
        community: binding.community,
        channel: matches[0].id,
        thread: explicit.mode === "inline" ? null : eventID,
      };
    }
    if (!route) {
      signal.throwIfAborted();
      await this.assertLocation(sessionID, signal);
      return await rpc.call(
        "message.reply",
        { community: binding.community, message: eventID, text, raw: true },
        signal,
      );
    }
    if (route.community !== binding.community) throw new Error("Reply route belongs to a different community.");
    signal.throwIfAborted();
    await this.assertLocation(sessionID, signal);
    return await sendReply(rpc, route, eventID, text, signal, explicit?.mode === "inline");
  }
}
