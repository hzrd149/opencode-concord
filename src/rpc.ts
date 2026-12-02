import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

/** Matches the Concord CLI's socket path convention, including long paths. */
export function socketPath(dataDir: string): string {
  const dir = resolve(dataDir);
  const path = `${dir}/daemon.sock`;
  if (Buffer.byteLength(path) <= 100) return path;
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return `${process.env.XDG_RUNTIME_DIR ?? "/tmp"}/concord-${hash}/daemon.sock`;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** One connection per operation: aborting a watch never cancels unrelated writes. */
export class ConcordRpc {
  constructor(readonly dataDir: string) {}

  async *stream(
    method: string,
    params: object,
    signal: AbortSignal,
    onWarnings?: (warnings: string[]) => void,
  ): AsyncGenerator<unknown> {
    signal.throwIfAborted();
    const socket = createConnection({ path: socketPath(this.dataDir) });
    socket.setEncoding("utf8");
    const lines: string[] = [];
    let buffer = "";
    let error: Error | undefined;
    let ended = false;
    let wake: (() => void) | undefined;
    const end = (cause?: Error) => {
      error = cause;
      ended = true;
      wake?.();
    };
    socket.on("error", (cause) => end(cause));
    socket.on("close", () => {
      ended = true;
      wake?.();
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) {
        end(new Error("Oversized Concord response"));
        socket.destroy();
        return;
      }
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        lines.push(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      if (lines.length >= 128) socket.pause();
      wake?.();
    });
    const abort = () => {
      end(new Error("Concord request aborted"));
      socket.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
    });
    try {
      for (;;) {
        signal.throwIfAborted();
        if (error) throw error;
        const line = lines.shift();
        if (line === undefined) {
          if (ended) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        if (lines.length < 64) socket.resume();
        const frame = JSON.parse(line);
        if (frame.method === "stream" && frame.params?.id === 1) {
          yield frame.params.data;
        } else if (frame.id === 1 && frame.error) {
          throw new RpcError(frame.error.message, frame.error.data?.code ?? "INTERNAL");
        } else if (frame.id === 1 && "result" in frame) {
          if (Array.isArray(frame.warnings))
            onWarnings?.(frame.warnings.filter((warning: unknown): warning is string => typeof warning === "string"));
          return frame.result;
        }
      }
      signal.throwIfAborted();
      throw error ?? new Error("Concord daemon disconnected");
    } finally {
      signal.removeEventListener("abort", abort);
      socket.destroy();
    }
  }

  async call<T>(
    method: string,
    params: object = {},
    signal?: AbortSignal,
    onWarnings?: (warnings: string[]) => void,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(60_000);
    const stream = this.stream(method, params, signal ? AbortSignal.any([signal, timeout]) : timeout, onWarnings);
    try {
      for (;;) {
        const next = await stream.next();
        if (next.done) return next.value as T;
      }
    } finally {
      await stream.return(undefined);
    }
  }
}
