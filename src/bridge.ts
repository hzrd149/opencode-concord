import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import { claimIdentity, startDaemon } from "./backend.ts";
import { ConcordRpc } from "./rpc.ts";
import { acknowledge, type Binding, isMessage, type MessageEvent, promptFor } from "./types.ts";

export type Context = Parameters<Plugin.Plugin["setup"]>[0];
const key = (sessionID: string) => `binding/${sessionID}`;

/** Owns one subscription per session, with sequential durable admission before cursor advance. */
export class Bridge {
  private running = new Map<string, { abort: AbortController; task: Promise<void> }>();
  readonly errors = new Map<string, string>();
  constructor(
    readonly ctx: Context,
    readonly binary: string,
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
            if (!isMessage(event) || binding.delivered.some(([id]) => id === event.message.id)) continue;
            await this.deliver(binding, event, rpc, abort.signal);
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

  async deliver(binding: Binding, event: MessageEvent, rpc: ConcordRpc, signal?: AbortSignal): Promise<void> {
    if (event.community !== binding.community) throw new Error("Unexpected community in watch event");
    if (binding.channels.length && !binding.channels.includes(event.channel)) throw new Error("Unexpected channel");
    const authorized = binding.controllers.includes(event.message.author);
    const control = /(?:^|\s)!concord\s+(stop|status)\s*$/.exec(event.message.content)?.[1];
    if (authorized && control) {
      if (control === "stop")
        await this.ctx.session.interrupt({ sessionID: binding.sessionID, resume: false }, { signal });
      const session = await this.ctx.session.get({ sessionID: binding.sessionID }, { signal });
      await rpc.call(
        "message.send",
        {
          community: binding.community,
          channel: event.channel,
          replyTo: event.message.id,
          raw: true,
          text:
            control === "stop"
              ? `${binding.name}: interrupted.`
              : `${binding.name}: connected to session ${session.id}.`,
        },
        signal,
      );
    } else {
      // Persist routing before admission: replies can start as soon as the prompt is accepted.
      await this.ctx.storage.set(`route/${binding.sessionID}/${event.message.id}`, {
        community: event.community,
        channel: event.channel,
        thread: event.message.thread ?? null,
      });
      const hash = createHash("sha256").update(`${binding.sessionID}:${event.message.id}`).digest("hex");
      await this.ctx.session.prompt(
        {
          sessionID: binding.sessionID,
          id: `msg_${hash}`,
          text: promptFor(binding, event),
          metadata: { source: "concord", eventID: event.message.id, author: event.message.author },
          delivery: authorized ? "steer" : "queue",
        },
        { signal },
      );
    }
    acknowledge(binding, event);
    await this.save(binding);
  }

  async reply(sessionID: string, eventID: string, text: string, signal?: AbortSignal): Promise<unknown> {
    const binding = await this.get(sessionID);
    if (!binding) throw new Error("This session is not connected to Concord.");
    const run = this.running.get(sessionID);
    if (binding.paused || !run || run.abort.signal.aborted) {
      throw new Error(
        "This session does not hold an active identity lease. Resume its Concord connection before replying.",
      );
    }
    signal = signal ? AbortSignal.any([signal, run.abort.signal]) : run.abort.signal;
    const route = (await this.ctx.storage.get(`route/${sessionID}/${eventID}`)) as
      | {
          community: string;
          channel: string;
          thread: string | null;
        }
      | undefined;
    if (!route || route.community !== binding.community)
      throw new Error("No reply route for this event in this session.");
    const rpc = new ConcordRpc(binding.dataDir);
    return route.thread
      ? await rpc.call(
          "thread.reply",
          { community: route.community, channel: route.channel, target: eventID, text, raw: true },
          signal,
        )
      : await rpc.call(
          "message.send",
          { community: route.community, channel: route.channel, replyTo: eventID, text, raw: true },
          signal,
        );
  }
}
