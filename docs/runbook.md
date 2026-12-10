# Runbook

## Start the Service

```bash
pnpm install
pnpm dev
```

## Health Check

Use:

```bash
curl http://localhost:43191/healthz
```

Expected response:

```json
{"status":"ok"}
```

## Common Failure Modes

### Invalid webhook signature

- Symptom: `401` from `/github/webhooks`
- Check that the repository or organization webhook secret matches `GITHUB_WEBHOOK_SECRET`
- Confirm the webhook request reaches the service unmodified by proxies

### Codex failure comment appears on the PR

- Check that `CODEX_BIN` resolves to a working Codex CLI binary
- If `CODEX_MODEL` is set, check that it is supported by the CLI account. When unset, the service uses the Codex CLI model configuration (normally `~/.codex/config.toml`).
- Run `codex --help` on the host to confirm availability
- Inspect service logs for timeout, non-zero exit warnings, and `codex.completion_gate_failed`
- Check `codex --version` and `codex exec --help`: this runner requires `--json` command-execution and turn-completion events
- Missing completion metadata, `incomplete`/`blocked`, failed shell inspection, output mismatch, or truncated diff output produce neutral comments even when the CLI exits zero
- `Independent Git diff verification failed.` is logged as `codex.completion_gate_failed`; check local Git availability and that the temporary repository and inspection refs are usable
- `Codex diff inspection output was truncated` includes expected/received byte counts in both the gate log reason and the neutral comment. Codex 0.159.3 caps the tested shell capture at approximately 1 MiB; retrying an unchanged diff above that cap will not help. Reduce or split the reviewable diff; per-path/per-chunk evidence support is future work.
- A complete JSONL capture does not prove the model saw the full tool output; the model-visible output has separate truncation limits
- On macOS, mandatory inspection and independent verification use the Git executable resolved by `xcrun --find git`, avoiding `/usr/bin/git` launcher cache writes under the read-only sandbox. The runner sets `tool_output_token_limit=64000` for model history, and the prompt requests at least 64000 output tokens at both the shell and outer `functions.exec` layers. All three layers can truncate independently.
- Output budgets apply to every context read, including skills and discussion. Read one file or bounded section at a time; batch budgets must cover the combined output. Recover truncation by rereading missing required sections. Replace stalled auxiliary searches with focused `git grep` searches on tracked head files or direct reads. Recovered attempts do not make a review incomplete; unavailable required context still does.
- Do not disable the gate to recover approvals. Fix runtime/tool access and make a fresh manual request for transient failures; see the [Review Contract](review-contract.md) for capture-limit failures.
- For non-zero exits, inspect `failureHint`, `stderrTailPreview`, and `stdoutTailPreview` on `codex.failed`
- `failureHint=unsupported_model` means Codex rejected the selected model. Set `CODEX_MODEL` to a supported model or unset it and check the CLI configuration, then rebuild and restart the service before manually requesting review again. Errors may appear in JSON stdout with empty stderr; both streams are checked.
- Confirm `resources/review-skills/` exists in the deployed service and can be copied into the temp workspace

### Pi failure comment appears on the PR

- Confirm `REVIEW_RUNNER=pi`, `PI_BIN` resolves to Pi CLI `>= 1.1.0` (`pi --version`), and `pnpm smoke:pi` passes on the host
- Confirm `pi --list-models` shows the configured default provider and model (from `~/.pi/agent/settings.json` and `~/.pi/agent/models.json`, or `PI_AGENT_DIR`)
- Inspect service logs for `pi.failed` and `pi.completion_gate_failed` (including `failureHint`, `stderrTailPreview`, and `stdoutTailPreview`); an error mentioning `agent_settled without a boolean aborted field` means Pi CLI is older than `1.1.0`
- Pi runs with `--mode json --no-session --no-context-files --no-approve --exclude-tools edit,write` so it uses Pi's default model and user-installed extensions while ignoring untrusted PR-local `.pi/` configs and repo context files; the reference Git diff is captured before Pi starts
- Pi keeps `bash` enabled and does not enforce an OS-level sandbox; `GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, and relative `PATH` entries are stripped from Pi's child environment, and for untrusted PRs you should run under a separate OS user or container without access to service secrets

### No review was published

- Confirm the event was `pull_request` with action `review_requested`
- Confirm `requested_reviewer.login` matched `GITHUB_BOT_LOGIN`
- Confirm the PR includes reviewable file types with patch hunks
- Check whether this delivery run token already has a marker comment or review from a prior run
- Check whether the PR is approved-locked and `REVIEW_APPROVED_LOCK_ENABLED=true` (repeat requests for the same approved head SHA are ignored with reason `approved_before`; new head SHAs are not locked)
- Check whether a later `review_request_removed` canceled the in-flight run before publish

### Inline findings were moved into the summary

- GitHub only accepts review comments on lines present in the diff hunk
- This fallback is expected when Codex points to a line outside the commentable right side of the patch

## Operational Notes

- The MVP stores queue state in memory and persistent dedupe state on the PR itself via HTML comment markers.
- Work is processed through one global FIFO queue across all repos and PRs in this process.
- `synchronize` events are ignored; only explicit `review_requested` starts a run.
- Initial review runs in 2 phases, while re-review runs in 1 fast phase. Diff evidence must come from the current JSON phase, not the metadata phase. A failed completion gate is not a successful review.
- Workspaces are cleaned on success, cancellation, and discussion fetch/persistence failures.
- Codex runs read-only with a restricted environment; GitHub tokens are not retained in workspace remote URLs. Do not treat this as isolation from every readable host file.
- Discussion context is fetched from GitHub per run and stored in `pr-review-comments.md` inside the workspace, with cached snapshots cleaned by TTL.
- A bot `APPROVE` locks only the reviewed head SHA when `REVIEW_APPROVED_LOCK_ENABLED=true`; repeat requests for that SHA are ignored with reason `approved_before`. Push new commits and manually request review to review a new SHA.
- The fallback comment is intentionally neutral and never blocks merging on transient infrastructure failures.
- Non-blocking findings are still published as an `APPROVE` review when the response decision is consistent with the severity policy.

## Reaction Policy

| Review state | PR reaction | Notes |
| --- | --- | --- |
| Review in progress | `eyes` | Set when the bot starts a real review run |
| Published `APPROVE` | `hooray` | Replaces the in-progress reaction |
| Published `REQUEST_CHANGES` | `confused` | Replaces the in-progress reaction |
| Ignored request without review | `laugh` | Applies to ignored actions such as reviewer mismatch, unsupported action, or synchronize when the PR is not already pending review |
| `approved_before` | no-op | Keep the existing emoji unchanged |
| `review_request_removed` | no-op | Cancel only; do not change reaction state |
| Failure | no-op | Leave the current reaction unchanged |

## Logging Guide

Set `LOG_LEVEL=info` for normal debugging and `LOG_LEVEL=debug` when you need deeper step-by-step traces.
Set `LOG_PRETTY=true` to force human-readable timeline logs, or keep `LOG_PRETTY=auto` (default) to enable pretty logs automatically in development terminals.

Main lifecycle logs in order:

1. `Webhook received`
2. `Webhook verified`
3. `Webhook routed`
4. `Review started`
5. `Review idempotency checked`
6. `Review pr_info fetched`
7. `Review workspace prepared`
8. `Review prompts built`
9. `Review Codex step completed` or `Review Codex step failed`
10. `Review publish started`
11. `Review published` or `Review publish fallback`
12. `Review completed`

Use `runKey` to trace one request end-to-end. The format is:

`owner/repo#pullNumber@headSha`

Each log line now also carries structured fields such as:

- `component`
- `event`
- `status`
- `deliveryId`
- `action`
- `owner`, `repo`, `pullNumber`, `headSha`
- `requestedReviewerLogin`
- `reason`
- `runKey`

## Pull Request Action Matrix

| GitHub action | Routed status | Reason | Runtime behavior |
| --- | --- | --- | --- |
| `review_requested` for the bot | `trigger_review` | n/a | Start a review run |
| `review_requested` for another reviewer | `ignored` | `reviewer_mismatch` | Do nothing |
| `synchronize` | `ignored` | `synchronize_ignored` | Do nothing |
| `review_request_removed` for the bot | `cancel_requested` | `cancel_requested` | Best-effort cancel in-flight run |
| Other pull request actions | `ignored` | `unsupported_action` | Do nothing |

## Sample Outcomes

### `review_requested`

- `webhook.routed` with `status=trigger_review`
- `review.started`
- normal review lifecycle until `review.published`

### `synchronize`

- `webhook.routed` with `status=ignored` and `reason=synchronize_ignored`
- No review is queued from this event

### `review_request_removed`

- `webhook.routed` with `status=cancel_requested`
- `review.cancel_requested`
- `review.canceled` if the run stops before publish
- `review.cancel_missed` if the review was already published or there was no in-flight run

If a review fails, check these logs first:

- `review.idempotency_checked`
- `review.codex_failed`
- `codex.completion_gate_failed`
- `review.failed`
- `review.cancel_requested`
- `review.canceled`
