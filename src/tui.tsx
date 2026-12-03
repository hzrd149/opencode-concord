import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { ConcordStatus, type StatusIdentity, type StatusSnapshot } from "./status-rpc.ts";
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

async function snapshot(ctx: Context, sessionID: string | undefined, signal: AbortSignal): Promise<StatusSnapshot> {
  const location =
    (sessionID && ctx.data.session.get(sessionID)?.location) || ctx.location || ctx.data.location.default();
  // JSON Schema RPC results are unknown in the client; the server validates this contract.
  return (await ctx.client
    .rpc(ConcordStatus)
    .snapshot(sessionID ? { sessionID } : {}, { location, signal })) as StatusSnapshot;
}

function details(ctx: Context, identity: StatusIdentity): string {
  return [
    `${identity.label} [${identity.id}]`,
    `State: ${identity.state}`,
    ...(identity.error ? [`Controller error: ${identity.error}`] : []),
    `Public key: ${identity.pubkey ?? "unknown"}`,
    `Session: ${identity.sessionID ? `${identity.title ?? "(untitled)"} (${identity.sessionID})` : "unattached"}`,
    `Folder: ${identity.directory ? ctx.ui.format.path(identity.directory) : "—"}`,
    `Community: ${identity.community ?? "—"}`,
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

export async function picker(ctx: Context) {
  const route = ctx.ui.router.current();
  let sessionID = route.type === "session" ? route.sessionID : undefined;
  const state = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
  if (state.error) throw new Error(state.error);
  const selected = await ctx.ui.dialog.select({
    title: "Concord identities",
    options: [
      ...state.identities.map((identity) => ({
        title: `${identity.label} · ${identity.state}`,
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
  if (!selected) return;
  const run = async (...args: string[]) => {
    if (!sessionID) throw new Error("Open a session to manage Concord identities.");
    const current = ctx.ui.router.current();
    if (current.type !== "session" || current.sessionID !== sessionID)
      throw new Error("Session changed. Open Concord identities again.");
    const [action, ...arguments_] = args;
    await ctx.client.session.command({
      sessionID,
      name: "concord",
      text: [action, ...arguments_.map(quoteArgument)].join(" "),
    });
    ctx.ui.toast.show({
      title: "Concord",
      message: "Command completed; see the session for details.",
      variant: "info",
    });
  };
  if (selected === "@create") {
    const label = await ctx.ui.dialog.prompt({ title: "Create Concord identity", placeholder: "Identity label" });
    if (label?.trim()) {
      if (!sessionID) {
        if (ctx.ui.router.current().type !== route.type)
          throw new Error("Session changed. Open Concord identities again.");
        const session = await ctx.client.session.create({
          location: ctx.location || ctx.data.location.default(),
        });
        if (ctx.ui.router.current().type !== route.type)
          throw new Error("Session changed. Open Concord identities again.");
        sessionID = session.id;
        ctx.ui.router.navigate({ type: "session", sessionID });
      }
      await run("identity", "create", label);
    }
    return;
  }
  const identity = state.identities.find((item) => item.id === selected);
  if (!identity) return;
  const here = identity.sessionID === sessionID && !!sessionID;
  const elsewhere = !!identity.sessionID && !here;
  const action = await ctx.ui.dialog.select({
    title: identity.label,
    options: [
      { title: "Status", value: "status", description: "Public key, owner session, folder, and community" },
      { title: "Rename label…", value: "rename", disabled: !sessionID },
      ...(here
        ? [
            { title: "Join community…", value: "join" },
            { title: "Direct invites", value: "invites" },
            { title: "Pause", value: "pause", disabled: identity.state === "paused" },
            { title: "Resume", value: "resume" },
            { title: "Disconnect", value: "disconnect" },
          ]
        : elsewhere
          ? [{ title: "Transfer to this session…", value: "transfer", disabled: !sessionID }]
          : [
              {
                title: state.current ? "Switch to this identity…" : "Use this identity…",
                value: state.current ? "switch" : "use",
                disabled: !sessionID,
              },
            ]),
    ],
  });
  if (!action) return;
  if (action === "status") {
    const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
    if (latest.error) throw new Error(latest.error);
    const updated = latest.identities.find((item) => item.id === identity.id);
    await ctx.ui.dialog.alert({
      title: "Concord status",
      message: updated ? details(ctx, updated) : "Identity no longer registered.",
    });
    return;
  }
  if (action === "rename") {
    const label = await ctx.ui.dialog.prompt({ title: "Rename identity label", value: identity.label });
    if (label?.trim()) await run("identity", "rename", identity.id, label);
    return;
  }
  if (action === "use" || action === "switch" || action === "transfer") {
    const args = [action, identity.id];
    if (action === "transfer") {
      const confirmed = await ctx.ui.dialog.confirm({
        title: "Transfer Concord identity?",
        message: `Move ${identity.label} from ${identity.title ?? "(untitled)"} (${identity.sessionID}) in ${identity.directory ? ctx.ui.format.path(identity.directory) : "unknown folder"} to this session (${sessionID})? The source session loses control.`,
        label: { confirm: "Transfer", cancel: "Cancel" },
      });
      if (!confirmed) return;
      args.push("--from", identity.sessionID!);
    }
    const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
    if (latest.error) throw new Error(latest.error);
    const target = latest.identities.find((item) => item.id === identity.id);
    if (latest.current?.id !== state.current?.id || !target || target.sessionID !== identity.sessionID)
      throw new Error("Identity attachment changed. Open Concord identities again.");
    await run(...args);
    return;
  }
  const community =
    action === "join"
      ? await ctx.ui.dialog.prompt({ title: "Join community", placeholder: "Invite URL or community name" })
      : undefined;
  if (action === "join" && !community?.trim()) return;
  // Session-scoped controls must not act on a replacement identity after a dialog was opened.
  const latest = await snapshot(ctx, sessionID, AbortSignal.timeout(4_000));
  if (latest.error) throw new Error(latest.error);
  if (latest.current?.id !== identity.id) throw new Error("Current identity changed. Open Concord identities again.");
  await run(action, ...(community ? [community.trim()] : []));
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
                if (route.type !== "session") throw new Error("Open a session to manage Concord identities.");
                await ctx.client.session.command({ sessionID: route.sessionID, name: "concord", text: input });
              } else await picker(ctx);
            } catch (error) {
              ctx.ui.toast.show({ title: "Concord unavailable", message: message(error), variant: "error" });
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
