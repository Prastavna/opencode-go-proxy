import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const ORIGIN = "https://app.example";

function call(path: string, init: RequestInit = {}, env: Env = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", ORIGIN);
  const request = new Request(`https://proxy.example${path}`, { ...init, headers });
  return worker.fetch(request, env);
}

function stubUpstream(response = new Response('{"data":[]}', { status: 200 })) {
  const spy = vi.fn<typeof fetch>(async () => response);
  vi.stubGlobal("fetch", spy);
  return spy;
}

async function bodyText(init: RequestInit | undefined): Promise<string> {
  const body = init?.body;
  if (!body) return "";
  if (typeof body === "string") return body;
  return new Response(body).text();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CORS", () => {
  it("answers preflights without calling upstream", async () => {
    const spy = stubUpstream();
    const response = await call(
      "/v1/chat/completions",
      {
        method: "OPTIONS",
        headers: { "access-control-request-headers": "authorization, content-type" },
      },
      { ALLOWED_ORIGINS: ORIGIN },
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "authorization, content-type",
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it("allows any origin by default", async () => {
    stubUpstream();
    const response = await call("/health");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rejects origins outside ALLOWED_ORIGINS", async () => {
    const spy = stubUpstream();
    const response = await call(
      "/health",
      {},
      { ALLOWED_ORIGINS: "https://other.example" },
    );

    expect(response.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("echoes an allowed origin", async () => {
    stubUpstream();
    const response = await call(
      "/health",
      {},
      { ALLOWED_ORIGINS: `https://other.example, ${ORIGIN}` },
    );
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("vary")).toBe("Origin");
  });
});

describe("forwarding", () => {
  it("forwards chat completions to the Go lane with auth and session", async () => {
    const upstream = new Response('{"choices":[]}', {
      status: 200,
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    const spy = stubUpstream(upstream);

    const response = await call(
      "/v1/chat/completions?trace=1",
      {
        method: "POST",
        headers: {
          authorization: "Bearer sk-test",
          "content-type": "application/json",
          "x-opencode-session": "chat-9",
        },
        body: '{"model":"glm-5.3"}',
      },
      { ALLOWED_ORIGINS: ORIGIN },
    );

    expect(spy).toHaveBeenCalledTimes(1);
    const [target, init] = spy.mock.calls[0]!;
    expect(String(target)).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions?trace=1",
    );

    const forwarded = new Headers(init?.headers);
    expect(forwarded.get("authorization")).toBe("Bearer sk-test");
    expect(forwarded.get("x-opencode-session")).toBe("chat-9");
    expect(await bodyText(init)).toBe('{"model":"glm-5.3"}');

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("content-encoding")).toBeNull();
  });

  it("accepts paths without the /v1 prefix", async () => {
    const spy = stubUpstream();
    await call("/models", { headers: { authorization: "Bearer sk-test" } });

    const [target] = spy.mock.calls[0]!;
    expect(String(target)).toBe("https://opencode.ai/inference/go/openai/v1/models");
  });

  it("adds a session id when the client sends none", async () => {
    const spy = stubUpstream();
    await call("/v1/models", { headers: { authorization: "Bearer sk-test" } });

    const [, init] = spy.mock.calls[0]!;
    const session = new Headers(init?.headers).get("x-opencode-session");
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("honours UPSTREAM_ORIGIN for the Models lane", async () => {
    const spy = stubUpstream();
    await call(
      "/v1/chat/completions",
      { method: "POST", headers: { authorization: "Bearer sk-test" }, body: "{}" },
      { UPSTREAM_ORIGIN: "https://opencode.ai/inference/openai/" },
    );

    const [target] = spy.mock.calls[0]!;
    expect(String(target)).toBe("https://opencode.ai/inference/openai/v1/chat/completions");
  });

  it("returns 405 for other methods", async () => {
    const spy = stubUpstream();
    const response = await call("/v1/models", {
      method: "DELETE",
      headers: { authorization: "Bearer sk-test" },
    });

    expect(response.status).toBe(405);
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns 502 when upstream throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        throw new Error("boom");
      }),
    );

    const response = await call("/v1/models", { headers: { authorization: "Bearer sk-test" } });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("boom");
  });
});

describe("credentials", () => {
  it("requires a key", async () => {
    const spy = stubUpstream();
    const response = await call("/v1/models");

    expect(response.status).toBe(401);
    expect(await response.text()).toContain("No OpenCode key");
    expect(spy).not.toHaveBeenCalled();
  });

  it("uses OPENCODE_API_KEY instead of the client's key", async () => {
    const spy = stubUpstream();
    await call(
      "/v1/models",
      { headers: { authorization: "Bearer sk-client" } },
      { OPENCODE_API_KEY: "sk-worker" },
    );

    const [, init] = spy.mock.calls[0]!;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-worker");
  });

  it("enforces PROXY_TOKEN when worker key is set", async () => {
    const env: Env = { OPENCODE_API_KEY: "sk-worker", PROXY_TOKEN: "proxy-secret" };
    const spy = stubUpstream();

    const denied = await call("/v1/models", { headers: { authorization: "Bearer wrong" } }, env);
    expect(denied.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();

    const allowed = await call(
      "/v1/models",
      { headers: { authorization: "Bearer proxy-secret" } },
      env,
    );
    expect(allowed.status).toBe(200);

    const [, init] = spy.mock.calls[0]!;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-worker");
  });

  it("reports a misconfigured PROXY_TOKEN", async () => {
    const response = await call(
      "/v1/models",
      { headers: { authorization: "Bearer proxy-secret" } },
      { PROXY_TOKEN: "proxy-secret" },
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("OPENCODE_API_KEY");
  });
});

describe("health", () => {
  it("describes the proxy", async () => {
    const response = await call("/");
    const data = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.upstream).toBe("/inference/go/openai/v1");
    expect(data.auth).toBe("client-key");
  });

  it("reports worker-key auth", async () => {
    const response = await call("/health", {}, { OPENCODE_API_KEY: "sk-worker" });
    const data = (await response.json()) as Record<string, unknown>;
    expect(data.auth).toBe("worker-key");
  });
});
