# AZVPN download tracker

Worker name: `azvpn-download-tracker`.

This source is the landing and counted download. Tests and pull requests do not deploy it. It goes live when it is deployed to Cloudflare.

Expected route after that deploy: `https://azvpn-download-tracker.vibelock.workers.dev/`

Counted download: `https://azvpn-download-tracker.vibelock.workers.dev/download`

Stats: `https://azvpn-download-tracker.vibelock.workers.dev/stats`

`GET /download` returns `public/azvpn-0.1.0.tar.gz` with HTTP 200 (`Content-Type: application/gzip`, `Content-Disposition: attachment`). The archive is the repository tree at package.json version **0.1.0**. GitHub Releases has no asset. Do not invent another version.

## Count

KV binding `DOWNLOADS`. The checked-in id `ebc6d0137f804cb184d1751ebf1f2510` is the live `AZVPN_DOWNLOADS` namespace. Forks that self-host should create their own KV namespace. Do not reuse another product's namespace.

Key layout: `azvpn|owner|repo|branch|fork`.

`GET /` counts a page view. `GET /download` counts a download. Totals on `GET /count` and `GET /stats` sum every branch and fork. `POST /event` records a fork or branch when the caller sends `{owner,repo,branch,fork}`.

`/v1`, `/mcp`, and `/v1/mesh/*` do not increment. GET never enables mesh. FragGate stays the executable door: `/v1/fraggate/*` and `/v1/mesh/*` proxy to aziel-runtime. This Worker does not open lab circuits.

## Local

```bash
cd workers/download-tracker
npm install
npx wrangler dev
```

Open the printed local URL. `GET /download` serves the archive from `public/`.

Rebuild the archive from the repository root:

```bash
node workers/download-tracker/scripts/pack-archive.mjs
```

Author: Aziel Eliab. Apache-2.0.
