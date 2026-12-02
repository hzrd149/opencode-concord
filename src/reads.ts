import { ConcordRpc } from "./rpc.ts";
import type { Binding } from "./types.ts";

export const MAX_READ_LIMIT = 200;
export const DEFAULT_READ_LIMIT = 30;

export type ReadRequest =
  | { mode: "history"; channel: string; limit?: number }
  | { mode: "threads"; channel: string; limit?: number }
  | { mode: "thread"; channel: string; thread: string; limit?: number }
  | { mode: "message"; channel: string; eventID: string; limit?: number };

/** Keep the daemon DTO intact, including fields added by newer daemon versions. */
export interface ReadMessage {
  id: string;
  [key: string]: unknown;
}

export interface ReadCoverage {
  /** No read RPC currently proves that all relay history has been loaded. */
  complete: false;
  pagination: "unsupported";
  limit?: number;
  gaps: string[];
}

export type ReadResult = ReadCoverage &
  (
    | { mode: "history"; messages: ReadMessage[] }
    | { mode: "threads"; threads: ReadMessage[] }
    | { mode: "thread"; root: ReadMessage; replies: ReadMessage[] }
    | { mode: "message"; message: ReadMessage }
  );

/**
 * Thin, session-bound read adapter. Contract checked against the CLI's rpc/methods.ts
 * and daemon/methods/{channel,thread}.ts: message.list accepts only limit (no cursor),
 * thread.show scans up to 2,000 locally held channel messages. message.show resolves
 * exact local IDs, with warnings when older messages lack projected edits/reactions.
 */
export async function readConcord(
  binding: Pick<Binding, "dataDir" | "community">,
  request: ReadRequest,
  signal?: AbortSignal,
): Promise<ReadResult> {
  if (typeof request.channel !== "string" || !request.channel.trim()) throw new Error("Channel must be nonempty.");
  const limit = request.limit ?? (request.mode === "message" ? MAX_READ_LIMIT : DEFAULT_READ_LIMIT);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT)
    throw new Error(`Limit must be an integer between 1 and ${MAX_READ_LIMIT}.`);
  if (request.mode === "thread" && (typeof request.thread !== "string" || !request.thread.trim()))
    throw new Error("Thread must be a nonempty root ID, prefix, or title.");
  if (request.mode === "message" && !/^[a-f0-9]{64}$/i.test(request.eventID))
    throw new Error("Message lookup requires a full 64-hex event ID.");
  if (!["history", "threads", "thread", "message"].includes(request.mode)) throw new Error("Unknown read mode.");

  const rpc = new ConcordRpc(binding.dataDir);
  const params = { community: binding.community, channel: request.channel, limit };
  const coverage: ReadCoverage = {
    complete: false,
    pagination: "unsupported",
    limit,
    gaps: [
      "The daemon exposes no history cursor or before/after pagination parameters.",
      "Reads cover locally held visible messages; loading or older relay history may leave gaps.",
    ],
  };
  const warnings = (items: string[]) => coverage.gaps.push(...items);
  if (request.mode === "message") {
    const message = await rpc.call<ReadMessage>(
      "message.show",
      { community: binding.community, channel: request.channel, message: request.eventID.toLowerCase() },
      signal,
      warnings,
    );
    return { ...coverage, limit: undefined, mode: "message", message };
  }
  if (request.mode === "threads") {
    const threads = await rpc.call<ReadMessage[]>("thread.list", params, signal, warnings);
    return {
      ...coverage,
      mode: "threads",
      threads,
      gaps: [
        ...coverage.gaps,
        "Thread listing scans at most 2,000 locally held channel messages; older threads and replies may be missing from summaries.",
      ],
    };
  }
  if (request.mode === "thread") {
    const result = await rpc.call<{ root: ReadMessage; replies: ReadMessage[] }>(
      "thread.show",
      { ...params, thread: request.thread },
      signal,
      warnings,
    );
    return {
      ...coverage,
      mode: "thread",
      ...result,
      gaps: [
        ...coverage.gaps,
        "Thread lookup scans at most 2,000 locally held channel messages and returns only the latest limited replies.",
      ],
    };
  }
  const messages = await rpc.call<ReadMessage[]>("message.list", params, signal, warnings);
  return { ...coverage, mode: "history", messages };
}
