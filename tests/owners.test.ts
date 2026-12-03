import { expect, test } from "bun:test";
import { bech32 } from "@scure/base";
import { parseOwners } from "../src/owners.ts";

test("owners normalize npubs and hex and deduplicate equivalent identities", () => {
  const hex = "ab".repeat(32);
  const npub = bech32.encode("npub", bech32.toWords(Buffer.from(hex, "hex")));
  expect(parseOwners([npub, hex.toUpperCase(), hex])).toEqual([hex]);
  expect(parseOwners([npub.toUpperCase()])).toEqual([hex]);
  expect(parseOwners(undefined)).toEqual([]);
  expect(parseOwners([])).toEqual([]);
});

test("owners reject secrets, invalid checksums, wrong lengths and malformed options", () => {
  const secret = bech32.encode("nsec", bech32.toWords(new Uint8Array(32)));
  const short = bech32.encode("npub", bech32.toWords(new Uint8Array(31)));
  const valid = bech32.encode("npub", bech32.toWords(new Uint8Array(32)));
  for (const value of [null, "abc", [42], [secret], [short], ["a".repeat(63)], [valid.slice(0, -1) + "!"]]) {
    expect(() => parseOwners(value)).toThrow();
  }
  try {
    parseOwners([secret]);
  } catch (error) {
    expect(String(error)).not.toContain(secret);
  }
});
