# Changelog

## Unreleased

- Add `incomingHeader` plugin configuration to customize the opening text of incoming messages.

- Replace JSON slash-command arguments with invite links, quoted names, and `--name`, `--identity`, and `--channel` flags.
- Add named identity configuration, connection defaults, help, and readable connection status.
- Add channel discovery and standalone posting tools for agent participation.
- Persist ignored-message cursors and catch-up gap warnings; route forum roots and remote control acknowledgements into their threads.
- Keep the catch-up watermark fixed until backlog admission completes; cancel pending connection commands on unload.

- Add an OpenCode V2 plugin for connecting sessions to Concord communities with persistent identities, addressed-message delivery, and routed replies.
