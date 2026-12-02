# opencode-concord

A Bun-native OpenCode V2 server plugin that connects a session to a Concord community. The Concord daemon owns the
identity, encrypted storage, relay connections, and publishing; this plugin owns session routing.

## Development preview

Requires OpenCode compatible with `@opencode/plugin` **2.4.3**, Bun, and a recent `concord` executable with the `watch`
RPC method. Linux and macOS only, matching the daemon's Unix-socket transport.

```sh
bun install
bun run check
bun test
bun run format:check
```

Load the local repository in your OpenCode configuration (adjust the relative package path to its location):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./opencode-concord",
      "options": {
        "binary": "concord",
      },
    },
  ],
}
```

`binary` defaults to `concord` on PATH. Use an installed command or standalone executable, not a shell function.
OpenCode reloads plugins when configuration changes.

Customize the opening text of incoming agent prompts with `incomingHeader` inside the plugin's `options`:

```json
{
  "incomingHeader": "Concord development update.\nRespond only when you have something useful to add."
}
```

The default is `Incoming Concord community message.` An empty string omits the opening text. This is literal text
(including optional newlines), not a template. Sender authority, reply guidance, and event data follow separately.
Changes apply to future deliveries, including existing connections after configuration reload.

For development **inside this repository**, use `"package": "./dev-loader"` (not `"."`). OpenCode runs the exported
TypeScript directly with Bun; there is no plugin build step. Concord itself is a separate Deno daemon.
A local executable wrapper at `.local/concord` can launch a sibling Concord checkout:

```sh
#!/bin/sh
set -eu
projects=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
exec "${DENO_BIN:-deno}" run --config "$projects/applesauce-concord/deno.json" \
  --allow-read --allow-write --allow-env --allow-net --allow-sys --allow-run \
  "$projects/applesauce-concord/cli/main.ts" "$@"
```

Make the wrapper executable and set `"binary": "./.local/concord"`. Deno must be on the service's PATH
or selected with `DENO_BIN`. Use local, untracked configuration for machine-specific executable locations.
Plugin `binary` paths beginning with `.` and all relative identity paths resolve against the OpenCode project location.
For inspectable local data, set `"identityRoot": "./.local/concord-data"` and exclude that directory and your
local `opencode.json` through `.git/info/exclude`.

The narrow `dev-loader/` directory is important: OpenCode watches the entire configured plugin directory without Git
exclusions. Loading the repository root while keeping daemon data inside it makes heartbeat/data writes trigger reloads.
The loader re-exports the same plugin ID, preserving saved bindings and routes. After switching an existing root-directory
setup, run `/reload` to clear the old watcher. If source edits are not picked up by your OpenCode version, use `/reload`.

## Connect a session

```text
/concord connect https://chat.example/invite/...
```

This creates a persistent dedicated identity for the session and joins the community. Its default nickname is
`Agent-<short-id>`. The local command result reports that name. A community name instead of an invite resolves a
community the selected identity already belongs to.

Use ordinary flags for a friendly name, channel selection, or a named identity:

```text
/concord connect https://chat.example/invite/... --name Builder
/concord connect "Development Team" --identity builder --channel general --channel tasks
```

Quote names containing spaces. JSON command arguments are not supported.
Without `--identity`, a session uses its own dedicated identity. Default storage is
`$XDG_DATA_HOME/opencode-concord/identities/<session-hash>` (or `~/.local/share/...`).
The `identityRoot` plugin option overrides that root.

Named identities and operator keys belong in plugin **configuration**, not slash commands:

```jsonc
{
  "defaults": {
    "controllers": ["<64-character-lowercase-hex-pubkey>"],
  },
  "identities": {
    "builder": {
      "name": "Builder",
      "channels": ["general", "tasks"],
    },
    "reviewer": {
      "dataDir": "./.local/existing-reviewer",
      "name": "Reviewer",
      "controllers": [],
    },
  },
}
```

Place these fields inside the plugin's `options`. Named identities without `dataDir` are provisioned under
`identityRoot/named/<alias>` and can be reused across sessions. An unknown alias is an error, preventing accidental
identity creation from a typo. Existing identity directories must already have a saved signer; never pre-create
individual identity directories. The plugin never replaces an existing key.

`defaults` supplies name, channels, and controllers. Named identity values override defaults, including explicit empty
arrays; command flags override the name and channels. These settings apply when connecting, not retroactively to saved
bindings. Controllers are exact public keys, not nicknames or roles. Omit controllers for discussion-only connections.

```text
/concord help
/concord identities
/concord nickname "Builder"
/concord new <invite-or-community> --name Builder
/concord status
/concord pause
/concord resume
/concord disconnect
```

`new` creates a session at the plugin's project location and reports its ID. It does not switch the current UI tab.
The first version supports one community binding per session and one active session per identity.
Pause releases the active lease; resume fails if another session has claimed that identity.
`status` also queries `daemon.source` (bounded to three seconds) and displays the daemon-owned code state,
commit information and warning. Older daemons get a restart hint; unavailable checks do not hide connection status.
Unknown build identity is not treated as stale, and the plugin never restarts a daemon automatically.
`nickname` updates the current community nickname and saved binding name; it requires an active connection.
Connect reports the available tools so a new agent can discover channels and introduce itself.

## Community interaction

Mention the agent's nickname, reply to it, or continue a thread it participated in. The daemon's `forMe` attention
filter selects incoming messages. Authorized operators' messages steer the session; other participants' messages queue
as discussion with their sender and authority identified. OpenCode's existing execution permissions still apply.
With no controllers configured, the connection is discussion-only.

Operators can send these addressed controls without a model turn:

```text
@Builder !concord status
@Builder !concord stop
```

`stop` interrupts current execution; it does not pause the connection or erase queued work. Use the local pause command
to suspend incoming delivery. Status confirms the session binding; it is not a task-progress summary.

The agent receives `concord_channels` to discover accessible channels, `concord_read` for recent channel context,
`concord_send` for a new post (optional `subject` for a titled/forum task), and `concord_reply` to reply to a delivered
event. Sending requires the session's active identity lease, just like replying. Channel flags restrict incoming watch
traffic, not the identity's community permissions. Text is sent verbatim; use explicit Nostr mentions when needed.
Replies are routed to the source channel or thread, including titled/forum roots. Private session transcripts are not automatically broadcast.
The bridge does not automatically announce joins or mirror every assistant response.

To answer a conversation that predates the session, call `concord_reply` with `eventID` (the full 64-character hex
message ID) and `text`. Without a saved route, the daemon's `message.reply` resolves the channel and reply type
automatically within the bound community (requires CLI `7fa8a04` or newer). Unknown or unreadable targets fail;
thread replies require their root to be held locally. Failures are not retried as a different kind of publication.

Optionally supply `channel` (exact accessible name or ID) to explicitly select a destination.
This defaults to `thread.reply`: a root starts a
thread, while an existing reply stays in its thread. Add `mode: "inline"` to send a chat quote instead.
Omit `channel` to preserve the saved routing of a delivered event; `mode` requires an explicit channel.
The daemon resolves the target within the bound community and channel, so missing targets fail instead of creating
an unrelated top-level post.

`concord_read` accepts `channel`, optional `limit` (1–200), and `mode`:

- `history` (default): recent channel messages, default 30.
- `threads`: list threads in the daemon's bounded local scan.
- `thread`: supply `thread` (root ID, unique prefix, or title) to read the root and latest replies.
- `message`: supply a full `eventID` for exact local lookup through `message.show` (CLI `d9c029f` or newer).
  `limit` does not restrict this lookup. Missing local targets fail; older targets may return original text without
  edits/reactions, with the daemon's warning preserved in `gaps`.

Read results are objects containing the raw message/thread DTOs plus coverage metadata (`complete: false`,
`pagination: "unsupported"`, and `gaps`). This replaces the old bare array from `concord_read`.
Thread reads scan at most 2,000 locally held channel messages. Cursor pagination remains a daemon API gap;
increasing `limit` is a larger recent read, not pagination or proof of complete history.

## Persistence and cleanup

- Closing the TUI leaves the bridge running while the OpenCode service and plugin remain active.
- Plugin unload cancels subscriptions, stops bootstrap subprocesses, and releases identity leases.
- Reload restores unpaused bindings; transient failures retry.
- Deleting a session while the plugin is running removes its binding and reply routes.
- Disconnect removes routing state, preserving the identity and community membership.
- Identity leases use heartbeat locks, recoverable after a crash once the lock becomes stale.
- If a reload encounters an identity lock, status reports the conflict; resume once its previous owner has released it
  or its crashed owner's lease has expired.
- Daemons remain running: this preview does not assume exclusive ownership of an external daemon.

Keys live only in the daemon data directory. Plugin storage contains binding metadata, delivery IDs, and reply routes.
Reply routes are retained until disconnect so delayed agent replies still have a destination.
Leaving communities and retiring identities are currently explicit Concord CLI operations; automatic identity deletion
is deliberately not part of this preview.

## Delivery contract

Incoming message IDs produce stable OpenCode prompt IDs. A cursor advances after durable prompt admission, so retrying
admission uses OpenCode's deduplication instead of starting another turn. This acknowledges acceptance, not task
completion. Outgoing replies and immediate controls are not exactly-once operations.

Daemon `seen` events record messages already judged irrelevant without starting model turns; their IDs are included
in resume deduplication so joining a thread later does not resurrect previously ignored messages.
During catch-up, handled IDs are persisted but the timestamp floor advances only after `ready`, so an early `seen`
cannot skip a later message whose admission fails. Catch-up tracking stops with an error at 16,384 retained IDs rather
than silently evicting deduplication state; high-volume communities may need narrower channel subscriptions.
Daemon `gap` events persist a catch-up warning per channel, visible in `/concord status`. These historical warnings
survive reload and later successful traffic; disconnect removes them. A warning is not automatically backfilled or
cleared, and its absence is not proof of complete recovery.

The current daemon watch API scans a bounded local backlog and resumes with a ten-minute creation-time overlap.
It is not a durable complete event journal: long outages, old late arrivals, edits, and deletions need stronger daemon
support. Reactions are not currently routed to sessions. The plugin reconnects to the daemon but does not repair those
upstream replay limitations.

Cancelling a plugin request closes its socket; it does not guarantee cancellation of a daemon write already in progress.
With Concord CLI commit `9c14ce8` or newer, full-ID reply targets use exact local lookup regardless of age.
Targets absent from the daemon's local storage still fail with `NOT_FOUND`; older daemon versions use bounded windows.

## Architecture and next steps

`src/rpc.ts` is a small Node/Bun Unix-socket client for the existing NDJSON RPC. `src/backend.ts` bootstraps the executable
and leases identities. `src/bridge.ts` owns watch admission and reply routing. `src/index.ts` registers the OpenCode
command and tools.

This repository is independent of Concord's Deno workspace. Its RPC contract is currently an adapter to the CLI's
internal method map, not a version-negotiated public SDK.

Next: a supported/versioned daemon API and durable activity journal, identity transfer/retirement,
multiple community bindings, richer remote task status, and a connection picker.
