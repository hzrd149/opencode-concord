import { Plugin } from "@opencode/plugin";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Bridge } from "./bridge.ts";
import { claimIdentity, provision } from "./backend.ts";
import { ConcordRpc } from "./rpc.ts";
import type { Binding } from "./types.ts";

interface ConnectOptions {
  community: string;
  name?: string;
  dataDir?: string;
  channels?: string[];
  controllers?: string[];
}

/** Accept a bare community/invite, or JSON for advanced settings without shell parsing. */
export function parseConnect(text: string): ConnectOptions {
  const input = text.trim();
  const value = input.startsWith("{") ? JSON.parse(input) : { community: input };
  if (!value || typeof value.community !== "string" || !value.community.trim())
    throw new Error("Supply a community name or invite URL.");
  if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim() || value.name.length > 32))
    throw new Error("Name must be 1–32 characters.");
  if (value.dataDir !== undefined && (typeof value.dataDir !== "string" || !isAbsolute(value.dataDir)))
    throw new Error("dataDir must be absolute.");
  for (const field of ["channels", "controllers"]) {
    if (
      value[field] !== undefined &&
      (!Array.isArray(value[field]) || !value[field].every((v: unknown) => typeof v === "string"))
    )
      throw new Error(`${field} must be a string array.`);
  }
  if (value.controllers?.some((v: string) => !/^[a-f0-9]{64}$/.test(v)))
    throw new Error("Controllers must be full lowercase hex pubkeys.");
  return value;
}

export default Plugin.define({
  id: "concord",
  async setup(ctx) {
    const binary = typeof ctx.options.binary === "string" ? ctx.options.binary : "concord";
    const root =
      typeof ctx.options.identityRoot === "string"
        ? ctx.options.identityRoot
        : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode-concord", "identities");
    if (!isAbsolute(root)) throw new Error("identityRoot must be absolute.");
    const bridge = new Bridge(ctx, binary);
    // Command execution is serialized to prevent overlapping connect/disconnect transactions.
    let commands = Promise.resolve();
    const connect = async (sessionID: string, input: ConnectOptions) => {
      if (await bridge.get(sessionID))
        throw new Error("Session already connected. Disconnect before changing its binding.");
      const hash = createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
      const dataDir = input.dataDir ?? join(root, hash);
      await mkdir(root, { recursive: true, mode: 0o700 });
      await provision(binary, dataDir);
      const release = await claimIdentity(dataDir, (error) => {
        bridge.errors.set(sessionID, error.message);
        void bridge.stop(sessionID);
      });
      try {
        const rpc = new ConcordRpc(dataDir);
        const community = await rpc.call<{ id: string }>(
          /^https?:\/\//.test(input.community) ? "community.join" : "community.info",
          /^https?:\/\//.test(input.community)
            ? { url: input.community, waitLive: true }
            : { community: input.community },
        );
        const channels = await rpc.call<{ id: string; name: string; accessible: boolean }[]>("channel.list", {
          community: community.id,
        });
        const selected = (input.channels ?? []).map((ref) => {
          const matches = channels.filter((c) => c.accessible && (c.id === ref || c.name === ref));
          if (matches.length !== 1) throw new Error(`Channel must match exactly one accessible channel: ${ref}`);
          return matches[0].id;
        });
        const name = input.name ?? `Agent-${hash.slice(0, 6)}`;
        await rpc.call("nickname.set", { community: community.id, name });
        const binding: Binding = {
          sessionID,
          dataDir,
          name,
          community: community.id,
          channels: selected,
          controllers: input.controllers ?? [],
          paused: false,
          since: Math.floor(Date.now() / 1000),
          delivered: [],
        };
        await bridge.save(binding);
        await bridge.start(binding, release);
        return `Connected ${name} to ${community.id}. Controllers: ${binding.controllers.length}.`;
      } catch (error) {
        await release();
        throw error;
      }
    };

    await ctx.command.transform((editor) => {
      editor.add({
        name: "concord",
        description: "connect/new <community or JSON>, status, pause, resume, disconnect",
        execute: ({ sessionID, prompt }) => {
          const task = commands.then(async () => {
            const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(prompt.text.trim());
            const action = match?.[1] ?? "status";
            const argument = match?.[2] ?? "";
            let result: string;
            if (action === "connect" || action === "new") {
              const input = parseConnect(argument);
              const target =
                action === "new"
                  ? (
                      await ctx.session.create({
                        title: input.name ?? "Concord agent",
                        location: { directory: ctx.location.directory },
                      })
                    ).id
                  : sessionID;
              try {
                result = `${await connect(target, input)} Session: ${target}`;
              } catch (error) {
                if (action === "new") await ctx.session.remove({ sessionID: target });
                throw error;
              }
            } else if (action === "disconnect") {
              await bridge.disconnect(sessionID);
              result = "Disconnected. Identity and community membership retained.";
            } else {
              let binding = await bridge.get(sessionID);
              if (!binding) throw new Error("Session is not connected. Use /concord connect <invite or community>.");
              if (action === "pause" || action === "resume") {
                await bridge.stop(sessionID);
                // The stopped watcher may have admitted and saved another event while stopping.
                binding = (await bridge.get(sessionID)) ?? binding;
                binding.paused = action === "pause";
                await bridge.save(binding);
                if (!binding.paused) await bridge.start(binding);
              } else if (action !== "status") {
                throw new Error("Expected connect, new, status, pause, resume, or disconnect.");
              }
              result = JSON.stringify(
                {
                  ...binding,
                  delivered: undefined,
                  active: bridge.active(sessionID),
                  error: bridge.errors.get(sessionID),
                },
                null,
                2,
              );
            }
            await ctx.session.synthetic({ sessionID, text: result });
          });
          commands = task.catch(() => {});
          return task;
        },
      });
    });
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "concord_reply",
        description: "Reply to an incoming Concord event in its original channel or thread.",
        input: {
          type: "object",
          properties: { eventID: { type: "string" }, text: { type: "string" } },
          required: ["eventID", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { eventID, text } = input as { eventID: string; text: string };
          if (!/^[a-f0-9]{64}$/.test(eventID) || !text.trim())
            throw new Error("A full event ID and nonempty text are required.");
          const result = await bridge.reply(context.sessionID, eventID, text, context.signal);
          return { content: JSON.stringify(result) };
        },
      });
      editor.add({
        name: "concord_read",
        description: "Read recent messages from a channel in this session's bound Concord community.",
        input: {
          type: "object",
          properties: { channel: { type: "string" } },
          required: ["channel"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const binding = await bridge.get(context.sessionID);
          if (!binding) throw new Error("Session is not connected.");
          const result = await new ConcordRpc(binding.dataDir).call(
            "message.list",
            {
              community: binding.community,
              channel: (input as { channel: string }).channel,
              limit: 30,
            },
            context.signal,
          );
          return { content: JSON.stringify(result) };
        },
      });
    });
    await bridge.restore();
    const events = new AbortController();
    const deleted = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: events.signal })) {
        await bridge.disconnect(event.data.sessionID);
      }
    })().catch((error) => {
      if (!events.signal.aborted) console.error("Concord session cleanup subscription failed", error);
    });
    return async () => {
      events.abort();
      await deleted;
      await commands;
      await bridge.close();
    };
  },
});
