# Changelog

## Unreleased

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
