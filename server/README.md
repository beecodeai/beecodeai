# BeeCodeAI Server

Canonical center server for the multi-Computer architecture. This package owns center data and exposes only protocols implemented by the current BPR. It cannot start Runtime processes, access Git workdirs, manage cgroups, or store Session Message bodies.

## Development

```bash
npm ci
npm test
npm run typecheck
npm run lint
npm run build
npm start
```

Default development endpoint: `http://0.0.0.0:9630`. Health RPC: `POST /api/server/health`.

The database is `data/beecodeai-server-dev.db` by default. Override it with `BEECODEAI_SERVER_DB_PATH`; deployment identities use `BEECODEAI_SERVER_ENV` and never share Daemon database paths.
