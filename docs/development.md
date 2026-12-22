# Development

This is a Bun-native OpenCode V2 plugin. The package exports TypeScript directly: server (`.`), terminal UI
(`./tui`), and shared status RPC (`./rpc`). There is no emitted build.

```sh
bun install
bun run check
bun test
bun run format:check
```

Tests use fake daemons and local Unix sockets; they do not need an identity or live relays.

## Local setup

When developing inside this repository, configure `"package": "./dev-loader"` instead of `"."`.
OpenCode watches the plugin directory even when files are Git-excluded; watching the repository root
while daemon data lives under it can trigger reload loops.

Set `binary` to an installed Concord executable or a local wrapper. A source-checkout wrapper may use:

```sh
#!/bin/sh
set -eu
exec deno run --config "$CONCORD_SOURCE/deno.json" \
  --allow-read --allow-write --allow-env --allow-net --allow-sys --allow-run \
  "$CONCORD_SOURCE/cli/main.ts" "$@"
```

Set `CONCORD_SOURCE` in the OpenCode service environment and make the wrapper executable.
Keep machine-specific configuration and identity data untracked. Run `/reload` after switching loaders.

## Layout

- `src/index.ts`: operator commands (over RPC) and agent tools.
- `src/tui.tsx`, `src/status-rpc.ts`: identity manager, sidebar, and RPC contracts.
- `src/identity-manager.ts`, `src/registry.ts`, `src/runtime.ts`: assignments and cross-location coordination.
- `src/identity-data.ts`: checked deletion of identity directories.
- `src/bridge.ts`, `src/community.ts`: watches, delivery, routing, and joining.
- `src/backend.ts`, `src/rpc.ts`: daemon bootstrap, leases, and socket RPC.
- `src/owners.ts`: owner public-key validation.

The daemon owns protocol state, keys, and relay I/O. Avoid importing its implementation into this package.

## Release preparation

The minimum supported Concord CLI is 0.4.0 (`MIN_CONCORD_VERSION` in `src/backend.ts`, pinned in the installation
guide). Validate against that released executable, not only a source checkout, and raise the pin together with
the test fakes when the plugin starts relying on newer daemon RPC.

The package is published to npm as `opencode-concord` under the MIT license, from source with no build step.

1. Move the `Unreleased` CHANGELOG entries under the new version and set `version` in `package.json` and the
   version in the installation guide's plugin example.
2. Run the checks above (`prepublishOnly` repeats them on `npm publish`) and inspect `npm pack --dry-run`.
3. Test the packed package in a clean OpenCode installation, including the terminal UI.
4. Publish with `npm publish` only after checking the artifact contains no local config, identity data, or secrets.

The package file allowlist includes source, documentation, and TypeScript configuration.
No live daemon restart, registry publication, or Git push is part of these checks.
