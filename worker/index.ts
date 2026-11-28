const ISOLATION_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

function applyIsolationHeaders(headers: Headers): void {
  for (const [k, v] of Object.entries(ISOLATION_HEADERS)) {
    headers.set(k, v);
  }
}

function contentTypeForKey(key: string): string {
  if (key.endsWith(".wasm")) return "application/wasm";
  if (key.endsWith(".erofs")) return "application/octet-stream";
  if (key.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function resolveRange(
  range: R2Range,
  totalSize: number,
): { start: number; end: number; length: number } | null {
  if ("suffix" in range && typeof range.suffix === "number") {
    const length = Math.min(range.suffix, totalSize);
    if (length <= 0) return null;
    const start = totalSize - length;
    return { start, end: totalSize - 1, length };
  }
  const offsetRange = range as { offset?: number; length?: number };
  const start = typeof offsetRange.offset === "number" ? offsetRange.offset : 0;
  if (start < 0 || start >= totalSize) return null;
  const maxLen = totalSize - start;
  const length =
    typeof offsetRange.length === "number"
      ? Math.min(offsetRange.length, maxLen)
      : maxLen;
  if (length <= 0) return null;
  return { start, end: start + length - 1, length };
}

async function handleR2Asset(request: Request, env: Env, key: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  if (request.method === "HEAD") {
    const head = await env.ASSETS_BUCKET.head(key);
    if (!head) {
      return new Response("Not Found", { status: 404 });
    }
    const headers = new Headers();
    head.writeHttpMetadata(headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", contentTypeForKey(key));
    }
    headers.set("ETag", head.httpEtag);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Content-Length", String(head.size));
    headers.set("Cache-Control", "public, max-age=3600");
    applyIsolationHeaders(headers);
    return new Response(null, { status: 200, headers });
  }

  const hasRange = request.headers.has("Range");
  const object = await env.ASSETS_BUCKET.get(key, {
    range: hasRange ? request.headers : undefined,
    onlyIf: request.headers,
  });

  if (!object) {
    return new Response("Not Found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", contentTypeForKey(key));
  }
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "public, max-age=3600");
  applyIsolationHeaders(headers);

  // Conditional request matched (304 Not Modified / 412 Precondition Failed) — no body returned.
  if (!("body" in object)) {
    return new Response(null, { status: 304, headers });
  }

  if (hasRange && object.range) {
    const resolved = resolveRange(object.range, object.size);
    if (!resolved) {
      headers.set("Content-Range", `bytes */${object.size}`);
      return new Response("Range Not Satisfiable", { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
    headers.set("Content-Length", String(resolved.length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

async function handleDerpMap(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  const upstreamHeaders = new Headers();
  const mode = request.headers.get("Tailcat-Mode");
  if (mode) {
    upstreamHeaders.set("Tailcat-Mode", mode);
  }
  const upstream = await fetch("https://tailcat.dev/derpmap.json", {
    method: request.method,
    headers: upstreamHeaders,
  });
  const headers = new Headers();
  headers.set("Content-Type", upstream.headers.get("Content-Type") || "application/json");
  headers.set("Cache-Control", "public, max-age=300");
  applyIsolationHeaders(headers);
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/derpmap.json") {
      return handleDerpMap(request);
    }

    if (pathname === "/tailcat/tailcat.wasm" || pathname.startsWith("/distros/")) {
      const key = pathname.slice(1);
      if (key.includes("..")) {
        return new Response("Bad Request", { status: 400 });
      }
      return handleR2Asset(request, env, key);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
