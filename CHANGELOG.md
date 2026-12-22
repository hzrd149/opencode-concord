# Changelog

## Unreleased

## 0.2.0 - 2026-12-22

- Detach, forget, or permanently delete identities from `/concord`, including from the home screen.
- Show a single `/concord` entry in the slash menu; the command is now available in the terminal UI only.
- Fix transfer failing when the identity's daemon is stopped.
- Fix disconnect reporting success without releasing an identity whose session moved, and offer to reattach it.
- Flag identities whose key is missing instead of showing them as active, and allow releasing them.
- Refuse duplicate identity labels, and leave nothing behind when creating an identity fails.

## 0.1.0 - 2026-12-11

Initial release.

- Require the Concord CLI 0.4.0 (`@applesauce/concord-cli`) and document installing it from JSR or the pinned
  GitHub release; `/concord status` shows the daemon version and warns about older daemons.
- Pass the identity's public key to `watch` so a daemon signing with another key never resumes its cursor, and
  reconnect when Concord 0.4.0 ends a watch after replacing its client or signer.
- Describe incoming message attachments (type, size, dimensions, alt text) in prompts without URLs or keys.
- Update `@opencode/plugin` and `@opencode/theme` to 2.5.1 and `@opentui/*` development pins to 0.9.17.

- Add a global identity registry, cross-folder ownership listing, and create/use/switch/rename/transfer controls.
- Preserve identity/community checkpoints across reattachment and migrate existing identity directories in place.
- Resolve current controllers for retained tool snapshots, isolate restoration by location, and fence assignments.
- Add a terminal sidebar and `/concord-identities` picker backed by a read-only status RPC.
- Make `/concord` the identity manager; key creation is explicit and attachment works without a community.
- Add separate join/direct-invite commands and `concord_join` / `concord_invites` tools using the attached identity.

- Automatically resolve reply channel/type through `message.reply` when no saved route or explicit channel is supplied.

- Show daemon-owned source state and stale-code warnings in `/concord status`, with an older-daemon fallback.

- Use `message.show` for exact full-ID local message reads and preserve daemon response warnings in read coverage.

- Forward explicit inline replies as `message.send { inline: true }` for the daemon's thread-target guard.

- Reply to existing conversations by full event ID and explicit channel, with thread or inline mode.
- Add `/concord nickname "Agent name"` and advertise community tools at connection time.
- Extend `concord_read` with bounded limits, thread listing/fetching, and recent-window ID matching; return explicit
  coverage metadata instead of a bare message array. Pagination and exact historical reads still require daemon support.

- Add `incomingHeader` plugin configuration to customize the opening text of incoming messages.

- Replace JSON slash-command arguments with invite links, quoted names, and `--name`, `--identity`, and `--channel` flags.
- Add named identity configuration, connection defaults, help, and readable connection status.
- Add channel discovery and standalone posting tools for agent participation.
- Persist ignored-message cursors and catch-up gap warnings; route forum roots and remote control acknowledgements into their threads.
- Keep the catch-up watermark fixed until backlog admission completes; cancel pending connection commands on unload.

- Add an OpenCode V2 plugin for connecting sessions to Concord communities with persistent identities, addressed-message delivery, and routed replies.
