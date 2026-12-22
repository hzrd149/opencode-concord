import { resolve } from "node:path";

export interface ConnectOptions {
  community: string;
  name?: string;
  identity?: string;
  channels?: string[];
}

export interface IdentityOptions {
  dataDir?: string;
  name?: string;
  channels?: string[];
  controllers?: string[];
}

/** Quoted arguments without shell expansion or execution. */
export function words(text: string): string[] {
  const result: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\" && quote !== "'") {
      if (++i >= text.length) throw new Error("Trailing escape. Quote names containing spaces.");
      word += text[i];
      started = true;
    } else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) result.push(word);
      word = "";
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error("Unclosed quote.");
  if (started) result.push(word);
  return result;
}

export function validateName(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 32) throw new Error("Name must be 1–32 characters.");
}

export function parseConnect(text: string): ConnectOptions {
  if (text.trim().startsWith("{"))
    throw new Error("Use an invite or community name with --name, --identity, or --channel; not JSON.");
  const args = words(text);
  const result: ConnectOptions = { community: "" };
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--" && !positional) {
      positional = true;
      continue;
    }
    if (!positional && token.startsWith("--")) {
      const equal = token.indexOf("=");
      const flag = equal < 0 ? token : token.slice(0, equal);
      if (!["--name", "--identity", "--channel"].includes(flag)) throw new Error(`Unknown option: ${flag}`);
      const value = equal < 0 ? args[++i] : token.slice(equal + 1);
      if (!value?.trim() || value.startsWith("--")) throw new Error(`Supply a value for ${flag}.`);
      if (flag === "--channel") (result.channels ??= []).push(value);
      else {
        const field = flag === "--name" ? "name" : "identity";
        if (result[field] !== undefined) throw new Error(`Use ${flag} only once.`);
        result[field] = value;
      }
    } else {
      if (result.community) throw new Error('Quote community names containing spaces, for example "Development Team".');
      result.community = token;
    }
  }
  if (!result.community.trim()) throw new Error("Supply a community name or invite URL.");
  if (result.name !== undefined) validateName(result.name);
  return result;
}

export type IdentityCommand =
  | { action: "create"; label: string }
  | { action: "rename"; identity: string; label: string }
  | { action: "detach"; identity: string; from: string }
  | { action: "forget"; identity: string; from?: string }
  | { action: "delete"; identity: string; from?: string; confirm: string };

export function parseIdentity(text: string): IdentityCommand {
  const [action, ...args] = words(text);
  if (action === "create" && args.length === 1) {
    validateName(args[0]);
    return { action, label: args[0] };
  }
  if (action === "rename" && args.length === 2) {
    validateName(args[1]);
    return { action, identity: args[0]!, label: args[1] };
  }
  if (action === "detach" || action === "forget" || action === "delete") {
    const [identity, ...rest] = args;
    const flags: Record<string, string> = {};
    for (let i = 0; i < rest.length; i += 2) {
      const flag = rest[i]!;
      if (flag !== "--from" && !(flag === "--confirm" && action === "delete"))
        throw new Error(`Unknown option: ${flag}`);
      if (flags[flag] !== undefined) throw new Error(`Use ${flag} only once.`);
      if (!rest[i + 1]) throw new Error(`Supply a value for ${flag}.`);
      flags[flag] = rest[i + 1]!;
    }
    const from = flags["--from"];
    const confirm = flags["--confirm"];
    if (identity && action === "detach" && from) return { action, identity, from };
    if (identity && action === "forget") return { action, identity, from };
    if (identity && action === "delete" && confirm) return { action, identity, from, confirm };
    throw new Error(
      `Use /concord identity ${action} <identity-id> ${
        {
          detach: "--from <session-id>",
          forget: "[--from <session-id>]",
          delete: '--confirm "Label" [--from <session-id>]',
        }[action]
      }.`,
    );
  }
  throw new Error("Use /concord identity create, rename, detach, forget, or delete. See /concord help.");
}

export function identityOptions(value: unknown, directory: string): IdentityOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Identity options must be an object.");
  const options = value as Record<string, unknown>;
  if (options.name !== undefined) validateName(options.name);
  if (options.dataDir !== undefined && (typeof options.dataDir !== "string" || !options.dataDir.trim()))
    throw new Error("Identity dataDir must be a nonempty path.");
  for (const field of ["channels", "controllers"]) {
    const list = options[field];
    if (list !== undefined && (!Array.isArray(list) || !list.every((v) => typeof v === "string" && v.trim())))
      throw new Error(`${field} must be an array of nonempty strings.`);
  }
  const controllers = options.controllers as string[] | undefined;
  if (controllers?.some((key) => !/^[a-f0-9]{64}$/.test(key)))
    throw new Error("Controllers must be full lowercase hex pubkeys.");
  const result: IdentityOptions = {};
  if (options.name !== undefined) result.name = options.name as string;
  if (options.dataDir !== undefined) result.dataDir = resolve(directory, options.dataDir as string);
  if (options.channels !== undefined) result.channels = options.channels as string[];
  if (controllers !== undefined) result.controllers = controllers;
  return result;
}

export const help = `Concord commands:
  /concord (identity manager)
  /concord join <invite-or-community>
  /concord invites
  /concord accept-invite <invite-id>
  /concord connect <invite-or-community> --identity <existing-identity> [--name "Agent name"] [--channel general]
  /concord new <invite-or-community> [same options]
  /concord identities
  /concord identity create "Label"
  /concord identity rename <identity> "Label"
  /concord identity detach <identity-id> --from <session-id>
  /concord identity forget <identity-id> [--from <session-id>]
  /concord identity delete <identity-id> --confirm "Label" [--from <session-id>]
  /concord use <identity> [community]
  /concord switch <identity> [community]
  /concord transfer <identity> --from <session-id> [community]
  /concord nickname "Agent name"
  /concord status
  /concord pause
  /concord resume
  /concord disconnect

Quote names containing spaces. Repeat --channel to select several channels.
Named identities and controllers are configured in plugin options. No JSON commands.
The global identity registry also accepts stable identity IDs or unique labels.
Use attaches an available identity; switch replaces this session's attachment after validating the destination.
Transfer explicitly releases the named source session; it never steals another controller's lease.
Key creation is explicit: identity create. Use attaches an identity even before joining a community.
Agents can list direct invites with concord_invites and join/accept with concord_join, using their existing identity.
Disconnect keeps your identity and community membership. Detach does the same for another session's identity.
Forget removes an identity from the list and keeps its keys on disk. Delete destroys its keys and cannot be undone.`;
