# Paseo · Usage Metrics

A [Paseo](https://paseo.sh) plugin that brings complete usage visibility to **Antigravity** and **Codex**:

1. **Native Antigravity Quota in Paseo's Usage panel** (`registerUsageSource`):
   - Displays Gemini and Claude/GPT 5-hour and weekly quota bars with reset countdowns directly in Paseo's built-in **Usage** modal and Antigravity session popover.
   - Queries `agy -p "/quota" --output-format json` on the daemon host (with tab-separated text fallback and stale-while-revalidate caching) and never reads OAuth token files directly.
2. **Per-Session Token, Cache-Hit, Context & Performance Pill** (`addComposerPill`):
   - Complements Paseo's native Context window popover for **Antigravity** and **Codex** sessions (where Paseo does not emit Claude-style `sessionMetrics`).
   - Shows context window usage, session and last-step input/output tokens, fresh vs. cached prompt breakdown, cache-hit percentage, reasoning/thinking tokens, turns & model steps, and (for Antigravity) TTFT, decode speed, model time, and unioned tool time.

## Install

```bash
paseo plugin add git:https://github.com/Eros-H/Usage-Metrics.git
```

Or from a local checkout on the daemon host:

```bash
paseo plugin add /path/to/paseo-usage-metrics
```

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
