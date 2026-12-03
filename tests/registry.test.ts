import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdentityRegistry } from "../src/registry.ts";
import type { Binding } from "../src/types.ts";

let root: string;
let dataDir: string;
let registry: IdentityRegistry;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "concord-registry-"));
  dataDir = join(root, "identity");
  await mkdir(dataDir);
  registry = new IdentityRegistry(join(root, "registry"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("identity registry", () => {
  test("unchanged transactions preserve the durable file, including repeated checkpoints", async () => {
    const identity = await registry.register({ dataDir, label: "agent" });
    const assigned = await registry.attach(identity.id, { sessionID: "one", directory: root });
    const binding: Binding = {
      sessionID: "one",
      directory: root,
      dataDir,
      name: "agent",
      community: "community",
      channels: [],
      controllers: [],
      paused: false,
      since: 1,
      delivered: [],
    };
    await registry.saveCheckpoint(identity.id, binding, assigned.attachment!.generation);
    const filename = join(registry.directory, "registry.json");
    const before = await stat(filename);
    await registry.register({ dataDir, label: "alias" });
    await registry.rename(identity.id, "agent");
    await registry.attach(identity.id, { sessionID: "one", directory: root });
    await registry.setPaused(identity.id, assigned.attachment!.generation, false);
    await registry.saveCheckpoint(identity.id, binding, assigned.attachment!.generation);
    await registry.release(identity.id, "stale");
    expect(await registry.restoreAttachment(identity.id, assigned.attachment!)).toBe(false);
    const after = await stat(filename);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    binding.since = 2;
    await registry.saveCheckpoint(identity.id, binding, assigned.attachment!.generation);
    expect((await registry.get(identity.id))?.checkpoints.community?.since).toBe(2);
    expect((await stat(filename)).ino).not.toBe(before.ino);
  });
  test("canonical aliases share immutable identity metadata across registry instances", async () => {
    const alias = join(root, "alias");
    await symlink(dataDir, alias);
    const first = await registry.register({ dataDir, label: "agent", pubkey: "a".repeat(64) });
    const second = await registry.register({ dataDir: alias, label: "renamed" });
    expect(second.id).toMatch(/^id_[a-f0-9]{24}$/);
    expect(second).toEqual(first);
    expect(await new IdentityRegistry(registry.directory).get(first.id)).toEqual(second);
    await expect(registry.register({ dataDir: alias, label: "bad", pubkey: "b".repeat(64) })).rejects.toThrow(
      "pubkey mismatch",
    );
    expect(await registry.resolve("agent")).toEqual(second);
    expect(await registry.get("agent")).toBeUndefined();
    expect((await registry.rename(first.id, "final")).label).toBe("final");
    expect((await registry.register({ dataDir: alias, label: "agent" })).label).toBe("final");
    expect((await registry.resolve("final")).id).toBe(first.id);
    expect(await registry.list()).toHaveLength(1);
  });

  test("requires existing directories and exact IDs or unique labels", async () => {
    await expect(registry.register({ dataDir: join(root, "absent"), label: "x" })).rejects.toThrow();
    const file = join(root, "file");
    await writeFile(file, "");
    await expect(registry.register({ dataDir: file, label: "x" })).rejects.toThrow("directory");
    const first = await registry.register({ dataDir, label: "duplicate" });
    const other = join(root, "other");
    await mkdir(other);
    await registry.register({ dataDir: other, label: "duplicate" });
    await expect(registry.resolve("duplicate")).rejects.toThrow("Ambiguous");
    expect((await registry.get(first.id))?.dataDir).toBe(dataDir);
    expect(await registry.get(first.id.slice(0, 10))).toBeUndefined();
  });

  test("transfer and detach fence stale writers while preserving community checkpoints", async () => {
    const identity = await registry.register({ dataDir, label: "agent" });
    const first = await registry.attach(identity.id, { sessionID: "one", directory: root });
    expect(await registry.attach(identity.id, { sessionID: "one", directory: root, paused: true })).toEqual(first);
    const binding: Binding = {
      sessionID: "one",
      dataDir,
      name: "agent",
      community: "community-a",
      channels: ["channel"],
      controllers: [],
      paused: false,
      since: 42,
      delivered: [["event", 43]],
    };
    await registry.saveCheckpoint(identity.id, binding, first.attachment!.generation);
    await expect(
      registry.saveCheckpoint(
        identity.id,
        { ...binding, directory: join(root, "different") },
        first.attachment!.generation,
      ),
    ).rejects.toThrow("mismatch");
    await registry.saveCheckpoint(
      identity.id,
      { ...binding, secret: "must-not-persist" } as Binding,
      first.attachment!.generation,
    );
    expect(await readFile(join(registry.directory, "registry.json"), "utf8")).not.toContain("must-not-persist");
    await registry.saveCheckpoint(identity.id, { ...binding, community: "community-b" }, first.attachment!.generation);
    await expect(registry.attach(identity.id, { sessionID: "two", directory: root })).rejects.toThrow("expected owner");
    await expect(registry.attach(identity.id, { sessionID: "two", directory: root }, "wrong")).rejects.toThrow(
      "owner changed",
    );
    await registry.setPaused(identity.id, first.attachment!.generation, true);
    const second = await registry.attach(identity.id, { sessionID: "two", directory: root, paused: false }, "one");
    expect(second.attachment?.paused).toBe(true);
    expect(second.attachment!.generation).not.toBe(first.attachment!.generation);
    await expect(registry.detach(identity.id, first.attachment!.generation)).rejects.toThrow("Stale");
    await expect(registry.setPaused(identity.id, first.attachment!.generation, true)).rejects.toThrow("Stale");
    await expect(registry.saveCheckpoint(identity.id, binding, first.attachment!.generation)).rejects.toThrow("Stale");
    await expect(registry.saveCheckpoint(identity.id, binding, second.attachment!.generation)).rejects.toThrow(
      "mismatch",
    );
    await registry.setPaused(identity.id, second.attachment!.generation, true);
    expect((await registry.get(identity.id))?.attachment?.paused).toBe(true);
    await registry.detach(identity.id, second.attachment!.generation);
    const detached = await registry.get(identity.id);
    expect(detached?.attachment).toBeUndefined();
    expect(Object.keys(detached!.checkpoints)).toEqual(["community-a", "community-b"]);
    expect(detached?.checkpoints["community-a"]?.since).toBe(42);
    expect(detached?.checkpoints["community-a"]?.sessionID).toBe("one");
    const third = await registry.attach(identity.id, { sessionID: "one", directory: root });
    expect(third.attachment!.generation).not.toBe(first.attachment!.generation);
  });

  test("concurrent competing transfers have one winner", async () => {
    const identity = await registry.register({ dataDir, label: "agent" });
    await registry.attach(identity.id, { sessionID: "original", directory: root });
    const results = await Promise.allSettled(
      ["a", "b", "c"].map((sessionID) =>
        new IdentityRegistry(registry.directory).attach(identity.id, { sessionID, directory: root }, "original"),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(2);
  });

  test("separate processes serialize updates without losing records", async () => {
    const module = new URL("../src/registry.ts", import.meta.url).href;
    const children = [];
    for (let i = 0; i < 8; i++) {
      const dir = join(root, `process-${i}`);
      await mkdir(dir);
      children.push(
        Bun.spawn(
          [
            process.execPath,
            "--eval",
            `import { IdentityRegistry } from ${JSON.stringify(module)};
             const registry = new IdentityRegistry(${JSON.stringify(registry.directory)});
             const identity = await registry.register({dataDir:${JSON.stringify(dir)},label:"worker-${i}"});
             await registry.attach(identity.id,{sessionID:"worker-${i}",directory:${JSON.stringify(root)}});`,
          ],
          { stdout: "pipe", stderr: "pipe" },
        ),
      );
    }
    for (const child of children) {
      const stderr = await new Response(child.stderr).text();
      expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
    }
    const identities = await registry.list();
    expect(identities).toHaveLength(8);
    expect(identities.every((identity) => identity.attachment?.sessionID === identity.label)).toBe(true);
    expect(JSON.parse(await readFile(join(registry.directory, "registry.json"), "utf8")).identities).toHaveLength(8);
  });

  test("corrupt registry fails closed without overwriting it", async () => {
    await mkdir(registry.directory);
    const path = join(registry.directory, "registry.json");
    await writeFile(path, "{broken");
    await expect(registry.register({ dataDir, label: "agent" })).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{broken");
  });
});
