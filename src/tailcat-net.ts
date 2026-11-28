import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel/web";

interface TailcatJSConn {
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  closeWrite(): Promise<void>;
  close(): void;
}

interface TailcatLookupResult {
  ips?: string[];
  code?: string;
  error?: string;
}

interface TailcatSession {
  lookup(name: string): Promise<TailcatLookupResult>;
  dial(host: string, port: number): Promise<TailcatJSConn>;
  close(): void;
}

interface TailcatGlobal {
  Go?: new () => {
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
  };
  onTailcatNetReady?: () => void;
  tailcatNetConnect?: (opts: {
    addr: string;
    derpMapURL?: string;
    dnsServer?: string;
    verbose?: boolean;
  }) => Promise<TailcatSession>;
}

let wasmReadyPromise: Promise<void> | null = null;

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

async function ensureTailcatWasm(): Promise<void> {
  if (wasmReadyPromise) return wasmReadyPromise;

  wasmReadyPromise = (async () => {
    const g = globalThis as unknown as TailcatGlobal;
    if (!g.Go) {
      await loadScriptOnce("/tailcat/wasm_exec.js");
    }
    if (!g.Go) {
      throw new Error("Go wasm_exec.js did not define global Go runtime");
    }

    const go = new g.Go();
    const ready = new Promise<void>((resolve) => {
      g.onTailcatNetReady = resolve;
    });

    const response = await fetch("/tailcat/tailcat.wasm");
    if (!response.ok) {
      throw new Error(`Failed to fetch /tailcat/tailcat.wasm (${response.status})`);
    }
    const result = await WebAssembly.instantiateStreaming(response, go.importObject);
    void go.run(result.instance).catch((err) => {
      console.error("[tailcat-wasm] runtime exited:", err);
      wasmReadyPromise = null;
    });
    await ready;
  })().catch((err) => {
    wasmReadyPromise = null;
    throw err;
  });

  return wasmReadyPromise;
}

export interface TailcatBackendOptions {
  /** Absolute or page-relative URL for DERP map JSON (default: same-origin /derpmap.json). */
  derpMapURL?: string;
  /** DNS resolver IPv4 address reachable via the exit node (default: 1.1.1.1:53). */
  dnsServer?: string;
  verbose?: boolean;
  onStatus?: (msg: string) => void;
  signal?: AbortSignal;
}

/**
 * Creates an unkernel NetBackend backed by a WireGuard-over-DERP tailcat
 * tunnel to a `tailcat serve exit-node` peer.
 */
export async function createTailcatBackend(
  addr: string,
  opts: TailcatBackendOptions = {},
): Promise<NetBackend> {
  opts.onStatus?.("Loading tailcat WASM…");
  await ensureTailcatWasm();
  if (opts.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const g = globalThis as unknown as TailcatGlobal;
  if (!g.tailcatNetConnect) {
    throw new Error("tailcatNetConnect not exported by tailcat.wasm");
  }

  const derpMapURL =
    opts.derpMapURL || new URL("/derpmap.json", window.location.href).href;

  opts.onStatus?.("Connecting WireGuard tunnel via DERP…");
  const session = await g.tailcatNetConnect({
    addr: addr.trim(),
    derpMapURL,
    dnsServer: opts.dnsServer,
    verbose: opts.verbose ?? false,
  });

  if (opts.signal?.aborted) {
    session.close();
    throw new DOMException("Aborted", "AbortError");
  }

  const activeConns = new Set<() => void>();
  let backendClosed = false;

  return {
    async lookup(name: string): Promise<string[]> {
      if (backendClosed) {
        throw new Error("tailcat backend closed");
      }
      const res = await session.lookup(name);
      if (res.code === "ENOTFOUND") {
        const err = new Error(res.error || `ENOTFOUND ${name}`) as Error & { code?: string };
        err.code = "ENOTFOUND";
        throw err;
      }
      if (!res.ips) {
        throw new Error(res.error || `DNS lookup failed for ${name}`);
      }
      return res.ips;
    },

    connect(addrInfo: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
      let jsConn: TailcatJSConn | null = null;
      let closed = false;
      let paused = false;
      let resumeWaiter: (() => void) | null = null;
      let endRequested = false;
      let bufferedBytes = 0;

      const writeQueue: Uint8Array[] = [];
      let flushing = false;

      const finish = (err: Error | null) => {
        if (closed) return;
        closed = true;
        activeConns.delete(abort);
        writeQueue.length = 0;
        bufferedBytes = 0;
        if (resumeWaiter) {
          resumeWaiter();
          resumeWaiter = null;
        }
        if (jsConn) {
          const c = jsConn;
          jsConn = null;
          c.close();
        }
        ev.onClose(err);
      };

      const abort = () => {
        if (closed) return;
        closed = true;
        activeConns.delete(abort);
        writeQueue.length = 0;
        bufferedBytes = 0;
        if (resumeWaiter) {
          resumeWaiter();
          resumeWaiter = null;
        }
        if (jsConn) {
          const c = jsConn;
          jsConn = null;
          c.close();
        }
      };

      activeConns.add(abort);

      const flushWrites = async () => {
        if (flushing || !jsConn || closed) return;
        flushing = true;
        try {
          while (!closed && jsConn && writeQueue.length > 0) {
            const chunk = writeQueue.shift()!;
            await jsConn.write(chunk);
            bufferedBytes = Math.max(0, bufferedBytes - chunk.byteLength);
            if (!closed) {
              ev.onDrain();
            }
          }
          if (!closed && jsConn && endRequested) {
            endRequested = false;
            await jsConn.closeWrite();
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        } finally {
          flushing = false;
        }
      };

      const runReadLoop = async (conn: TailcatJSConn) => {
        try {
          while (!closed) {
            if (paused) {
              await new Promise<void>((resolve) => {
                resumeWaiter = resolve;
              });
              if (closed) return;
            }
            const chunk = await conn.read();
            if (closed) return;
            if (chunk === null) {
              ev.onEnd();
              finish(null);
              return;
            }
            ev.onData(chunk);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };

      void (async () => {
        if (backendClosed || closed) {
          finish(new Error("tailcat backend closed"));
          return;
        }
        try {
          const conn = await session.dial(addrInfo.host, addrInfo.port);
          if (closed || backendClosed) {
            conn.close();
            return;
          }
          jsConn = conn;
          ev.onConnect();
          void flushWrites();
          void runReadLoop(conn);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      })();

      return {
        write(data: Uint8Array) {
          if (closed) return;
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          writeQueue.push(copy);
          bufferedBytes += copy.byteLength;
          void flushWrites();
        },
        end() {
          if (closed) return;
          endRequested = true;
          void flushWrites();
        },
        destroy() {
          abort();
        },
        pause() {
          paused = true;
        },
        resume() {
          if (!paused) return;
          paused = false;
          if (resumeWaiter) {
            const w = resumeWaiter;
            resumeWaiter = null;
            w();
          }
        },
        get buffered() {
          return bufferedBytes;
        },
      };
    },

    close() {
      if (backendClosed) return;
      backendClosed = true;
      for (const abort of [...activeConns]) {
        abort();
      }
      activeConns.clear();
      session.close();
    },
  };
}
