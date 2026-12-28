# Deployment

The production site runs on one server with Docker Compose. A fork can run the `app` service alone.

```
Cloudflare ── tunnel ── Caddy ── app
                    └── Plausible (analytics, on its own network)
```

No port is published: the tunnel connects out to Cloudflare, which does HTTPS and the firewall. Containers run without
Linux capabilities beyond what they need, and the app's filesystem is read-only except for its data.

## Configuration

Copy `.env.example` to `.env` next to `docker-compose.yml`. `docker-compose.yml` passes to the app only the variables it
needs.

| Variable | Needed for |
|---|---|
| `SOLANA_RPC` | Everything. A mainnet RPC URL; it stays on the server |
| `SOLANA_RPC_FALLBACK` | Used when the main RPC fails; the public one if empty |
| `JUPITER_API_KEY`, `NYSA_FEE_BPS`, `SWAP_*` | [Swaps](swaps-and-loops.md#when-swaps-are-on) |
| `LOOP_*`, `NYSA_LOOP_RISK_*`, `<TOKEN>_APY` | [Loops](swaps-and-loops.md#when-loops-are-on) |
| `DOMAIN`, `TUNNEL_TOKEN` | Caddy and the Cloudflare tunnel |
| `PLAUSIBLE_*` | Analytics |

Changing a value needs `docker compose up -d`, not a new build. None of these may ever reach the browser: the only public
identifiers are in `shared/config.ts`.

The `sentry` volume is shared with [Sentry](https://github.com/Nysa-Finance/sentry), which writes there the status shown
on `/sentry`. Without Sentry the page says the status is unavailable.

## Releases

Every push to `main` runs `.github/workflows/deploy.yml`, which asks the server to run `scripts/deploy.sh`. The SSH key it
uses can run only that script.

The script builds the new image, tests included, while the old container serves: if the build fails, the running version
stays up. Then it swaps them without errors for visitors:

- Caddy holds and retries requests for up to 20 seconds (`lb_try_duration`);
- the new backend listens only once it has the market and the sanctions list;
- the old one closes its market streams, finishes requests in flight and exits within 8 seconds.

Updating the tunnel or Caddy still drops connections for a few seconds. To go back, revert the commit on `main`.

Docker images are pinned by digest and GitHub Actions by commit. Dependabot proposes updates as pull requests; major
versions of Node, the databases and Plausible are left out because they need a planned upgrade.

## Data

The `data` volume (`DATA_DIR`) holds Farm Points, the APY history, the market index, the sanctions list and the error log.
Only the points can't be rebuilt.

### Farm Points backup

`.github/workflows/points-backup.yml` copies the points to Cloudflare R2 every 6 hours: `farm-points/latest.csv` plus a
dated copy per change. It fails, and GitHub sends an email, if the server is unreachable or the total went down; the last
good copy is kept.

It needs, in the repository settings:

- secrets `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and the variable `R2_BUCKET`, with a token limited to
  Object Read & Write on that bucket;
- secret `VPS_POINTS_SSH_KEY`, a key the server lets run only the read, with this prefix in `authorized_keys`:
  `command="cd <project directory> && docker compose exec -T app cat /data/farm-points/points_state.csv",restrict`.

To restore, copy `latest.csv` to the project directory on the server and run:

```bash
docker compose exec -T app sh -c 'cat > /data/farm-points/points_state.csv' < latest.csv
```

An older copy loses little: the next snapshot credits the whole gap, on the lower of the two balances.
