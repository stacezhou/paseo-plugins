# paseo-issue-hub

Centralized Linear-like Issue tracker & multi-host execution monitoring hub for Paseo daemons.

## Quick Start (Node 22.18+ / 24+)

```bash
cd paseo-issue-hub
npm install
PASEO_ISSUE_HUB_PASSWORD="your-strong-password" DATA_DIR="./data" PORT=8787 npm start
```

## Reverse Proxy (HTTPS + WSS)

Use [Caddyfile.example](./Caddyfile.example) with Caddy so TLS certificates and WebSocket upgrades work automatically:

```caddyfile
issues.yourdomain.com {
    reverse_proxy 127.0.0.1:8787
}
```

## Docker

Build from the repository root:

```bash
docker build -f paseo-issue-hub/Dockerfile -t paseo-issue-hub .
docker run -d --name paseo-issue-hub \
  -p 127.0.0.1:8787:8787 \
  -e PASEO_ISSUE_HUB_PASSWORD="your-strong-password" \
  -v paseo-issue-hub-data:/data \
  paseo-issue-hub
```

## Standalone Web UI

Open `https://issues.yourdomain.com/` (or `http://localhost:8787/` locally) directly in any desktop or mobile browser and sign in with `PASEO_ISSUE_HUB_PASSWORD`.
It mirrors the `paseo-issue` plugin UI with real-time `WSS` updates (`client.snapshot` + `client.delta`), Inbox, hierarchical Issue tree, Issue detail editing, Key Results, live host/session telemetry, background jobs, and Timeline comments.

## Endpoints

- `GET /` — Standalone Web UI (`index.html`, `/web/styles.css`, `/web/app.js`)
- `GET /health` — Unauthenticated liveness & host count check
- `GET /api/ping` — Authenticated connection test (`Authorization: Bearer <password>`)
- `POST /api/rpc/:method` — Authenticated RPC endpoints matching `paseo-issue/shared/contracts.ts`
- `WS /ws/host` — Persistent bidirectional channel for Paseo daemons (first-frame `host.auth`)
- `WS /ws/client` — Real-time snapshot & delta subscription for frontend clients (first-frame `client.auth`)
