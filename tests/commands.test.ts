import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { identityOptions, parseConnect } from "../src/commands.ts";

test("pasted invites are preserved, including fragments and equals signs", () => {
  const invite = "https://chat.example/invite/abc?relay=wss%3A%2F%2Fexample.test#secret=value";
  expect(parseConnect(invite)).toEqual({ community: invite });
});

test("human flags accept quotes, escapes, equals, and repeated channels", () => {
  expect(
    parseConnect('--identity builder "Development Team" --name "Relay \\"Dev\\"" --channel general --channel=tasks'),
  ).toEqual({
    community: "Development Team",
    identity: "builder",
    name: 'Relay "Dev"',
    channels: ["general", "tasks"],
  });
  expect(parseConnect("Dev\\ Team --name 'Relay Dev'").community).toBe("Dev Team");
  expect(parseConnect("-- --odd-name").community).toBe("--odd-name");
});

test("bad commands fail before allocating an identity", () => {
  for (const text of [
    "",
    '{"community":"Team"}',
    "Team --data-dir ./data",
    "Team --controller someone",
    "Team --name",
    "Team --name --channel general",
    'Team --name ""',
    'Team --name "unclosed',
    "Team --name a --name b",
    "Team extra",
    "Team --wat=x",
    "Team --identity=",
    `Team --name ${"x".repeat(33)}`,
    "Team\\",
  ])
    expect(() => parseConnect(text)).toThrow();
});

test("configuration normalizes identity paths and validates operator keys", () => {
  const directory = tmpdir();
  expect(identityOptions({ dataDir: "./agents/../builder", controllers: ["a".repeat(64)] }, directory)).toEqual({
    dataDir: resolve(directory, "builder"),
    controllers: ["a".repeat(64)],
  });
  expect(identityOptions({ controllers: [] }, directory)).toEqual({ controllers: [] });
  for (const value of [null, [], { controllers: ["nickname"] }, { channels: [""] }, { name: "" }, { dataDir: 1 }])
    expect(() => identityOptions(value, directory)).toThrow();
});
