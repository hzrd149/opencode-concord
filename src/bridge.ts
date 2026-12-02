import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import { claimIdentity, startDaemon } from "./backend.ts";
import { ConcordRpc } from "./rpc.ts";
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
  readonly errors = new Map<string, string>();
  constructor(
    readonly ctx: Context,
    readonly binary: string,
    readonly incomingHeader?: string,
  ) {}

  async get(sessionID: string): Promise<Binding | undefined> {
    return (await this.ctx.storage.get(key(sessionID))) as unknown as Binding | undefined;
  }

  active(sessionID: string): boolean {
    const run = this.running.get(sessionID);
    return !!run && !run.abort.signal.aborted;
  }

  async save(binding: Binding): Promise<void> {
    await this.ctx.storage.set(key(binding.sessionID), JSON.parse(JSON.stringify(binding)));
  }

  async restore(): Promise<void> {
    let after: string | undefined;
    do {
      const page = await this.ctx.storage.scan({ prefix: "binding/", after, limit: 100 });
      for (const entry of page.entries) {
        const binding = entry.value as unknown as Binding;
        if (!binding.paused)
          await this.start(binding).catch((error) => {
            this.errors.set(binding.sessionID, String(error));
          });
      }
      after = page.next;
    } while (after);
  }

  async start(binding: Binding, claimed?: () => Promise<void>): Promise<void> {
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

  async close(): Promise<void> {
    await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
  }

  async disconnect(sessionID: string): Promise<void> {
    await this.stop(sessionID);
    await this.ctx.storage.remove(key(sessionID));
    let after: string | undefined;
    do {
      const page = await this.ctx.storage.scan({ prefix: `route/${sessionID}/`, after, limit: 100 });
      for (const entry of page.entries) await this.ctx.storage.remove(entry.key);
      after = page.next;
    } while (after);
    this.errors.delete(sessionID);
  }

  private async run(binding: Binding, abort: AbortController, release: () => Promise<void>): Promise<void> {
    const rpc = new ConcordRpc(binding.dataDir);
    try {
      while (!abort.signal.aborted) {
        try {
          await startDaemon(this.binary, binding.dataDir, abort.signal);
          abort.signal.throwIfAborted();
          await this.ctx.session.get({ sessionID: binding.sessionID }, { signal: abort.signal });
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
            },
            abort.signal,
          )) {
            this.errors.delete(binding.sessionID);
            await this.observe(binding, event, rpc, abort.signal, views, catchingUp);
            if (isReady(event)) catchingUp = false;
          }
        } catch (error) {
          if (abort.signal.aborted) break;
          if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionNotFoundError") {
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
    this.checkPlace(binding, event);
    if (binding.delivered.some(([id]) => id === event.message.id)) return;
    if (catchingUp) this.checkCatchUpCapacity(binding);
    const route = routeFor(event, views);
    const authorized = binding.controllers.includes(event.message.author);
    const control = /(?:^|\s)!concord\s+(stop|status)\s*$/.exec(event.message.content)?.[1];
    if (authorized && control) {
      if (control === "stop")
        await this.ctx.session.interrupt({ sessionID: binding.sessionID, resume: false }, { signal });
      const session = await this.ctx.session.get({ sessionID: binding.sessionID }, { signal });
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
      const hash = createHash("sha256").update(`${binding.sessionID}:${event.message.id}`).digest("hex");
      await this.ctx.session.prompt(
        {
          sessionID: binding.sessionID,
          id: `msg_${hash}`,
          text: promptFor(binding, event, this.incomingHeader),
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
    const run = this.running.get(sessionID);
    if (binding.paused || !run || run.abort.signal.aborted)
      throw new Error("This session does not hold an active identity lease. Resume its Concord connection first.");
    signal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    await new ConcordRpc(binding.dataDir).call("nickname.set", { community: binding.community, name }, signal);
    // The watcher owns a mutable binding; stop it before updating persisted metadata.
    await this.stop(sessionID);
    const current = await this.get(sessionID);
    if (!current) return;
    current.name = name;
    await this.save(current);
    if (!current.paused) await this.start(current);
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
      return await rpc.call(
        "message.reply",
        { community: binding.community, message: eventID, text, raw: true },
        signal,
      );
    }
    if (route.community !== binding.community) throw new Error("Reply route belongs to a different community.");
    signal.throwIfAborted();
    return await sendReply(rpc, route, eventID, text, signal, explicit?.mode === "inline");
  }
}
