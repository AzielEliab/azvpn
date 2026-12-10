---
name: AZVPN
description: >-
  Standalone HTTP/WS lab concentrator with optional Node TLS terminate
  and in-process onion circuits. HTTPS REAL only when TLS terminates.
  Author Aziel Eliab.
---

# AZVPN

HTTP/WS lab + onion peel are REAL. HTTPS is REAL only when this process
terminates TLS. ACME, kernel VPN, and public Tor stay SLOT.

Author: **Aziel Eliab**. Identity is Aziel Eliab only.
Version: 0.1.0
GitHub: https://github.com/AzielEliab/azvpn

Always send `User-Agent: Mozilla/5.0`.

## Local

```bash
npm install
npx tsx src/cli.ts ui
```

Open http://127.0.0.1:8787/

```bash
npx tsx src/cli.ts health
npx tsx src/cli.ts open --peer alice --mode onion
npx tsx src/cli.ts cert --dir ./lab-tls
npx tsx src/cli.ts ui --tls --tls-cert ./lab-tls/cert.pem --tls-key ./lab-tls/key.pem
```

`ui` binds 127.0.0.1 and brings the path up. The page rotates the circuit. Settings are under Advanced.
People see a short status. Programs add `--json`.
Non-loopback needs `--expose-non-loopback`, `--token`, and `--tls` with a cert and key (`azvpn help advanced`). A `?token=` query is refused.
`--tls` without cert and key fail-closes.

## Download tracker

Source: `workers/download-tracker`. This repository does not deploy it.
Worker name: `azvpn-download-tracker`. It goes live when deployed to Cloudflare.
Download: `https://azvpn-download-tracker.vibelock.workers.dev/download`
Stats: `https://azvpn-download-tracker.vibelock.workers.dev/stats`
Archive: `azvpn-0.1.0.tar.gz` (package.json version). Counts are per
owner, repo, branch, and fork. `/v1` and `/mcp` do not increment.

## Catalog (neighbor, not this repo)

- Pull: `https://aziel-runtime.vibelock.workers.dev/v1/pull/azvpn`
- Invoke prefix: `https://aziel-runtime.vibelock.workers.dev/p/azvpn`
- FragGate: `{ "slug": "azvpn", "op": "health" }`

Catalog kind `https_ws` is the Worker name. This process is HTTP/WS lab unless
it terminates TLS.

## Live ops

health, skill, doctor, limitation, describe, open, status, list, close, send, recv, pull, peers, attach, circuit

## SLOT (refuse)

acme, wireguard, openvpn, l3_exit, tun, tap, socks, tor, origin_hiding

Lumen stays private. This skill is public AZVPN only.
