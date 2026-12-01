/**
 * CORS proxy for OpenCode Go (and, with UPSTREAM_ORIGIN, OpenCode Models).
 *
 * The hosted inference endpoints send no CORS headers, so browsers cannot call
 * them directly. This Worker forwards `/v1/*` to the upstream OpenAI-compatible
 * API, answers preflights, and can hold the OpenCode key server-side.
 *
 * Point a provider's base URL at `https://<worker>/v1`.
 */

const DEFAULT_UPSTREAM = "https://opencode.ai/inference/go/openai";
const METHODS = "GET, POST, OPTIONS";
const DEFAULT_ALLOWED_HEADERS =
  "authorization, content-type, x-opencode-session, x-opencode-provider, x-opencode-agent";

/** Headers that describe the client connection and must not be forwarded. */
const REQUEST_HOP_BY_HOP = [
  "host",
  "authorization",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
];

/** Headers that describe the upstream connection and must not be replayed. */
const RESPONSE_HOP_BY_HOP = [
  "content-encoding",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
];

export interface Env {
  /**
   * When set, every upstream request uses this key and the client's
   * Authorization header is ignored. Set with `wrangler secret put`.
   */
  OPENCODE_API_KEY?: string;
  /**
   * When set alongside OPENCODE_API_KEY, callers must present this value as
   * their Bearer token. It is what you paste into the app's key field.
   */
  PROXY_TOKEN?: string;
  /**
   * Comma-separated origins allowed to call the proxy. Unset allows any origin.
   * Origin checks are a convenience, not an authentication boundary.
   */
  ALLOWED_ORIGINS?: string;
  /**
   * Upstream root without the `/v1` suffix. Defaults to the Go lane; set
   * `https://opencode.ai/inference/openai` for pay-as-you-go Models.
   */
  UPSTREAM_ORIGIN?: string;
}

interface Cors {
  headers: Headers;
  /** False when the request's Origin is not on the allowlist. */
  allowed: boolean;
}

function allowedOrigins(value: string | undefined): string[] | null {
  const list = (value ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

/**
 * Builds the CORS headers for a request. Requests without an Origin (curl,
 * server-to-server) get no CORS headers and are always allowed.
 */
function corsFor(origin: string | null, allowedOriginList: string[] | null): Cors {
  const headers = new Headers();
  if (!origin) return { headers, allowed: true };

  if (!allowedOriginList) {
    headers.set("access-control-allow-origin", "*");
  } else if (allowedOriginList.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  } else {
    return { headers, allowed: false };
  }

  headers.set("access-control-allow-methods", METHODS);
  headers.set("access-control-max-age", "86400");
  headers.set("access-control-expose-headers", "*");
  return { headers, allowed: true };
}

function preflightHeaders(cors: Cors, requestHeaders: Headers): Headers {
  const headers = new Headers(cors.headers);
  const requested = requestHeaders.get("access-control-request-headers");
  headers.set("access-control-allow-headers", requested?.trim() || DEFAULT_ALLOWED_HEADERS);
  return headers;
}

function json(payload: unknown, status: number, headers: Headers): Response {
  const body = JSON.stringify(payload);
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  return new Response(body, { status, headers: responseHeaders });
}

function errorJson(status: number, message: string, headers: Headers): Response {
  return json({ error: { message, type: "proxy_error" } }, status, headers);
}

/** Extracts the credential from `Authorization: Bearer …` (or a bare value). */
function bearer(header: string | null): string | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  return value.replace(/^Bearer\s+/i, "").trim() || undefined;
}

function upstreamBase(env: Env): URL {
  const configured = env.UPSTREAM_ORIGIN?.trim() || DEFAULT_UPSTREAM;
  return new URL(configured.replace(/\/+$/, ""));
}

/** `/v1` is optional on the proxy so either base URL style works. */
function apiPath(pathname: string): string {
  if (pathname === "/v1") return "/v1";
  return pathname.startsWith("/v1/") ? pathname : `/v1${pathname}`;
}

function joinPath(basePath: string, path: string): string {
  return `${basePath.replace(/\/+$/, "")}${path}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsFor(request.headers.get("Origin"), allowedOrigins(env.ALLOWED_ORIGINS));

    if (request.method === "OPTIONS") {
      if (!cors.allowed) {
        return errorJson(403, "Origin is not allowed by this proxy.", cors.headers);
      }
      return new Response(null, {
        status: 204,
        headers: preflightHeaders(cors, request.headers),
      });
    }

    if (!cors.allowed) {
      return errorJson(403, "Origin is not allowed by this proxy.", cors.headers);
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      const base = upstreamBase(env);
      return json(
        {
          ok: true,
          service: "opencode-go-proxy",
          upstream: joinPath(base.pathname, "/v1"),
          auth: env.OPENCODE_API_KEY ? "worker-key" : "client-key",
        },
        200,
        cors.headers,
      );
    }

    if (!["GET", "POST"].includes(request.method)) {
      return errorJson(405, `Method ${request.method} is not supported.`, cors.headers);
    }

    const clientKey = bearer(request.headers.get("Authorization"));
    const workerKey = env.OPENCODE_API_KEY?.trim();

    if (env.PROXY_TOKEN) {
      if (clientKey !== env.PROXY_TOKEN) {
        return errorJson(401, "Proxy token missing or invalid.", cors.headers);
      }
      if (!workerKey) {
        return errorJson(
          500,
          "PROXY_TOKEN requires OPENCODE_API_KEY to be set on the Worker.",
          cors.headers,
        );
      }
    }

    const upstreamKey = workerKey || clientKey;
    if (!upstreamKey) {
      return errorJson(
        401,
        "No OpenCode key. Send it as a Bearer token, or set OPENCODE_API_KEY on the Worker.",
        cors.headers,
      );
    }

    const base = upstreamBase(env);
    const target = new URL(base.origin);
    target.pathname = joinPath(base.pathname, apiPath(url.pathname));
    target.search = url.search;

    const headers = new Headers(request.headers);
    for (const name of REQUEST_HOP_BY_HOP) headers.delete(name);
    headers.set("authorization", `Bearer ${upstreamKey}`);
    // Go rejects requests without a session id; reuse the client's so routing
    // and caching stay per-conversation.
    if (!headers.has("x-opencode-session")) {
      headers.set("x-opencode-session", crypto.randomUUID());
    }

    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers,
        body: request.method === "GET" ? undefined : request.body,
        redirect: "manual",
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return errorJson(502, `Upstream request failed: ${detail}`, cors.headers);
    }

    const responseHeaders = new Headers(upstream.headers);
    for (const name of RESPONSE_HOP_BY_HOP) responseHeaders.delete(name);
    cors.headers.forEach((value, name) => responseHeaders.set(name, value));

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  },
} satisfies ExportedHandler<Env>;
