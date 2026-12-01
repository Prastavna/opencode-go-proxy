# opencode-go-proxy

A CORS proxy for [OpenCode Go](https://opencode.ai/console/go). The hosted API
sends no CORS headers, so browsers cannot call it directly; this forwards
`/v1/*` from your own origin and can keep the OpenCode key server-side. It runs
on Cloudflare Workers, or anywhere Bun does.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Prastavna/opencode-go-proxy)

## Deploy

Cloudflare Workers:

```bash
pnpm install
pnpm wrangler login
pnpm deploy
```

Wrangler prints the URL, e.g. `https://opencode-go-proxy.<subdomain>.workers.dev`.
The API base URL is that plus `/v1`.

A VPS, with Bun or Docker:

```bash
pnpm start                                    # bun src/server.ts, port 8787

docker build -t opencode-go-proxy .
docker run -d --restart unless-stopped -p 127.0.0.1:8787:8787 \
  --env-file .env --read-only --cap-drop ALL opencode-go-proxy
```

The image is Alpine plus the Bun runtime (~115 MB), runs as non-root and writes
nothing. Put it behind Caddy or nginx for TLS, with response buffering off so
SSE chat completions stream.

## Use it

Point the **OpenCode Go** provider's base URL at `https://<your-host>/v1`, then
pick a credential mode:

| Mode | Set on the proxy | Paste in the app |
| --- | --- | --- |
| Pass-through | nothing | your real OpenCode key |
| Worker key, open | `OPENCODE_API_KEY` | anything non-empty |
| Worker key, locked | `OPENCODE_API_KEY` + `PROXY_TOKEN` | the proxy token |

```bash
pnpm wrangler secret put OPENCODE_API_KEY   # sk-…
pnpm wrangler secret put PROXY_TOKEN        # any long random string
```

Locked mode swaps the token for the real key, so the key never reaches the
browser. **Never expose the open mode publicly** — anyone who finds it can spend
your credits.

## Configuration

| Variable | Kind | Default | Purpose |
| --- | --- | --- | --- |
| `OPENCODE_API_KEY` | secret | – | Use this key upstream, ignoring the client's. |
| `PROXY_TOKEN` | secret | – | Require this as the client's Bearer token. Needs `OPENCODE_API_KEY`. |
| `ALLOWED_ORIGINS` | var | any | Comma-separated origin allowlist. |
| `UPSTREAM_ORIGIN` | var | `https://opencode.ai/inference/go/openai` | Upstream root without `/v1`. Use `https://opencode.ai/inference/openai` for pay-as-you-go Models. |

`ALLOWED_ORIGINS` is a convenience, not authentication: non-browser clients can
forge `Origin`. Set it in `wrangler.jsonc` under `vars`, or in `.env` for Bun.

## Routes

- `OPTIONS *` — CORS preflight.
- `GET|POST /v1/*` — forwarded as-is; the `/v1` prefix is optional.
- `GET /` or `/health` — JSON status, including the active auth mode.

Responses stream straight through. Hop-by-hop and encoding headers are stripped,
`Authorization` is replaced, and `x-opencode-session` is generated when the client
sends none (Go requires it).

## Develop

```bash
cp .dev.vars.example .dev.vars   # fill in what you need
pnpm dev                         # wrangler dev on :8787
curl -s http://127.0.0.1:8787/health

pnpm test                        # vitest
pnpm typecheck                   # Worker + Bun entrypoint
```

Request and response bodies are never logged.
