import { Plugin } from "@opencode/plugin";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Bridge } from "./bridge.ts";
import { claimIdentity, provision } from "./backend.ts";
import { ConcordRpc, RpcError } from "./rpc.ts";
import { readConcord, MAX_READ_LIMIT, type ReadRequest } from "./reads.ts";
import type { Binding } from "./types.ts";
import { help, identityOptions, parseConnect, validateName, words, type ConnectOptions } from "./commands.ts";

export default Plugin.define({
  id: "concord",
  async setup(ctx) {
    const shutdown = new AbortController();
    const incomingHeader = ctx.options.incomingHeader;
    if (incomingHeader !== undefined && typeof incomingHeader !== "string")
      throw new Error("incomingHeader must be a string.");
    const executable = typeof ctx.options.binary === "string" ? ctx.options.binary : "concord";
    const binary = executable.startsWith(".") ? resolve(ctx.location.directory, executable) : executable;
    const root =
      typeof ctx.options.identityRoot === "string"
        ? resolve(ctx.location.directory, ctx.options.identityRoot)
        : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode-concord", "identities");
    if (!isAbsolute(root)) throw new Error("identityRoot must be absolute.");
    const defaults = identityOptions(ctx.options.defaults ?? {}, ctx.location.directory);
    if (defaults.dataDir) throw new Error("Put dataDir in a named identity, not shared defaults.");
    const configured = ctx.options.identities ?? {};
    if (typeof configured !== "object" || configured === null || Array.isArray(configured))
      throw new Error("identities must be an object of named identity options.");
    const identities = new Map(
      Object.entries(configured).map(([name, value]) => {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))
          throw new Error("Identity aliases must use letters, digits, hyphens, or underscores.");
        const identity = identityOptions(value, ctx.location.directory);
        return [name, { ...identity, dataDir: identity.dataDir ?? join(root, "named", name) }] as const;
      }),
    );
    const bridge = new Bridge(ctx, binary, incomingHeader);
    // Command execution is serialized to prevent overlapping connect/disconnect transactions.
    let commands = Promise.resolve();
    const connect = async (sessionID: string, input: ConnectOptions) => {
      if (await bridge.get(sessionID))
        throw new Error("Session already connected. Disconnect before changing its binding.");
      const identity = input.identity ? identities.get(input.identity) : undefined;
      if (input.identity && !identity) throw new Error(`Unknown identity: ${input.identity}. Use /concord identities.`);
      const settings = { ...defaults, ...identity };
      const hash = createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
      const dataDir = identity?.dataDir ?? join(root, hash);
      await mkdir(root, { recursive: true, mode: 0o700 });
      if (input.identity && dataDir === join(root, "named", input.identity))
        await mkdir(join(root, "named"), { recursive: true, mode: 0o700 });
      await provision(binary, dataDir, shutdown.signal);
      const release = await claimIdentity(dataDir, (error) => {
        bridge.errors.set(sessionID, error.message);
        void bridge.stop(sessionID);
      });
      try {
        shutdown.signal.throwIfAborted();
        const rpc = new ConcordRpc(dataDir);
        const community = await rpc.call<{ id: string }>(
          /^https?:\/\//.test(input.community) ? "community.join" : "community.info",
          /^https?:\/\//.test(input.community)
            ? { url: input.community, waitLive: true }
            : { community: input.community },
          shutdown.signal,
        );
        const channels = await rpc.call<{ id: string; name: string; accessible: boolean }[]>(
          "channel.list",
          { community: community.id },
          shutdown.signal,
        );
        const selected = (input.channels ?? settings.channels ?? []).map((ref) => {
          const matches = channels.filter((c) => c.accessible && (c.id === ref || c.name === ref));
          if (matches.length !== 1) throw new Error(`Channel must match exactly one accessible channel: ${ref}`);
          return matches[0].id;
        });
        const name = input.name ?? settings.name ?? `Agent-${hash.slice(0, 6)}`;
        await rpc.call("nickname.set", { community: community.id, name }, shutdown.signal);
        const binding: Binding = {
          sessionID,
          dataDir,
          name,
          community: community.id,
          channels: selected,
          controllers: settings.controllers ?? [],
          paused: false,
          since: Math.floor(Date.now() / 1000),
          delivered: [],
        };
        await bridge.save(binding);
        await bridge.start(binding, release);
        return `Connected ${name} to ${community.id}. Controllers: ${binding.controllers.length}.
Tools: concord_channels discovers destinations; concord_read reads history or threads (mode/limit); concord_send posts new messages;
concord_reply replies by full event ID, automatically resolving the channel/type when no saved route exists.
Use /concord nickname "Agent name" to change your community nickname.`;
      } catch (error) {
        await release();
        throw error;
      }
    };

    await ctx.command.transform((editor) => {
      editor.add({
        name: "concord",
        description: "Connect with an invite link; use help for names, identities, channels, and connection controls.",
        execute: ({ sessionID, prompt }) => {
          const task = commands.then(async () => {
            shutdown.signal.throwIfAborted();
            const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(prompt.text.trim());
            const action = match?.[1] ?? "status";
            const argument = match?.[2] ?? "";
            let result: string;
            if (action === "help") {
              result = help;
            } else if (action === "identities") {
              result = identities.size
                ? `Configured identities: ${[...identities.keys()].join(", ")}`
                : "No named identities configured. Connect with an invite to create a dedicated session identity.";
            } else if (action === "connect" || action === "new") {
              const input = parseConnect(argument);
              const target =
                action === "new"
                  ? (
                      await ctx.session.create(
                        {
                          title: input.name ?? "Concord agent",
                          location: { directory: ctx.location.directory },
                        },
                        { signal: shutdown.signal },
                      )
                    ).id
                  : sessionID;
              try {
                result = `${await connect(target, input)} Session: ${target}`;
              } catch (error) {
                if (action === "new") await ctx.session.remove({ sessionID: target });
                throw error;
              }
            } else if (action === "nickname") {
              const args = words(argument);
              if (args.length !== 1) throw new Error('Use /concord nickname "Agent name".');
              validateName(args[0]);
              await bridge.nickname(sessionID, args[0], shutdown.signal);
              result = `Community nickname set to ${args[0]}.`;
            } else if (action === "disconnect") {
              if (argument) throw new Error("disconnect takes no arguments.");
              await bridge.disconnect(sessionID);
              result = "Disconnected. Identity and community membership retained.";
            } else {
              if (!["pause", "resume", "status"].includes(action))
                throw new Error("Unknown command. Use /concord help.");
              if (argument) throw new Error(`${action} takes no arguments.`);
              let binding = await bridge.get(sessionID);
              if (!binding) throw new Error("Session is not connected. Use /concord connect <invite or community>.");
              if (action === "pause" || action === "resume") {
                await bridge.stop(sessionID);
                // The stopped watcher may have admitted and saved another event while stopping.
                binding = (await bridge.get(sessionID)) ?? binding;
                binding.paused = action === "pause";
                await bridge.save(binding);
                if (!binding.paused) await bridge.start(binding);
              }
              let source = "";
              if (action === "status") {
                try {
                  const code = await new ConcordRpc(binding.dataDir).call<{
                    state: "current" | "stale" | "unknown";
                    commit?: string;
                    checkout?: string;
                    warning?: string;
                  }>("daemon.source", {}, AbortSignal.any([shutdown.signal, AbortSignal.timeout(3_000)]));
                  source = [
                    `Daemon code: ${code.state}`,
                    code.commit ? `started ${code.commit}` : "",
                    code.checkout ? `checkout ${code.checkout}` : "",
                    code.warning ?? "",
                  ]
                    .filter(Boolean)
                    .join(" — ");
                } catch (error) {
                  shutdown.signal.throwIfAborted();
                  source =
                    error instanceof RpcError && error.code === "UNKNOWN_METHOD"
                      ? "Daemon code: unknown — daemon predates source checks; run concord daemon restart with this identity's data directory."
                      : `Daemon code: unavailable — ${error instanceof Error ? error.message : "status lookup failed"}`;
                }
              }
              result = [
                `${binding.name} — ${binding.paused ? "paused" : bridge.active(sessionID) ? "active" : "inactive"}`,
                `Community: ${binding.community}`,
                `Channels: ${binding.channels.length ? binding.channels.join(", ") : "all accessible (addressed messages only)"}`,
                `Controllers: ${binding.controllers.length}`,
                `Identity data: ${binding.dataDir}`,
                source,
                ...(binding.gaps ?? []).map(
                  (gap) =>
                    `Catch-up warning: ${gap.channel} (${gap.reason}); requested since ${gap.since}${gap.oldest === undefined ? "" : `, oldest available ${gap.oldest}`}. Recovery may be incomplete.`,
                ),
                bridge.errors.has(sessionID) ? `Error: ${bridge.errors.get(sessionID)}` : "",
              ]
                .filter(Boolean)
                .join("\n");
            }
            shutdown.signal.throwIfAborted();
            await ctx.session.synthetic({ sessionID, text: result }, { signal: shutdown.signal });
          });
          commands = task.catch(() => {});
          return task;
        },
      });
    });
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "concord_channels",
        description:
          "List accessible channels in this session's Concord community before choosing where to read or post.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => {
          const binding = await bridge.get(context.sessionID);
          if (!binding) throw new Error("Session is not connected.");
          const channels = await new ConcordRpc(binding.dataDir).call<{ accessible: boolean }[]>(
            "channel.list",
            { community: binding.community },
            context.signal,
          );
          return { content: JSON.stringify(channels.filter((channel) => channel.accessible)) };
        },
      });
      editor.add({
        name: "concord_send",
        description:
          "Post a new message in this session's Concord community. Use subject for a titled/forum task. Prefer concord_reply for existing conversations. Publish only relevant updates, never private session history.",
        input: {
          type: "object",
          properties: {
            channel: { type: "string" },
            text: { type: "string" },
            subject: { type: "string" },
          },
          required: ["channel", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { channel, text, subject } = input as { channel: string; text: string; subject?: string };
          if (!channel.trim() || !text.trim() || (subject !== undefined && !subject.trim()))
            throw new Error("Channel, text, and any supplied subject must be nonempty.");
          const result = await bridge.send(context.sessionID, channel, text, subject, context.signal);
          return { content: JSON.stringify(result) };
        },
      });
      editor.add({
        name: "concord_reply",
        description:
          "Reply by full event ID in this session's community. Uses a saved route or asks the daemon to resolve channel and reply type automatically. Optional explicit channel defaults to a thread reply; mode inline with channel sends a chat quote instead. Never mirror private session history.",
        input: {
          type: "object",
          properties: {
            eventID: { type: "string" },
            text: { type: "string" },
            channel: { type: "string" },
            mode: { type: "string", enum: ["thread", "inline"] },
          },
          required: ["eventID", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { eventID, text, channel, mode } = input as {
            eventID: string;
            text: string;
            channel?: string;
            mode?: "thread" | "inline";
          };
          if (!/^[a-f0-9]{64}$/.test(eventID) || !text.trim())
            throw new Error("A full event ID and nonempty text are required.");
          if (channel !== undefined && !channel.trim()) throw new Error("Channel must be nonempty.");
          if (mode !== undefined && (!channel || !["thread", "inline"].includes(mode)))
            throw new Error("Reply mode requires a channel and must be thread or inline.");
          const result = await bridge.reply(
            context.sessionID,
            eventID,
            text,
            context.signal,
            channel === undefined ? undefined : { channel, mode },
          );
          return { content: JSON.stringify(result) };
        },
      });
      editor.add({
        name: "concord_read",
        description:
          "Read local Concord context: history (default), threads (list), thread (root and replies), or message (exact locally held full ID). List limits 1–200; message mode ignores limit. No pagination. Coverage gaps include daemon warnings when old message text lacks edits/reactions. Use channel and an event ID from these results with concord_reply to answer existing conversations.",
        input: {
          type: "object",
          properties: {
            channel: { type: "string" },
            mode: { type: "string", enum: ["history", "threads", "thread", "message"] },
            limit: { type: "integer", minimum: 1, maximum: MAX_READ_LIMIT },
            thread: { type: "string", description: "Required for thread mode: root ID, unique prefix, or title." },
            eventID: { type: "string", description: "Required for message mode: full message ID." },
          },
          required: ["channel"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const binding = await bridge.get(context.sessionID);
          if (!binding) throw new Error("Session is not connected.");
          const request = { mode: "history", ...(input as object) } as ReadRequest;
          const result = await readConcord(binding, request, context.signal);
          return { content: JSON.stringify(result) };
        },
      });
    });
    await bridge.restore();
    const events = new AbortController();
    const deleted = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: events.signal })) {
        const task = commands.then(() => bridge.disconnect(event.data.sessionID));
        commands = task.catch(() => {});
        await task;
      }
    })().catch((error) => {
      if (!events.signal.aborted) console.error("Concord session cleanup subscription failed", error);
    });
    return async () => {
      shutdown.abort();
      events.abort();
      await deleted;
      await commands;
      await bridge.close();
    };
  },
});
