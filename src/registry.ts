import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import type { Binding } from "./types.ts";

export interface Attachment {
  sessionID: string;
  directory: string;
  title?: string;
  generation: string;
  paused: boolean;
}

export type Checkpoint = Binding;

export interface Identity {
  id: string;
  dataDir: string;
  label: string;
  pubkey?: string;
  createdAt: number;
  attachment?: Attachment;
  checkpoints: Record<string, Checkpoint>;
}

export type IdentityRecord = Identity;

export interface RegisterIdentity {
  dataDir: string;
  label: string;
  pubkey?: string;
}

export type AttachIdentity = Omit<Attachment, "generation" | "paused"> & { paused?: boolean };

interface RegistryFile {
  version: 1;
  identities: Identity[];
}

/** Desired assignments only: callers must separately acquire the physical controller lease. */
export class IdentityRegistry {
  constructor(readonly directory: string) {}

  private async transaction<T>(write: boolean, action: (data: RegistryFile) => T): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await realpath(this.directory);
    let compromised: Error | undefined;
    const release = await lock(directory, {
      lockfilePath: join(directory, "registry.lock"),
      stale: 30_000,
      update: 10_000,
      retries: { retries: 30, factor: 1.2, minTimeout: 10, maxTimeout: 200 },
      onCompromised: (error) => {
        compromised = error;
      },
    });
    try {
      const filename = join(directory, "registry.json");
      let data: RegistryFile;
      try {
        data = JSON.parse(await readFile(filename, "utf8"));
        if (data.version !== 1 || !Array.isArray(data.identities)) {
          throw new Error("Unsupported or invalid identity registry");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        data = { version: 1, identities: [] };
      }
      const before = write ? JSON.stringify(data) : undefined;
      const result = action(data);
      if (write && JSON.stringify(data) !== before) {
        const temporary = join(directory, `.registry-${randomUUID()}.tmp`);
        try {
          const file = await open(temporary, "wx", 0o600);
          try {
            await file.writeFile(`${JSON.stringify(data, null, 2)}\n`);
            await file.sync();
          } finally {
            await file.close();
          }
          if (compromised) throw compromised;
          await rename(temporary, filename);
          const parent = await open(directory, "r");
          try {
            await parent.sync();
          } finally {
            await parent.close();
          }
        } finally {
          await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      }
      if (compromised) throw compromised;
      return structuredClone(result);
    } finally {
      if (!compromised) await release();
    }
  }

  private lookup(data: RegistryFile, selector: string): Identity | undefined {
    const exact = data.identities.find((identity) => identity.id === selector);
    if (exact) return exact;
    const matches = data.identities.filter((identity) => identity.label === selector);
    if (matches.length > 1) throw new Error(`Ambiguous identity label: ${selector}. Use an identity ID.`);
    return matches[0];
  }

  private require(data: RegistryFile, selector: string): Identity {
    const identity = this.lookup(data, selector);
    if (!identity) throw new Error(`Unknown identity: ${selector}`);
    return identity;
  }

  private owned(data: RegistryFile, id: string, generation: string): Identity & { attachment: Attachment } {
    const identity = this.require(data, id);
    if (!identity.attachment || identity.attachment.generation !== generation) {
      throw new Error("Stale identity attachment generation");
    }
    return identity as Identity & { attachment: Attachment };
  }

  async register(input: RegisterIdentity): Promise<Identity> {
    if (!input.label.trim()) throw new Error("Identity label must not be empty");
    if (input.pubkey !== undefined && !/^[a-f0-9]{64}$/.test(input.pubkey)) {
      throw new Error("Identity pubkey must be a hex public key");
    }
    const dataDir = await realpath(input.dataDir);
    if (!(await stat(dataDir)).isDirectory()) throw new Error("Identity dataDir must be an existing directory");
    const id = `id_${createHash("sha256").update(dataDir).digest("hex").slice(0, 24)}`;
    return this.transaction(true, (data) => {
      const existing = data.identities.find((identity) => identity.id === id);
      if (existing) {
        if (existing.dataDir !== dataDir) throw new Error("Identity ID collision");
        if (existing.pubkey && input.pubkey && existing.pubkey !== input.pubkey) {
          throw new Error("Identity pubkey mismatch");
        }
        if (input.pubkey) existing.pubkey = input.pubkey;
        return existing;
      }
      const identity: Identity = {
        id,
        dataDir,
        label: input.label,
        ...(input.pubkey ? { pubkey: input.pubkey } : {}),
        createdAt: Date.now(),
        checkpoints: {},
      };
      data.identities.push(identity);
      return identity;
    });
  }

  get(idOrLabel: string): Promise<Identity | undefined> {
    return this.transaction(false, (data) => data.identities.find((identity) => identity.id === idOrLabel));
  }

  resolve(ref: string): Promise<IdentityRecord> {
    return this.transaction(false, (data) => this.require(data, ref));
  }

  rename(id: string, label: string): Promise<IdentityRecord> {
    if (!label.trim()) throw new Error("Identity label must not be empty");
    return this.transaction(true, (data) => {
      const identity = this.require(data, id);
      if (data.identities.some((other) => other !== identity && other.label === label))
        throw new Error(`Another identity is already labeled ${label}.`);
      identity.label = label;
      return identity;
    });
  }

  /** Drop an unattached identity's entry and checkpoints. Its data directory is the caller's concern. */
  remove(id: string): Promise<void> {
    return this.transaction(true, (data) => {
      const index = data.identities.findIndex((identity) => identity.id === id);
      if (index < 0) throw new Error(`Unknown identity: ${id}`);
      if (data.identities[index]!.attachment) throw new Error("Identity was attached again; it was not removed.");
      data.identities.splice(index, 1);
    });
  }

  /** Check a running daemon's key against the registered one. Never registers: a forgotten identity stays forgotten. */
  confirmSigner(id: string, pubkey: string | undefined): Promise<Identity> {
    return this.transaction(true, (data) => {
      const identity = this.require(data, id);
      if (identity.pubkey && identity.pubkey !== pubkey) throw new Error("Identity pubkey mismatch");
      if (pubkey && !/^[a-f0-9]{64}$/.test(pubkey)) throw new Error("Identity pubkey must be a hex public key");
      if (pubkey) identity.pubkey = pubkey;
      return identity;
    });
  }

  list(): Promise<Identity[]> {
    return this.transaction(false, (data) => data.identities);
  }

  attach(id: string, input: AttachIdentity, expectedOwnerSessionID?: string): Promise<IdentityRecord> {
    if (!input.sessionID || !input.directory) throw new Error("Attachment requires sessionID and directory");
    return this.transaction(true, (data) => {
      const identity = this.require(data, id);
      const current = identity.attachment;
      if (expectedOwnerSessionID !== undefined && current?.sessionID !== expectedOwnerSessionID) {
        throw new Error("Identity attachment owner changed");
      }
      if (current?.sessionID === input.sessionID && current.directory === input.directory) return identity;
      if (current && current.sessionID !== input.sessionID && expectedOwnerSessionID === undefined) {
        throw new Error("Identity already attached; explicit expected owner required for transfer");
      }
      const attachment: Attachment = {
        sessionID: input.sessionID,
        directory: input.directory,
        ...(input.title !== undefined ? { title: input.title } : {}),
        paused: current?.paused ?? input.paused ?? false,
        generation: randomUUID(),
      };
      identity.attachment = attachment;
      return identity;
    });
  }

  detach(id: string, generation: string): Promise<void> {
    return this.transaction(true, (data) => {
      const identity: Identity = this.owned(data, id, generation);
      delete identity.attachment;
    });
  }

  /** Idempotent cleanup must never detach a successor's assignment. */
  release(id: string, generation: string): Promise<boolean> {
    return this.transaction(true, (data) => {
      const identity = data.identities.find((item) => item.id === id);
      if (!identity?.attachment || identity.attachment.generation !== generation) return false;
      delete identity.attachment;
      return true;
    });
  }

  /** Rollback only while still unassigned; retain the original fencing token for saved bindings. */
  restoreAttachment(id: string, attachment: Attachment): Promise<boolean> {
    return this.transaction(true, (data) => {
      const identity = this.require(data, id);
      if (identity.attachment) return false;
      identity.attachment = { ...attachment };
      return true;
    });
  }

  setPaused(id: string, generation: string, paused: boolean): Promise<void> {
    return this.transaction(true, (data) => {
      const identity = this.owned(data, id, generation);
      identity.attachment.paused = paused;
    });
  }

  async saveCheckpoint(id: string, binding: Binding, generation: string): Promise<void> {
    const dataDir = await realpath(binding.dataDir);
    return this.transaction(true, (data) => {
      const identity = this.owned(data, id, generation);
      if (
        dataDir !== identity.dataDir ||
        binding.sessionID !== identity.attachment.sessionID ||
        (binding.directory !== undefined && binding.directory !== identity.attachment.directory)
      ) {
        throw new Error("Checkpoint identity or owner mismatch");
      }
      // Allowlist persisted fields: never copy arbitrary caller properties or signer material.
      const checkpoint: Checkpoint = {
        sessionID: binding.sessionID,
        dataDir: identity.dataDir,
        name: binding.name,
        community: binding.community,
        channels: binding.channels,
        controllers: binding.controllers,
        paused: binding.paused,
        since: binding.since,
        delivered: binding.delivered,
        ...(binding.gaps ? { gaps: binding.gaps } : {}),
      };
      Object.defineProperty(identity.checkpoints, binding.community, {
        value: checkpoint,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    });
  }
}
