# BeeCodeAI Server

Canonical center server for the multi-Computer architecture. It owns Task/Event/Session desired state and metadata; Runtime, Git/workdir, resource snapshots and Message bodies stay on the target Daemon. Transient APIs validate center relationships and then perform one direct Daemon call without cache, Command, retry queue or fallback.

## Development and verification

Node.js 24 is required.

```bash
npm ci
npm run db:check
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm start
```

Health RPC: `POST /api/server/health`. The default development listener is `0.0.0.0:9630`; the default development database is `data/beecodeai-server-dev.db`.

## Configuration

All duration values are integer milliseconds. Invalid, negative, or (where required) zero values fail startup rather than silently falling back.

| Variable | Default | Meaning |
|---|---:|---|
| `BEECODEAI_SERVER_PUBLIC_URL` | derived listener URL | external URL used by App and execution context |
| `BEECODEAI_SERVER_INTERNAL_URL` | public URL | Tailscale/MagicDNS URL embedded in Computer install commands for Daemon access |
| `BEECODEAI_SERVER_HOST` / `BEECODEAI_SERVER_PORT` | `0.0.0.0` / `9630` | HTTP listener |
| `BEECODEAI_SERVER_DB_PATH` | environment-specific local path | canonical SQLite database |
| `BEECODEAI_SERVER_ATTACHMENT_DIR` | beside DB | center attachment bytes |
| `BEECODEAI_SERVER_DAEMON_TIMEOUT_MS` | `5000` | single direct Daemon request deadline |
| `BEECODEAI_SERVER_SCHEDULER_INTERVAL_MS` | `30000` | recurring/follow-up scan |
| `BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS` | `900000` | inactivity window |
| `BEECODEAI_SERVER_CLEANER_INTERVAL_MS` | `60000` | expired Task scan |
| `BEECODEAI_SERVER_TASK_TTL_MS` | `0` | closed Task Daemon-materialization cleanup delay; zero disables cleaner |

V1 permits one active Server process. SQLite and Attachment paths require persistent storage and must never be shared with a Daemon database or Message/workdir tree. Shutdown on SIGTERM/SIGINT stops new scheduler/cleaner ticks, drains in-flight work, closes WebSocket/HTTP, then closes SQLite.

## Container

Build from the repository root:

```bash
docker build -f server/Dockerfile -t beecodeai-server .
docker run --rm -p 9630:9630 --env-file server/.env.example \
  -v beecodeai-server-data:/var/lib/beecodeai-server beecodeai-server
```

The image contains only Server production dependencies and compiled `dist/`; it does not copy Daemon, Webapp, tests, or credentials.
