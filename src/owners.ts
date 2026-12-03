import { bech32 } from "@scure/base";

/** Configuration only: normalize public identities, never accept signer secrets or profile pointers. */
export function parseOwners(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("owners must be an array of npubs or hex public keys.");
  return [
    ...new Set(
      value.map((key: unknown) => {
        if (typeof key === "string") {
          if (/^[a-fA-F0-9]{64}$/.test(key)) return key.toLowerCase();
          try {
            const decoded = bech32.decodeToBytes(key);
            if (decoded.prefix === "npub" && decoded.bytes.length === 32)
              return Buffer.from(decoded.bytes).toString("hex");
          } catch {
            // Do not echo potentially secret input in the error.
          }
        }
        throw new Error("Each owner must be a valid npub or 64-character hex public key.");
      }),
    ),
  ];
}
