# Fixtures

`rate-limit-event.jsonl` is the `rate_limit_event` line of a real `claude -p` stream, captured
2026-12-12T13:58Z on the host (WSL2) with Claude Code 2.1.346, signed in only through
`CLAUDE_CODE_OAUTH_TOKEN` (the token loop runs use; `apiKeySource: "none"`), in an empty directory:

    claude -p "Reply with the single word: ok" --output-format stream-json --verbose --max-turns 1

The stream was five lines — `system/ui_status`, `system/init`, `assistant`, `rate_limit_event`,
`result/success` — and carried one `rate_limit_event`, after the assistant message. `utilization` is
a 0–1 fraction, `resetsAt` epoch seconds, `written_at` the ISO observation time.
