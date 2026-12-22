# opencode-concord

## Development

- Bun-native OpenCode V2 server plugin; `src/index.ts` is exported directly, with no emitted build. Check API shapes
  against the installed `@opencode/plugin` types rather than V1 examples.
- Install with `bun install`; verify with `bun run check`, `bun test`, and `bun run format:check`.
  Focus integration testing with `bun test tests/plugin.test.ts`; no real daemon executable, identity, or relay is needed.
- Tests use local Unix sockets and fake daemon responses. Preserve cancellation and teardown checks; supported platforms
  are Linux and macOS.
- Use `"package": "./dev-loader"` for local development with repo-local daemon data. OpenCode watches the entire
  configured plugin directory despite Git exclusions; loading the root causes heartbeat-triggered reloads. Keep the
  declared plugin ID stable to preserve storage. Local `opencode.json` and identity directories stay Git-excluded.
- Check sibling consumers too when diagnosing reload loops: a loaded location referencing this repository root
  can keep heartbeat-triggered reloads active even after this project's config uses `dev-loader`.

## Boundaries and invariants

- The external Concord daemon owns keys, protocol, storage, and relay I/O. `src/backend.ts` invokes its executable only
  to bootstrap; normal operations use `src/rpc.ts`. Do not import Deno CLI internals or assume its RPC is a stable SDK.
- Provision keys only in an exclusively created, previously absent identity directory. Never regenerate a key to repair
  an existing directory. Keep signer secrets out of plugin storage and logs.
- `proper-lockfile` leases elect one active plugin controller per identity, not one daemon. Pause/unload releases the
  lease; disconnect preserves membership and keys. Do not stop externally shared daemons during plugin cleanup.
  Only an operator's confirmed identity deletion stops a daemon and destroys keys (`src/identity-data.ts`); keep its
  directory checks strict, remove the registry entry last, and never expose it as an agent tool.
- In `src/bridge.ts`, persist reply routing before prompt admission and advance cursors afterward; retain deterministic
  prompt IDs for retry deduplication. After stopping a watcher, reload its binding before saving pause/resume changes.
- Preserve the distinction between operator steering and queued discussion. Current controllers are exact hex pubkeys;
  nicknames and community membership do not grant control.
- The TUI alone registers `/concord` and sends it over the `concord.manage` RPC. OpenCode lists same-named TUI and server
  commands separately, so do not also add a server command.
- Slash commands use human-readable flags, never JSON. Operator keys and identity paths belong in plugin options;
  relative paths resolve against the OpenCode location, not the background service's working directory.

## Publication hygiene

- This repository is intended for publication: never commit machine-specific absolute paths in code, docs, configs, or
  commit messages. Use relative examples, environment-derived locations, and `node:os` `tmpdir()` for test fixtures.
- Keep local OpenCode configuration and identity data outside tracked files. Commit task-owned changes only, and inspect
  the staged diff for local paths before committing. Rewriting existing history requires explicit approval.
