/**
 * Bun entrypoint: the same handler as the Worker, served from a plain HTTP
 * server so the proxy can run on a VPS or any container host.
 *
 *   bun src/server.ts
 *
 * Configuration comes from the environment, matching the Worker variables.
 */

import handler, { type Env } from "./index";

function readEnv(): Env {
  const pick = (name: string): string | undefined => {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
  };

  return {
    OPENCODE_API_KEY: pick("OPENCODE_API_KEY"),
    PROXY_TOKEN: pick("PROXY_TOKEN"),
    ALLOWED_ORIGINS: pick("ALLOWED_ORIGINS"),
    UPSTREAM_ORIGIN: pick("UPSTREAM_ORIGIN"),
  };
}

const env = readEnv();
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? "0.0.0.0";

const server = Bun.serve({
  port,
  hostname,
  fetch: (request) => handler.fetch(request, env),
});

console.log(
  `opencode-go-proxy listening on http://${server.hostname}:${server.port} ` +
    `(auth: ${env.OPENCODE_API_KEY ? "worker-key" : "client-key"})`,
);

if (env.OPENCODE_API_KEY && !env.PROXY_TOKEN) {
  console.warn(
    "warning: OPENCODE_API_KEY is set without PROXY_TOKEN, so any caller can spend " +
      "your credits. Set PROXY_TOKEN before exposing this publicly.",
  );
}
