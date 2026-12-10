# macOS Deployment Checklist

This guide covers the simplest reliable macOS setup for the review bot using:

- `pm2` to keep the Node.js app alive
- `cloudflared` to expose the webhook over HTTPS
- a dedicated GitHub machine user for review publishing

This setup is suitable for personal use, staging, and light production use. It is less robust than a Linux server because a Mac can sleep, log out, or be interrupted by OS updates.

## Recommended Topology

- macOS machine that stays online
- Node.js 22 + pnpm
- Codex CLI installed and logged in under the same macOS user that runs PM2
- app listening on `127.0.0.1:43191`
- `cloudflared` exposing `https://bot.example.com` to `http://127.0.0.1:43191`
- repository or organization webhook set to `https://bot.example.com/github/webhooks`

## Before You Start

Make sure you have:

- a Mac that can stay awake and connected
- a domain managed by Cloudflare
- a Cloudflare account with Tunnel access
- an OpenAI account that can use Codex CLI
- a dedicated GitHub account that will act as the reviewer bot
- a token for that account
- this repository cloned locally

## 1. Install Node.js, pnpm, PM2, and Codex CLI

```bash
brew install node
corepack enable
corepack prepare pnpm@10.28.1 --activate
npm install -g pm2 @openai/codex
```

Verify:

```bash
node -v
pnpm -v
pm2 -v
codex --version
```

## 2. Clone and Build the App

```bash
git clone <YOUR_REPO_URL> ~/tx10-bot-gh-review
cd ~/tx10-bot-gh-review
pnpm install --frozen-lockfile
pnpm build
pnpm validate
```

## 3. Log In to Codex CLI

```bash
codex login --device-auth
codex login status
```

Or:

```bash
export OPENAI_API_KEY="<YOUR_OPENAI_API_KEY>"
printenv OPENAI_API_KEY | codex login --with-api-key
codex login status
```

## 4. Create the Runtime Environment File

Create `~/tx10-bot-gh-review/.env`:

```bash
cat > ~/tx10-bot-gh-review/.env <<'EOF'
PORT=43191
LOG_LEVEL=info
CODEX_BIN=codex
GITHUB_TOKEN=ghp_replace_me
GITHUB_BOT_LOGIN=review-bot
GITHUB_WEBHOOK_SECRET=replace-with-random-secret
EOF
```

Notes:

- `GITHUB_TOKEN` belongs to the machine user.
- `GITHUB_BOT_LOGIN` must exactly match the reviewer account login.
- `GITHUB_WEBHOOK_SECRET` must match the repository or organization webhook secret.

## 5. Smoke Test the App Locally

```bash
cd ~/tx10-bot-gh-review
set -a
source .env
set +a
node dist/src/http/index.js
```

In another shell:

```bash
curl http://127.0.0.1:43191/healthz
```

Expected:

```json
{"status":"ok"}
```

## 6. Run the App with PM2

```bash
cd ~/tx10-bot-gh-review
set -a
source .env
set +a
pm2 start dist/src/http/index.js --name gh-review-bot --interpreter node --update-env
pm2 save
pm2 status
pm2 logs gh-review-bot
```

If you later change `.env`, source it again and restart:

```bash
set -a
source .env
set +a
pm2 restart gh-review-bot --update-env
```

### Updating an Existing PM2 Process

Use the existing process name (for example `gh-bot-review`), not a second `pm2 start`. Check `pm2 show gh-bot-review` for its `exec cwd`; updates must be applied and built in that checkout, which may differ from your development checkout.

After the reviewed changes are present in that runtime checkout:

```bash
cd /path/to/the/runtime/checkout
pnpm install --frozen-lockfile
pnpm validate
pnpm build
# Wait for active reviews to finish before restarting: the queue is in memory.
pm2 restart gh-bot-review
curl --fail http://127.0.0.1:43191/healthz
pm2 logs gh-bot-review --lines 50 --nostream
```

A code-only restart preserves the existing PM2 environment. If environment variables changed, source `.env` and use `--update-env`. Cloudflare Tunnel does not need to be restarted for these code updates. After deployment, manually request one real PR review to verify GitHub access and Codex authentication; `/healthz` alone only proves HTTP availability.

### Switching an Existing PM2 Process to Pi CLI

If your macOS host already has Pi CLI `>= 1.1.0` configured (for example `/opt/homebrew/bin/pi` with `~/.pi/agent/settings.json`, `~/.pi/agent/models.json`, and your installed extensions):

1. Verify Pi CLI version (`>= 1.1.0`) and default model under the same macOS user that runs PM2:

   ```bash
   pi --version
   pi --list-models
   ```

2. Build, run the real-Pi smoke test (`pnpm smoke:pi` verifies `pi --version >= 1.1.0`, `agent_settled.aborted`, diff inspection, and JSON output end-to-end), and restart PM2 with `--update-env`:

   ```bash
   cd /path/to/the/runtime/checkout
   pnpm install --frozen-lockfile
   pnpm validate
   pnpm build
   pnpm smoke:pi
   REVIEW_RUNNER=pi pm2 restart gh-bot-review --update-env
   pm2 save
   curl --fail http://127.0.0.1:43191/healthz
   pm2 logs gh-bot-review --lines 50 --nostream
   ```

Notes:

- Set `PI_BIN`, `PI_TIMEOUT_MS`, or `PI_AGENT_DIR` only if you need non-default values (relative paths are resolved against the service startup directory, never the PR checkout). The adapter uses Pi's configured default model and user-installed extensions automatically.
- Pi keeps `bash` enabled without an OS-level sandbox. This PM2 setup is intended for trusted/internal repositories; for untrusted external PRs, do not store `.env` secrets readable by the Pi OS user and run Pi inside a dedicated OS account or container.

## 7. Configure PM2 Startup on macOS

```bash
pm2 startup
pm2 save
```

After a reboot, confirm:

```bash
pm2 status
```

## 8. Install and Configure Cloudflare Tunnel

```bash
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create gh-review-bot
```

Create `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: /Users/<YOUR_MAC_USER>/.cloudflared/<TUNNEL_UUID>.json

ingress:
  - hostname: bot.example.com
    service: http://127.0.0.1:43191
  - service: http_status:404
```

Then:

```bash
cloudflared tunnel ingress validate
cloudflared tunnel route dns gh-review-bot bot.example.com
sudo cloudflared service install
sudo launchctl start com.cloudflare.cloudflared
```

## 9. Configure the GitHub Side

1. Add the machine user to the repository or organization with review access.
2. Create a repository or organization webhook to `https://bot.example.com/github/webhooks`.
3. Enable the `Pull requests` event.
4. Set the webhook secret to the same value as `GITHUB_WEBHOOK_SECRET`.

Behavior notes:

- The bot uses one global FIFO queue across all repositories handled by this process.
- The bot reviews only on `review_requested` for the configured bot login.
- `synchronize` events are ignored and never auto-trigger review.
- A new manual `review_requested` after a prior successful review runs fast re-review mode.
- Removing the bot as a reviewer issues a best-effort cancellation request for the current in-flight run.
- With approved lock enabled, requests for the same approved head SHA are ignored with reason `approved_before`; a new head SHA can be reviewed after another manual request.

## Troubleshooting

### Tunnel is healthy but GitHub cannot deliver the webhook

- Confirm the hostname exactly matches `/github/webhooks`.
- Confirm the webhook secret matches `GITHUB_WEBHOOK_SECRET`.
- Do not protect the webhook route with an interactive auth layer.

### The bot never comments after being requested

- Confirm `GITHUB_BOT_LOGIN` matches the reviewer login in GitHub.
- Confirm the machine user token still has enough permissions to read pull requests and create reviews.
