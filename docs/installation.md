# Installation

## Requirements

- OpenCode V2 compatible with `@opencode/plugin` 2.5.1.
- Bun, and Linux or macOS.
- The Concord CLI `@applesauce/concord-cli` **0.4.0 or newer**. The plugin does not install Concord.

## Install Concord

Install one release of the `concord` command. From JSR (requires Deno):

```sh
deno install -g -A --no-config --no-lock -n concord jsr:@applesauce/concord-cli@0.4.0
```

Or install the native binary from the GitHub release, pinning both the installer and the binary:

```sh
tag=v0.4.0
curl -fsSL "https://github.com/hzrd149/applesauce-concord/releases/download/$tag/install.sh" | CONCORD_VERSION="$tag" sh
```

Run `concord --version` to check it. See the
[Concord command line guide](https://github.com/hzrd149/applesauce-concord/blob/v0.4.0/docs/guide/cli.md) for other
install methods and `concord update`. `/concord status` shows the daemon's version and warns when it is older than
0.4.0. The daemon RPC is an adapter contract tested against the pinned release, not a version-negotiated SDK.

Concord 0.4.0 refuses relays and media servers on `localhost` or private networks by default. To join a
community hosted on such a relay, allow the host first with Concord's own configuration, for example
`concord --data-dir <identity directory> config set allow-hosts localhost`.

## Load the plugin

Before the first registry release, use a local checkout. Add this to `opencode.json` or `opencode.jsonc`,
adjusting the relative path:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./opencode-concord",
      "options": {
        "binary": "concord"
      }
    }
  ]
}
```

Run `bun install` in the checkout first. After a registry release, replace the package path with
`opencode-concord@<version>`. One plugin entry loads both the server integration and terminal UI.

For use across projects, configure it in `~/.config/opencode/opencode.json`
(or `$XDG_CONFIG_HOME/opencode/opencode.json`) using a package name or a path that resolves from that location.
Run `/reload` if an existing terminal has not picked up the change.

## Options

Put these inside the plugin entry's `options`:

| Option           | Purpose                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `binary`         | Concord executable; defaults to `concord` on PATH. Relative paths beginning with `.` resolve against the OpenCode location. |
| `owners`         | Owning users' `npub` or 64-character hex public keys. Applies to existing attachments after reload.                         |
| `identityRoot`   | New identity directories; defaults to `$XDG_DATA_HOME/opencode-concord/identities`.                                         |
| `registryRoot`   | Shared identity/assignment registry; defaults to `$XDG_DATA_HOME/opencode-concord/registry`.                                |
| `incomingHeader` | Literal opening text for incoming prompts; empty string omits it.                                                           |
| `defaults`       | Attachment defaults: `name`, `channels`, and delegated `controllers`.                                                       |
| `identities`     | Named aliases for existing identity directories and attachment settings.                                                    |

Without `XDG_DATA_HOME`, data defaults to `~/.local/share`. Relative data paths resolve against the
OpenCode location. Locations sharing identities must share the same registry.
Use an executable or wrapper for `binary`, not a shell function.

### Owners

```json
{
  "owners": ["<your-npub-or-64-character-hex-public-key>"]
}
```

Replace the placeholder with your public key. Owner-authored messages are marked as coming from the session
and agent's owning user and can steer work. Nicknames, mentions, and relayed claims of approval do not grant
authority. OpenCode's execution permissions still apply. Owners do not bypass the daemon's attention filter.

### Existing identities and delegated operators

```json
{
  "defaults": {
    "channels": ["general"]
  },
  "identities": {
    "reviewer": {
      "dataDir": "./.local/existing-reviewer",
      "name": "Reviewer",
      "controllers": ["<operator-lowercase-hex-public-key>"]
    }
  }
}
```

An alias must refer to an existing signer; without `dataDir`, it resolves to `identityRoot/named/<alias>`.
Create new identities through `/concord`, not by pre-creating directories. The plugin never replaces existing keys.
Alias settings override defaults, including empty arrays; command flags override name and channels.
These attachment settings take effect when connecting, not retroactively.

`controllers` are delegated operators using full lowercase hex public keys. They retain the existing
operator controls but are not labeled as owning users. With neither owners nor controllers, incoming messages
are discussion-only.

## Data and upgrades

Back up identity directories and the registry. The daemon stores signer secrets; plugin state contains
assignments, delivery checkpoints, and reply routes. Disconnecting does not delete keys or community memberships.

`/concord status` reports the daemon version and code information. Updating the plugin or Concord does not restart
daemons. After `concord update`, or if Concord reports stale code, restart each identity's daemon with Concord's own
tooling, for example `concord --data-dir <identity directory> daemon restart`. A watch the daemon ends after replacing
its signer or client reconnects automatically; if the daemon now signs with a different key, delivery stops with an
error until the identity's original signer is restored.
Never remove identity keys or locks to repair a connection.

For an in-repository checkout with local daemon data, use the narrow loader described in
[Development](development.md) to avoid reload loops.
