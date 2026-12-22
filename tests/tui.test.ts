import { expect, test } from "bun:test";
import "@opentui/solid/preload";
import type { Context } from "@opencode/plugin/tui/context";
import { words } from "../src/commands.ts";
import { ConcordManage, ConcordStatus, type StatusSnapshot } from "../src/status-rpc.ts";

const { picker, pollStatus, quoteArgument, Sidebar, message, default: plugin } = await import("../src/tui.tsx");
const identity = { id: "id-1", label: "Agent", state: "available" };

function fixture(states: StatusSnapshot[], choices: string[], prompts: string[] = []) {
  const commands: { sessionID?: string; text: string }[] = [];
  const menus: { title: string; value: unknown; disabled?: boolean }[][] = [];
  const confirmations: { message: string }[] = [];
  const requests: { input: unknown; options: { location: unknown; signal: AbortSignal } }[] = [];
  const titles: string[] = [];
  let sessionID = "ses_target";
  let confirmed = true;
  const ctx = {
    location: { directory: "/fallback" },
    data: {
      session: { get: () => ({ location: { directory: "/owner" } }) },
      location: { default: () => ({ directory: "/default" }) },
    },
    client: {
      rpc: (definition: unknown) => {
        if (definition === ConcordManage)
          return {
            command: async (input: (typeof commands)[number]) => {
              commands.push(input);
              return { text: "done" };
            },
          };
        expect(definition).toBe(ConcordStatus);
        return {
          snapshot: async (input: unknown, options: { location: unknown; signal: AbortSignal }) => {
            requests.push({ input, options });
            return states.length > 1 ? states.shift() : states[0];
          },
        };
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID }) },
      format: { path: (path: string) => path },
      toast: { show: () => {} },
      dialog: {
        select: async (options: { options: (typeof menus)[number] }) => {
          menus.push(options.options);
          return choices.shift();
        },
        prompt: async (options: { title: string }) => {
          titles.push(options.title);
          return prompts.shift();
        },
        confirm: async (options: { message: string }) => {
          confirmations.push(options);
          return confirmed;
        },
        alert: async () => {},
      },
    },
  } as unknown as Context;
  return {
    ctx,
    commands,
    menus,
    confirmations,
    requests,
    titles,
    switchSession: () => {
      sessionID = "ses_other";
    },
    cancelTransfer: () => {
      confirmed = false;
    },
  };
}

test("the home screen creates and deletes identities without opening a session", async () => {
  const attached = { ...identity, sessionID: "ses_owner", title: "Owner" };
  const f = fixture([{ identities: [attached] }], ["@create", identity.id, "delete"], ["Builder", "Agent"]);
  f.ctx.ui.router.current = () => ({ type: "home" });
  await picker(f.ctx);
  expect(f.commands).toEqual([
    { text: 'identity "create" "Builder"' },
    { text: 'identity "delete" "id-1" "--confirm" "Agent" "--from" "ses_owner"' },
  ]);
  expect(f.confirmations[0]!.message).toContain("Owner (ses_owner)");
  expect(f.confirmations[0]!.message).toContain("cannot be recovered");
});

test("delete sends nothing when declined, cancelled, or mistyped", async () => {
  const declined = fixture([{ identities: [identity] }], [identity.id, "delete"], ["Agent"]);
  declined.cancelTransfer();
  await picker(declined.ctx);
  const cancelled = fixture([{ identities: [identity] }], [identity.id, "delete"]);
  await picker(cancelled.ctx);
  const mistyped = fixture([{ identities: [identity] }], [identity.id, "delete"], ["agent"]);
  await expect(picker(mistyped.ctx)).rejects.toThrow("Nothing was deleted");
  for (const f of [declined, cancelled, mistyped]) expect(f.commands).toEqual([]);
});

test("menus offer only the releases that work for the identity's state", async () => {
  const actions = async (state: object) => {
    const f = fixture([{ identities: [{ ...identity, ...state }] }], [identity.id]);
    await picker(f.ctx);
    return f.menus[1]!.filter((option) => !option.disabled).map((option) => option.value);
  };
  expect(await actions({ sessionID: "ses_other" })).toEqual([
    "status",
    "rename",
    "transfer",
    "detach",
    "forget",
    "delete",
  ]);
  expect(await actions({ sessionID: "ses_other", keyMissing: true })).not.toContain("transfer");
  expect(await actions({ sessionID: "ses_target", state: "moved; transfer required" })).toEqual([
    "status",
    "rename",
    "transfer",
    "disconnect",
    "forget",
    "delete",
  ]);
});

test("a failed command surfaces its message", async () => {
  const f = fixture([{ identities: [identity] }], [identity.id, "forget"]);
  f.ctx.client.rpc = ((definition: unknown) =>
    definition === ConcordManage
      ? { command: async () => ({ error: "in use" }) }
      : { snapshot: async () => ({ identities: [identity] }) }) as unknown as typeof f.ctx.client.rpc;
  await expect(picker(f.ctx)).rejects.toThrow("in use");
});

test("RPC dotted ID accepted and command arguments round-trip without expansion", () => {
  expect(ConcordStatus.id).toBe("concord.status");
  for (const value of ['a "quoted" label', "back\\slash", "single'quote", "$(touch nope)", "", "line\nbreak"])
    expect(words(quoteArgument(value))).toEqual([value]);
});

test("create uses human command text and snapshot selects the session location", async () => {
  const f = fixture([{ identities: [] }], ["@create"], ['A "quoted" \\ label']);
  await picker(f.ctx);
  expect(f.requests[0]!.input).toEqual({ sessionID: "ses_target" });
  expect(f.requests[0]!.options.location).toEqual({ directory: "/owner" });
  expect(words(f.commands[0]!.text)).toEqual(["identity", "create", 'A "quoted" \\ label']);
  expect(f.commands[0]!.text.startsWith("identity ")).toBe(true);
});

test("session switching while dialog is open prevents mutation", async () => {
  const f = fixture([{ identities: [] }], ["@create"], ["Name"]);
  const prompt = f.ctx.ui.dialog.prompt;
  f.ctx.ui.dialog.prompt = async (options) => {
    f.switchSession();
    return prompt(options);
  };
  await expect(picker(f.ctx)).rejects.toThrow("Session changed");
  expect(f.commands).toHaveLength(0);
});

for (const action of ["use", "switch", "pause", "resume", "disconnect"]) {
  test(`${action} refuses a replaced current identity`, async () => {
    const here = ["pause", "resume", "disconnect"].includes(action);
    const target = { ...identity, ...(here ? { sessionID: "ses_target" } : {}) };
    const current = action === "use" ? undefined : here ? target : { ...identity, id: "old" };
    const f = fixture(
      [
        { identities: [target], current },
        { identities: [target], current: { ...identity, id: "replacement" } },
      ],
      [identity.id, action],
      [""],
    );
    await expect(picker(f.ctx)).rejects.toThrow(/identity|Identity/);
    expect(f.commands).toHaveLength(0);
  });
}

test("transfer explicitly names source session, quotes --from, and never prompts for invite", async () => {
  const source = { ...identity, sessionID: "ses_source", title: "Source session", directory: "/source" };
  const f = fixture([{ identities: [source] }], [identity.id, "transfer"], ["Team Space"]);
  await picker(f.ctx);
  expect(f.confirmations[0]!.message).toContain("Source session (ses_source)");
  expect(f.titles).toEqual([]);
  expect(words(f.commands[0]!.text)).toEqual(["transfer", identity.id, "--from", "ses_source"]);
});

test("SDK errors retain useful messages and safely serialize unfamiliar objects", () => {
  expect(message(new Error("native"))).toBe("native");
  expect(message({ message: "outer" })).toBe("outer");
  expect(message({ error: { message: "RPC missing" } })).toBe("RPC missing");
  expect(message({ data: { message: "Location unavailable" } })).toBe("Location unavailable");
  expect(message({ code: "rpc.not_found" })).toBe('{"code":"rpc.not_found"}');
  const circular: Record<string, unknown> = { count: 1n };
  circular.self = circular;
  expect(message(circular)).toBe('{"count":"1","self":"[Circular]"}');
});

test("use attaches without asking to join a community", async () => {
  const f = fixture([{ identities: [identity] }], [identity.id, "use"]);
  await picker(f.ctx);
  expect(f.titles).toEqual([]);
  expect(words(f.commands[0]!.text)).toEqual(["use", identity.id]);
});

test("join and direct invites operate on the selected current identity", async () => {
  const attached = { ...identity, sessionID: "ses_target" };
  for (const action of ["join", "invites"]) {
    const f = fixture([{ identities: [attached], current: attached }], [identity.id, action], ['Team "Space"']);
    await picker(f.ctx);
    expect(words(f.commands[0]!.text)).toEqual(action === "join" ? ["join", 'Team "Space"'] : ["invites"]);
  }
});

test("join rejects a replaced identity after community prompt", async () => {
  const attached = { ...identity, sessionID: "ses_target" };
  const f = fixture(
    [
      { identities: [attached], current: attached },
      { identities: [attached], current: { ...attached, id: "replacement" } },
    ],
    [identity.id, "join"],
    ["Team"],
  );
  await expect(picker(f.ctx)).rejects.toThrow("Current identity changed");
  expect(f.commands).toHaveLength(0);
});

test("/concord opens picker without arguments and forwards raw human arguments otherwise", async () => {
  const f = fixture([{ identities: [] }], []);
  let command!: import("@opencode/plugin/tui/context").KeymapCommand;
  Object.assign(f.ctx, {
    keymap: {
      layer: (factory: () => import("@opencode/plugin/tui/context").KeymapLayer) => {
        command = factory().commands![0]!;
      },
    },
  });
  Object.assign(f.ctx.ui, { slot: () => () => {} });
  await plugin.setup(f.ctx);
  expect(command.slash).toEqual({ name: "concord", aliases: ["concord-identities"], arguments: true });
  await command.run();
  expect(f.requests).toHaveLength(1);
  const text = 'join "Team Space"';
  await command.run(text);
  expect(f.commands).toEqual([{ sessionID: "ses_target", text }]);
  f.ctx.ui.router.current = () => ({ type: "home" });
  const alerts: string[] = [];
  f.ctx.ui.dialog.alert = async (options) => {
    alerts.push(options.message);
  };
  await command.run("help");
  expect(alerts[0]).toContain("Concord commands:");
  expect(f.commands).toHaveLength(1);
});

test("cancelled transfer and changed transfer owner never issue commands", async () => {
  const source = { ...identity, sessionID: "ses_source" };
  const f = fixture([{ identities: [source] }], [identity.id, "transfer"], [""]);
  f.cancelTransfer();
  await picker(f.ctx);
  expect(f.commands).toHaveLength(0);
  const changed = fixture(
    [{ identities: [source] }, { identities: [{ ...source, sessionID: "ses_changed" }] }],
    [identity.id, "transfer"],
    [""],
  );
  await expect(picker(changed.ctx)).rejects.toThrow("Identity attachment changed");
  expect(changed.commands).toHaveLength(0);
});

test("poll failure drops stale active status and teardown stops updates", async () => {
  const updates: (StatusSnapshot | undefined)[] = [];
  let calls = 0;
  let signal: AbortSignal | undefined;
  let failed!: () => void;
  const failure = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const stop = pollStatus(
    async (request) => {
      signal = request;
      if (++calls === 1) return { identities: [], current: { ...identity, state: "active" } };
      throw new Error("offline");
    },
    (value) => {
      updates.push(value);
      if (value?.error) failed();
    },
    { interval: 20, timeout: 100 },
  );
  try {
    await failure;
    expect(updates.some((value) => value?.current?.state === "active")).toBe(true);
    expect(updates.at(-1)).toEqual({ identities: [], error: "offline" });
  } finally {
    stop();
  }
  expect(signal?.aborted).toBe(true);
  const count = calls;
  await Bun.sleep(45);
  expect(calls).toBe(count);
});

test("timeout and teardown ignore late completion even when transport ignores cancellation", async () => {
  let complete!: (value: StatusSnapshot) => void;
  let timedOut!: () => void;
  const timeout = new Promise<void>((resolve) => {
    timedOut = resolve;
  });
  const updates: (StatusSnapshot | undefined)[] = [];
  const stop = pollStatus(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    (value) => {
      updates.push(value);
      if (value?.error) timedOut();
    },
    { interval: 100, timeout: 10 },
  );
  try {
    await timeout;
    expect(updates.at(-1)?.error).toContain("timed out");
    complete({ identities: [], current: { ...identity, state: "active" } });
    await Promise.resolve();
    expect(updates.at(-1)?.current).toBeUndefined();
  } finally {
    stop();
  }
});

test("headless sidebar renders status, clears it on session change, and aborts on disposal", async () => {
  const { testRender } = await import("@opentui/solid");
  const { createSignal, createComponent } = await import("solid-js");
  const [sessionID, setSessionID] = createSignal("ses_target");
  const f = fixture(
    [
      { identities: [identity], current: { ...identity, label: "Active Agent", state: "active" } },
      { identities: [], error: "controller unavailable" },
    ],
    [],
  );
  Object.assign(f.ctx, { theme: { text: { base: "#ffffff" } } });
  const view = await testRender(
    () =>
      createComponent(Sidebar, {
        ctx: f.ctx,
        get sessionID() {
          return sessionID();
        },
      }),
    { width: 48, height: 12 },
  );
  try {
    await view.waitForFrame((frame) => frame.includes("Active Agent"));
    expect(view.captureCharFrame()).toContain("Agent: Active Agent");
    expect(view.captureCharFrame()).toContain("Ready to join a community");
    expect(view.captureCharFrame()).not.toContain("Key:");
    setSessionID("ses_other");
    await view.waitForFrame((frame) => frame.includes("controller unavailable"));
    expect(view.captureCharFrame()).not.toContain("Active Agent");
    expect(f.requests[0]!.options.signal.aborted).toBe(true);
    expect(f.requests.at(-1)!.input).toEqual({ sessionID: "ses_other" });
  } finally {
    await view.dispose();
  }
  expect(f.requests.at(-1)!.options.signal.aborted).toBe(true);
});
