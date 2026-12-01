# opencode-go-proxy

A small Cloudflare Worker that makes [OpenCode Go](https://opencode.ai/console/go)
usable from a browser. It forwards `/v1/*` to the hosted OpenAI-compatible API,
answers CORS preflights, and can keep the OpenCode key on the server.

The hosted API (`https://opencode.ai/inference/go/openai/v1`) sends no CORS
headers, so browser clients fail preflight. Moving the request through a Worker
on your own origin fixes that without a backend.

## Deploy

```bash
pnpm install
pnpm wrangler login
pnpm deploy
```

Wrangler prints the Worker URL, for example
`https://opencode-go-proxy.<your-subdomain>.workers.dev`. The API base URL is
that plus `/v1`.

## Point the app at it

Use the **OpenCode Go** provider preset and change **Base URL** to:

```
https://opencode-go-proxy.<your-subdomain>.workers.dev/v1
```

Then pick a credential mode:

| Mode | Worker configuration | Key you paste in the app |
| --- | --- | --- |
| Pass-through | none | Your real OpenCode API key |
| Worker key, open | secret `OPENCODE_API_KEY` | Anything non-empty |
| Worker key, locked | secrets `OPENCODE_API_KEY` + `PROXY_TOKEN` | `PROXY_TOKEN` |

```bash
pnpm wrangler secret put OPENCODE_API_KEY   # sk-…
pnpm wrangler secret put PROXY_TOKEN        # optional gate, any long random string
```

In the locked mode the app sends the proxy token and the Worker swaps it for the
real key, so the OpenCode key never reaches the browser. **Do not use the open
mode on a public URL** — anyone who finds it can spend your credits.

`ALLOWED_ORIGINS` narrows which sites may call the proxy:

```jsonc
// wrangler.jsonc
"vars": {
  "ALLOWED_ORIGINS": "http://localhost:5173,https://your-app.example"
}
```

Unset allows any origin. This is convenience, not authentication: non-browser
clients can forge `Origin`.

## Configuration

| Variable | Kind | Default | Purpose |
| --- | --- | --- | --- |
| `OPENCODE_API_KEY` | secret | – | Use this key upstream and ignore the client's. |
| `PROXY_TOKEN` | secret | – | Require this as the client's Bearer token. Needs `OPENCODE_API_KEY`. |
| `ALLOWED_ORIGINS` | var | any | Comma-separated origin allowlist. |
| `UPSTREAM_ORIGIN` | var | `https://opencode.ai/inference/go/openai` | Upstream root without `/v1`. Set `https://opencode.ai/inference/openai` to proxy pay-as-you-go Models instead of Go. |

## Routes

- `OPTIONS *` — CORS preflight.
- `GET|POST /v1/*` — forwarded as-is. The `/v1` prefix is optional, so
  `/chat/completions` also works.
- `GET /` or `GET /health` — JSON status, including which auth mode is active.

Responses stream straight through, so SSE chat completions work. Hop-by-hop and
encoding headers are stripped; `Authorization` is replaced, and an
`x-opencode-session` is generated when the client does not send one (Go requires
it).

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in what you need
pnpm dev
curl -s http://127.0.0.1:8787/health
curl -s http://127.0.0.1:8787/v1/models -H "Authorization: Bearer $OPENCODE_API_KEY"
```

## Checks

```bash
pnpm typecheck
pnpm test
```

## Notes

- The Worker does not log request or response bodies.
- Requests and responses are capped by Cloudflare's Worker size limits, which is
  far above anything a chat completion needs.
- Any OpenAI-compatible endpoint works via `UPSTREAM_ORIGIN`, including a
  self-hosted OpenCode.
