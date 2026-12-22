import { Plugin } from "@opencode/plugin";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describeVersion } from "./backend.ts";
import { Bridge } from "./bridge.ts";
import { IdentityRegistry } from "./registry.ts";
import { IdentityManager } from "./identity-manager.ts";
import { ConcordManage, ConcordStatus, type CommandResult } from "./status-rpc.ts";
import { joinCommunity, listDirectInvites } from "./community.ts";
import { register, resolve as currentRuntime, unregister, serializeSession } from "./runtime.ts";
import { ConcordRpc, RpcError } from "./rpc.ts";
import { readConcord, MAX_READ_LIMIT, type ReadRequest } from "./reads.ts";
import { parseOwners } from "./owners.ts";
import {
  help,
  identityOptions,
  parseConnect,
  parseIdentity,
  validateName,
  words,
  type ConnectOptions,
} from "./commands.ts";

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
    const registryRoot =
      typeof ctx.options.registryRoot === "string"
        ? resolve(ctx.location.directory, ctx.options.registryRoot)
        : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode-concord", "registry");
    const registry = new IdentityRegistry(registryRoot);
    const owners = parseOwners(ctx.options.owners);
    const bridge = new Bridge(ctx, binary, incomingHeader, registry, owners);
    const manager = new IdentityManager(ctx, bridge, registry, binary, root, defaults, identities, shutdown.signal);
    // Command execution is serialized to prevent overlapping connect/disconnect transactions.
    let commands = Promise.resolve();
    const reads = new Set<Promise<unknown>>();
    const events = new AbortController();
    let deleted: Promise<void> = Promise.resolve();
    bridge.onClose = async () => {
      shutdown.abort();
      events.abort();
      await deleted;
      await commands;
      await Promise.allSettled([...reads]);
    };
    await register(ctx.location.directory, bridge);
    try {
      const toolBridge = async (sessionID: string) => {
        const session = await ctx.session.get({ sessionID });
        const owner = currentRuntime(session.location?.directory ?? ctx.location.directory);
        if (!owner) throw new Error("Concord controller is reloading or unavailable. Retry after reload.");
        return owner;
      };
      await ctx.rpc.register(ConcordStatus, {
        snapshot: async (input, context) =>
          manager.snapshot((input as { sessionID?: string }).sessionID, context.signal),
      });
      const connect = (sessionID: string, input: ConnectOptions) => manager.connect(sessionID, input);

      const command = async (text: string, session: string | undefined): Promise<CommandResult> => {
        const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
        const action = match?.[1] ?? "identities";
        const argument = match?.[2] ?? "";
        const readOnly = ["help", "identities", "status", "invites"].includes(action);
        // These describe or change the identity list itself; everything else acts on one session.
        const global = ["help", "identities", "identity"].includes(action);
        if (!global && !session) throw new Error("Open a session to use this Concord command.");
        const sessionID = session ?? "";
        const execute = async (): Promise<CommandResult> => {
          shutdown.signal.throwIfAborted();
          let result: string;
          if (action === "help") {
            result = help;
          } else if (action === "identities") {
            if (argument) throw new Error("identities takes no arguments.");
            result = await manager.list();
          } else if (action === "identity") {
            const input = parseIdentity(argument);
            if (input.action === "create") {
              const identity = await manager.create(input.label);
              result = `Created ${identity.label} [${identity.id}]. Public key: ${identity.pubkey ?? "unknown"}.
This identity is not attached to a session yet.
Operator: run /concord use ${identity.id} to attach it to this session. No community is required.
Then join separately with /concord join <invite-link-or-community>, or ask the agent to use concord_join.
Agent tools operate only on the session's attached identity; concord_join cannot attach or switch identities.`;
            } else if (input.action === "rename") {
              const identity = await registry.resolve(input.identity);
              await registry.rename(identity.id, input.label);
              result = `Identity ${identity.id} is now labeled ${input.label}. Community nickname is unchanged.`;
            } else if (input.action === "detach") {
              const identity = await manager.detach(input.identity, input.from, session);
              result = `Detached ${identity.label} from ${input.from}. Its keys and memberships are kept.`;
            } else if (input.action === "forget") {
              const identity = await manager.forget(input.identity, input.from, session);
              result = `Forgot ${identity.label}. Its keys and data remain in ${identity.dataDir}, and its daemon may still be running.`;
            } else {
              const identity = await manager.delete(input.identity, input.confirm, input.from, session);
              result = `Permanently deleted ${identity.label} and its keys.`;
            }
          } else if (action === "use" || action === "switch") {
            const args = words(argument);
            if (args.length < 1 || args.length > 2) throw new Error(`Use /concord ${action} <identity> [community].`);
            result = await manager.connect(
              sessionID,
              { identity: args[0], community: args[1] ?? "" },
              action === "switch",
            );
          } else if (action === "transfer") {
            const args = words(argument);
            if ((args.length !== 3 && args.length !== 4) || args[1] !== "--from")
              throw new Error("Use /concord transfer <identity> --from <session-id> [community].");
            result = await manager.transfer(sessionID, args[0]!, args[2]!, args[3]);
          } else if (action === "join" || action === "accept-invite") {
            const args = words(argument);
            if (args.length !== 1)
              throw new Error(`Use /concord ${action} <${action === "join" ? "invite-or-community" : "invite-id"}>.`);
            const input =
              action === "accept-invite"
                ? { inviteID: args[0]! }
                : /^https?:\/\//.test(args[0]!)
                  ? { url: args[0]! }
                  : { community: args[0]! };
            result = JSON.stringify(await joinCommunity(bridge, sessionID, input, shutdown.signal));
          } else if (action === "invites") {
            if (argument) throw new Error("invites takes no arguments.");
            result = JSON.stringify(await listDirectInvites(bridge, sessionID, shutdown.signal));
          } else if (action === "connect" || action === "new") {
            const input = parseConnect(argument);
            if (!input.identity)
              throw new Error(
                'Key creation is explicit. Use /concord identity create "Label", then /concord use <identity>. To attach and join together, pass --identity <existing-identity>.',
              );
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
            await manager.disconnect(sessionID);
            result = "Disconnected. Identity and community membership retained.";
          } else {
            if (!["pause", "resume", "status"].includes(action)) throw new Error("Unknown command. Use /concord help.");
            if (argument) throw new Error(`${action} takes no arguments.`);
            let binding = await bridge.get(sessionID);
            if (!binding) throw new Error("Session is not connected. Use /concord connect <invite or community>.");
            if (action === "pause" || action === "resume") {
              await bridge.assertLocation(sessionID, shutdown.signal);
              await bridge.stop(sessionID);
              // The stopped watcher may have admitted and saved another event while stopping.
              binding = (await bridge.get(sessionID)) ?? binding;
              binding.paused = action === "pause";
              if (binding.identityID && binding.generation)
                await registry.setPaused(binding.identityID, binding.generation, binding.paused);
              await bridge.save(binding);
              if (!binding.paused) await bridge.start(binding);
            }
            let source = "";
            let version = "";
            if (action === "status") {
              try {
                const status = await new ConcordRpc(binding.dataDir).call<{ version?: string }>(
                  "daemon.status",
                  {},
                  AbortSignal.any([shutdown.signal, AbortSignal.timeout(3_000)]),
                );
                version = describeVersion(status?.version);
              } catch (error) {
                shutdown.signal.throwIfAborted();
                version = `Daemon version: unavailable — ${error instanceof Error ? error.message : "status lookup failed"}`;
              }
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
              `Community: ${binding.community || "none selected; use /concord join"}`,
              `Channels: ${binding.channels.length ? binding.channels.join(", ") : "all accessible (addressed messages only)"}`,
              `Controllers: ${binding.controllers.length}`,
              `Identity data: ${binding.dataDir}`,
              binding.identityID
                ? `Identity: ${binding.identityID} · Session: ${binding.sessionID} · Folder: ${binding.directory}`
                : "",
              version,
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
          if (global || readOnly) return { text: result };
          // The attached agent needs to know what it is connected as. The change itself is already made,
          // so failing to post it is not a failed command.
          const posted = await ctx.session.synthetic({ sessionID, text: result }, { signal: shutdown.signal }).then(
            () => true,
            () => false,
          );
          return { text: result, posted };
        };
        const task = readOnly
          ? execute()
          : commands.then(() =>
              serializeSession("concord:operator-commands", () =>
                session ? serializeSession(session, execute) : execute(),
              ),
            );
        if (readOnly) {
          reads.add(task);
          void task.finally(() => reads.delete(task)).catch(() => {});
        } else
          commands = task.then(
            () => {},
            () => {},
          );
        return task;
      };
      // An RPC rather than an OpenCode command: the TUI owns /concord, and OpenCode would list a second one beside it.
      await ctx.rpc.register(ConcordManage, {
        command: async (input) => {
          const { text, sessionID } = input as { text: string; sessionID?: string };
          try {
            return { ...(await command(text, sessionID)) };
          } catch (error) {
            // Undeclared RPC failures lose their message in transit.
            return { error: error instanceof Error ? error.message : String(error) };
          }
        },
      });
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "concord_join",
          description:
            "Join a community using this session's existing identity, or accept a direct invite. Supply exactly one of url (invite link), community (already joined name/ID), or inviteID (from concord_invites). Activates that community for this session; previous membership is retained. Never creates or switches identity.",
          input: {
            type: "object",
            properties: { url: { type: "string" }, community: { type: "string" }, inviteID: { type: "string" } },
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const result = await serializeSession(context.sessionID, async () =>
              joinCommunity(
                await toolBridge(context.sessionID),
                context.sessionID,
                input as { url?: string; community?: string; inviteID?: string },
                context.signal,
              ),
            );
            return { content: JSON.stringify(result) };
          },
        });
        editor.add({
          name: "concord_invites",
          description:
            "List received direct community invites for this session's attached identity. Accept a chosen invite with concord_join {inviteID}. Listing never accepts automatically.",
          input: { type: "object", properties: {}, additionalProperties: false },
          execute: async (_input, context) => ({
            content: JSON.stringify(
              await listDirectInvites(await toolBridge(context.sessionID), context.sessionID, context.signal),
            ),
          }),
        });
        editor.add({
          name: "concord_channels",
          description:
            "List accessible channels in this session's Concord community before choosing where to read or post.",
          input: { type: "object", properties: {}, additionalProperties: false },
          execute: async (_input, context) => {
            const binding = await (await toolBridge(context.sessionID)).get(context.sessionID);
            if (!binding) throw new Error("Session is not connected.");
            if (!binding.community) throw new Error("No community selected. Use concord_join first.");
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
            const result = await serializeSession(context.sessionID, async () =>
              (await toolBridge(context.sessionID)).send(context.sessionID, channel, text, subject, context.signal),
            );
            return { content: JSON.stringify(result) };
          },
        });
        editor.add({
          name: "concord_react",
          description:
            "React to a post by full event ID using this session's attached identity. Use an emoji such as ✅ or 👀, or + for a like. Incoming posts have saved channel routing; otherwise supply the channel name or ID. Prefer a reaction for acknowledgements that do not need a written reply.",
          input: {
            type: "object",
            properties: {
              eventID: { type: "string" },
              reaction: { type: "string" },
              channel: { type: "string" },
            },
            required: ["eventID", "reaction"],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const { eventID, reaction, channel } = input as {
              eventID: string;
              reaction: string;
              channel?: string;
            };
            const result = await serializeSession(context.sessionID, async () =>
              (await toolBridge(context.sessionID)).react(
                context.sessionID,
                eventID,
                reaction,
                context.signal,
                channel,
              ),
            );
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
            const result = await serializeSession(context.sessionID, async () =>
              (await toolBridge(context.sessionID)).reply(
                context.sessionID,
                eventID,
                text,
                context.signal,
                channel === undefined ? undefined : { channel, mode },
              ),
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
            const binding = await (await toolBridge(context.sessionID)).get(context.sessionID);
            if (!binding) throw new Error("Session is not connected.");
            const request = { mode: "history", ...(input as object) } as ReadRequest;
            if (!binding.community) throw new Error("No community selected. Use concord_join first.");
            const result = await readConcord(binding, request, context.signal);
            return { content: JSON.stringify(result) };
          },
        });
      });
      await manager.registerConfigured();
      await bridge.restore();
      deleted = (async () => {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted", "session.moved"],
          signal: events.signal,
        })) {
          if (event.type === "session.moved") {
            // Cancellation must not wait behind a long-running operator join.
            const session = await ctx.session.get({ sessionID: event.data.sessionID }, { signal: events.signal });
            if (session.location?.directory && session.location.directory !== ctx.location.directory) {
              bridge.errors.set(event.data.sessionID, "Session moved; explicit identity transfer required.");
              await bridge.stop(event.data.sessionID);
            }
            continue;
          }
          const task = commands.then(() =>
            serializeSession(event.data.sessionID, () => bridge.forgetDeleted(event.data.sessionID)),
          );
          commands = task.catch(() => {});
          await task;
        }
      })().catch((error) => {
        if (!events.signal.aborted) console.error("Concord session cleanup subscription failed", error);
      });
      return async () => {
        await unregister(ctx.location.directory, bridge);
      };
    } catch (error) {
      await unregister(ctx.location.directory, bridge);
      throw error;
    }
  },
});
