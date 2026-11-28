# Usage Metrics

Adds **Antigravity plan quotas** to Paseo's native Usage panel and adds a unified **session metrics pill + popover** (context window, token totals, cache-hit rate, reasoning tokens, cost, turns/steps, and Antigravity decode speed/TTFT) across **Antigravity**, **Codex**, and **Claude** (including DeepSeek Claude-backed sessions).

## What it adds

### 1. Native Antigravity Usage source
- Appears directly in Paseo's **Usage** modal and at the bottom of Antigravity agents' native Context window popover.
- Reads Gemini and Claude/GPT 5-hour and weekly quota pools by running `agy -p "/quota" --output-format json` on the daemon host—never reads OAuth token files directly.
- Uses an in-memory stale-while-revalidate cache so opening the Usage panel is instant.

### 2. Unified per-session metrics pill & popover (Antigravity, Codex, Claude)
- Appears beside the composer across **Antigravity**, **Codex**, and **Claude** (plus Claude-backed DeepSeek) sessions so all three providers share one consistent detailed view.
- **Antigravity**: reads `~/.gemini/antigravity-cli/conversations/<conversation-id>.db` read-only via Node's built-in `node:sqlite`, decoding `gen_metadata` and `steps` for context occupancy, session and last-step tokens, cache-hit percentage, thinking tokens, TTFT, output decode speed, and tool wall time.
- **Codex**: incrementally tails `~/.codex/sessions/**/rollout-*<session-id>.jsonl` (and `archived_sessions`) for context window usage, cumulative and last-step tokens, cache-hit percentage (accounting for OpenAI's inclusive `input_tokens`), reasoning tokens, and deduplicated step counts.
- **Claude / DeepSeek**: incrementally tails `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, deduplicating multi-block requests by `requestId` / `message.id` for context occupancy, fresh/cache-read/cache-write breakdown, cache-hit percentage, thinking tokens, turns/steps, and session cost.

## Requirements

- Paseo `>= 0.18.1`
- Node.js `>= 22.13` (for built-in `node:sqlite`)
- Antigravity CLI (`agy`) installed and signed in on the daemon host for Antigravity quotas and sessions
