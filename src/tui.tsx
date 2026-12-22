import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  ConcordManage,
  ConcordStatus,
  type CommandResult,
  type StatusIdentity,
  type StatusSnapshot,
} from "./status-rpc.ts";
import { help } from "./commands.ts";

/** Matches commands.words: double quotes and backslashes are escaped, never shell-expanded. */
export function quoteArgument(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function message(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const value = error as Record<string, unknown>;
    for (const candidate of [value, value.error, value.data]) {
      if (
        candidate &&
        typeof candidate === "object" &&
        "message" in candidate &&
        typeof candidate.message === "string" &&
        candidate.message
      )
        return candidate.message;
    }
    try {
      const seen = new WeakSet<object>();
      return (
        JSON.stringify(error, (_key, item) => {
          if (typeof item === "bigint") return String(item);
          if (item && typeof item === "object") {
            if (seen.has(item)) return "[Circular]";
            seen.add(item);
          }
          return item;
        }) ?? "Unknown Concord error"
      );
    } catch {
      return "Unknown Concord error (unserializable response)";
    }
  }
  return String(error);
}

function locate(ctx: Context, sessionID: string | undefined) {
  return (sessionID && ctx.data.session.get(sessionID)?.location) || ctx.location || ctx.data.location.default();
}

/** Run an operator command in the plugin and show its result. */
async function command(ctx: Context, sessionID: string | undefined, text: string): Promise<void> {
  const result = (await ctx.client
    .rpc(ConcordManage)
    .command({ text, ...(sessionID ? { sessionID } : {}) }, { location: locate(ctx, sessionID) })) as CommandResult;
  if (result.error) throw new Error(result.error);
  if (result.posted)
    ctx.ui.toast.show({
      title: "Concord",
      message: "Command completed; see the session for details.",
      variant: "info",
    });
  else await ctx.ui.dialog.alert({ title: "Concord", message: result.text ?? "Command completed." });
}

async function snapshot(ctx: Context, sessionID: string | undefined, signal: AbortSignal): Promise<StatusSnapshot> {
  const location = locate(ctx, sessionID);
  // JSON Schema RPC results are unknown in the client; the server validates this contract.
  return (await ctx.client
    .rpc(ConcordStatus)
    .snapshot(sessionID ? { sessionID } : {}, { location, signal })) as StatusSnapshot;
}

function details(ctx: Context, identity: StatusIdentity): string {
  return [
    `${identity.label} [${identity.id}]`,
    `State: ${identity.state}`,
    ...(identity.keyMissing ? ["Key: missing from its data directory; this identity cannot sign"] : []),
    ...(identity.error ? [`Controller error: ${identity.error}`] : []),
    `Public key: ${identity.pubkey ?? "unknown"}`,
    `Session: ${identity.sessionID ? `${identity.title ?? "(untitled)"} (${identity.sessionID})${identity.sessionMissing ? " — deleted" : ""}` : "unattached"}`,
    `Folder: ${identity.directory ? ctx.ui.format.path(identity.directory) : "—"}`,
    `Community: ${identity.community ?? "—"}`,
    `Saved communities: ${identity.savedCommunities ?? 0}`,
  ].join("\n");
}

export function pollStatus(
  load: (signal: AbortSignal) => Promise<StatusSnapshot>,
  update: (status: StatusSnapshot | undefined) => void,
  timing = { interval: 5_000, timeout: 4_000 },
) {
  let disposed = false;
  let request: AbortController | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const refresh = async () => {
    request?.abort();
    clearTimeout(timeout);
    const controller = new AbortController();
    request = controller;
    timeout = setTimeout(() => {
      controller.abort();
      if (!disposed && request === controller) update({ identities: [], error: "Status request timed out" });
    }, timing.timeout);
    try {
      const value = await load(controller.signal);
      if (!disposed && !controller.signal.aborted) update(value);
    } catch (error) {
      if (!disposed && !controller.signal.aborted) update({ identities: [], error: message(error) });
    } finally {
      if (request === controller) clearTimeout(timeout);
    }
  };
  void refresh();
  const interval = setInterval(() => void refresh(), timing.interval);
  return () => {
    disposed = true;
    clearInterval(interval);
    clearTimeout(timeout);
    request?.abort();
  };
}

export function Sidebar(props: { ctx: Context; sessionID: string }) {
  const [status, setStatus] = createSignal<StatusSnapshot>();
  createEffect(() => {
    const sessionID = props.sessionID;
    setStatus(undefined);
    onCleanup(pollStatus((signal) => snapshot(props.ctx, sessionID, signal), setStatus));
  });
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={props.ctx.theme.text.base}>Concord</text>
      <Show when={status()} fallback={<text>Checking status…</text>}>
        {(value) => (
          <Show when={!value().error} fallback={<text>Status unavailable: {value().error}</text>}>
            <Show when={value().current} fallback={<text>No agent attached</text>}>
              {(identity) => (
                <box flexDirection="column">
                  <text>Agent: {identity().label}</text>
                  <text>
                    {identity().error
                      ? "Needs attention"
                      : ({
                          active: identity().community ? "Connected" : "Ready to join a community",
                          paused: "Paused",
                          "inactive; resumable": "Disconnected · resume to reconnect",
                          "moved; transfer required": "Session moved · transfer required",
                          "controller leased": "In use by another controller",
                          available: "Ready",
                        }[identity().state] ?? identity().state)}
                  </text>
                  <Show when={identity().error}>
                    <text>{identity().error}</text>
                  </Show>
                  <For each={identity().communities}>
                    {(community) => (
                      <text>
                        {community.status === "Watching" ? "[*]" : community.status === "Joined" ? "[-]" : "[!]"}{" "}
                        {community.name} · {community.status}
                      </text>
                    )}
                  </For>
                  <Show when={identity().communitiesError}>
                    <text>{identity().communitiesError}</text>
                  </Show>
                </box>
              )}
            </Show>
          </Show>
        )}
      </Show>
    </box>
  );
}

/** Return to the refreshed list after each management action, so several identities can be handled in a row. */
export async function picker(ctx: Context) {
  while (await manage(ctx));
}

async function manage(ctx: Context): Promise<boolean> {
  const route = ctx.ui.router.current();
  const sessionID = route.type === "session" ? route.sessionID : undefined;
  const state = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
  if (state.error) throw new Error(state.error);
  const selected = await ctx.ui.dialog.select({
    title: "Concord identities",
    options: [
      ...state.identities.map((identity) => ({
        title: [
          identity.label,
          identity.state,
          identity.keyMissing ? "key missing" : undefined,
          identity.sessionMissing ? "session deleted" : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        value: identity.id,
        description: [
          identity.id,
          identity.sessionID ? `${identity.title ?? "(untitled)"} (${identity.sessionID})` : "unattached",
          identity.directory ? ctx.ui.format.path(identity.directory) : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
      { title: "Create identity…", value: "@create", description: "Provision a new identity with a label" },
    ],
  });
  if (!selected) return false;
  const run = async (...args: string[]) => {
    const current = ctx.ui.router.current();
    if ((current.type === "session" ? current.sessionID : undefined) !== sessionID)
      throw new Error("Session changed. Open Concord identities again.");
    const [action, ...arguments_] = args;
    await command(ctx, sessionID, [action, ...arguments_.map(quoteArgument)].join(" "));
  };
  if (selected === "@create") {
    const label = await ctx.ui.dialog.prompt({ title: "Create Concord identity", placeholder: "Identity label" });
    if (!label?.trim()) return false;
    await run("identity", "create", label);
    return true;
  }
  const identity = state.identities.find((item) => item.id === selected);
  if (!identity) return false;
  const here = identity.sessionID === sessionID && !!sessionID;
  const elsewhere = !!identity.sessionID && !here;
  const moved = here && identity.state.startsWith("moved");
  const from = identity.sessionID ? ["--from", identity.sessionID] : [];
  const owner = `${identity.title ?? "(untitled)"} (${identity.sessionID})`;
  const action = await ctx.ui.dialog.select({
    title: identity.label,
    options: [
      { title: "Status", value: "status", description: "Public key, owner session, folder, and community" },
      { title: "Rename label…", value: "rename" },
      ...(moved
        ? [
            { title: "Reattach in this folder…", value: "transfer", disabled: identity.keyMissing },
            { title: "Disconnect", value: "disconnect" },
          ]
        : here
          ? [
              { title: "Join community…", value: "join" },
              { title: "Direct invites", value: "invites" },
              { title: "Pause", value: "pause", disabled: identity.state === "paused" },
              { title: "Resume", value: "resume" },
              { title: "Disconnect", value: "disconnect" },
            ]
          : elsewhere
            ? [
                {
                  title: "Transfer to this session…",
                  value: "transfer",
                  disabled: !sessionID || identity.keyMissing,
                },
                { title: "Detach from its session…", value: "detach", description: owner },
              ]
            : [
                {
                  title: state.current ? "Switch to this identity…" : "Use this identity…",
                  value: state.current ? "switch" : "use",
                  disabled: !sessionID || identity.keyMissing,
                },
              ]),
      { title: "Forget…", value: "forget", description: "Remove from this list; keep its keys on disk" },
      { title: "Delete permanently…", value: "delete", description: "Destroy its keys and local data" },
    ],
  });
  if (!action) return false;
  if (action === "status") {
    const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
    if (latest.error) throw new Error(latest.error);
    const updated = latest.identities.find((item) => item.id === identity.id);
    await ctx.ui.dialog.alert({
      title: "Concord status",
      message: updated ? details(ctx, updated) : "Identity no longer registered.",
    });
    return true;
  }
  if (action === "rename") {
    const label = await ctx.ui.dialog.prompt({ title: "Rename identity label", value: identity.label });
    if (!label?.trim()) return false;
    await run("identity", "rename", identity.id, label);
    return true;
  }
  if (action === "detach" || action === "forget") {
    const confirmed = await ctx.ui.dialog.confirm({
      title: action === "detach" ? "Detach Concord identity?" : "Forget Concord identity?",
      message: [
        ...(identity.sessionID ? [`${owner} loses control of ${identity.label}.`] : []),
        action === "detach"
          ? "Its keys, memberships, and saved position are kept."
          : `${identity.label} leaves this list, along with its saved position. Its keys and data stay on disk.`,
      ].join(" "),
      label: { confirm: action === "detach" ? "Detach" : "Forget", cancel: "Cancel" },
    });
    if (!confirmed) return false;
    await run("identity", action, identity.id, ...from);
    return true;
  }
  if (action === "delete") {
    const confirmed = await ctx.ui.dialog.confirm({
      title: `Permanently delete ${identity.label}?`,
      message: [
        `Public key: ${identity.pubkey ?? "unknown"}`,
        ...(identity.sessionID ? [`Attached to ${owner}, which loses it.`] : []),
        "Its key and local data are destroyed and cannot be recovered. Its daemon stops, cutting off any other program using it.",
        `It does not leave its communities (${identity.savedCommunities ?? 0} saved) and cannot leave them afterwards. A community it owns can never be administered by its owner again.`,
      ].join("\n\n"),
      label: { confirm: "Continue", cancel: "Cancel" },
    });
    if (!confirmed) return false;
    const typed = await ctx.ui.dialog.prompt({
      title: `Type "${identity.label}" to delete it permanently`,
      placeholder: identity.label,
    });
    if (typed === undefined) return false;
    if (typed !== identity.label) throw new Error("The label did not match. Nothing was deleted.");
    await run("identity", "delete", identity.id, "--confirm", typed, ...from);
    return true;
  }
  if (action === "use" || action === "switch" || action === "transfer") {
    const args = [action, identity.id];
    if (action === "transfer") {
      const confirmed = await ctx.ui.dialog.confirm({
        title: "Transfer Concord identity?",
        message: moved
          ? `This session moved. Reattach ${identity.label} here and release it from ${identity.directory ? ctx.ui.format.path(identity.directory) : "the old folder"}?`
          : `Move ${identity.label} from ${owner} in ${identity.directory ? ctx.ui.format.path(identity.directory) : "unknown folder"} to this session (${sessionID})? The source session loses control.`,
        label: { confirm: moved ? "Reattach" : "Transfer", cancel: "Cancel" },
      });
      if (!confirmed) return false;
      args.push(...from);
    }
    const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
    if (latest.error) throw new Error(latest.error);
    const target = latest.identities.find((item) => item.id === identity.id);
    if (latest.current?.id !== state.current?.id || !target || target.sessionID !== identity.sessionID)
      throw new Error("Identity attachment changed. Open Concord identities again.");
    await run(...args);
    return false;
  }
  const community =
    action === "join"
      ? await ctx.ui.dialog.prompt({ title: "Join community", placeholder: "Invite URL or community name" })
      : undefined;
  if (action === "join" && !community?.trim()) return false;
  // Session-scoped controls must not act on a replacement identity after a dialog was opened.
  const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
  if (latest.error) throw new Error(latest.error);
  if (latest.current?.id !== identity.id) throw new Error("Current identity changed. Open Concord identities again.");
  await run(action, ...(community ? [community.trim()] : []));
  return false;
}

export default Plugin.define({
  id: "concord",
  setup(ctx) {
    let picking = false;
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "concord.identities",
          title: "Concord identities",
          group: "Concord",
          palette: true,
          slash: { name: "concord", aliases: ["concord-identities"], arguments: true },
          run: async (input) => {
            if (picking) return;
            picking = true;
            try {
              if (input?.trim() === "help") {
                await ctx.ui.dialog.alert({ title: "Concord help", message: help });
              } else if (input?.trim()) {
                const route = ctx.ui.router.current();
                await command(ctx, route.type === "session" ? route.sessionID : undefined, input.trim());
              } else await picker(ctx);
            } catch (error) {
              ctx.ui.toast.show({ title: "Concord", message: message(error), variant: "error" });
            } finally {
              picking = false;
            }
          },
        },
      ],
    }));
    return ctx.ui.slot({
      append: "sidebar.content",
      render: (props) => <Sidebar ctx={ctx} sessionID={props.sessionID} />,
    });
  },
});
