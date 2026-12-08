# Usage Metrics

A [Paseo](https://paseo.sh) plugin that brings complete, unified usage visibility to **Antigravity**, **Codex**, and **Claude**:

1. **Antigravity plan quota in the composer**:
   - Displays Gemini and Claude/GPT 5-hour and weekly quota bars with reset countdowns in the Antigravity session popover.
   - Queries `agy -p "/quota" --output-format json` on the daemon host (with tab-separated text fallback and stale-while-revalidate caching) and never reads OAuth token files directly.
   - Paseo 0.19.0 and later show Antigravity quota in the built-in **Usage** panel through Paseo's native source. On Paseo 0.18.x, view Antigravity quota in the composer popover.
2. **Unified Per-Session Token, Cache-Hit, Context & Performance Pill** (`addComposerPill`):
   - Exposes one consistent composer pill + popover across **Antigravity**, **Codex**, and **Claude** (including DeepSeek Claude-backed sessions).
   - Shows context window usage, session and last-step input/output tokens, fresh vs. cached prompt breakdown, cache-hit percentage, reasoning/thinking tokens, turns & model steps, session cost (when reported), and (for Antigravity) TTFT, decode speed, model time, and unioned tool time.

## Install

```bash
paseo plugin add git:https://github.com/Eros-H/Usage-Metrics.git
```

Or from a local checkout on the daemon host:

```bash
paseo plugin add /path/to/Usage-Metrics
```

## Development

```bash
npm install
npm run typecheck
npm test
```

On Linux with Paseo 0.19 or later on your PATH, run `npm run test:compatibility` to check that the plugin loads with the built-in Antigravity provider enabled. The check starts and stops a separate loopback daemon with a temporary home.

## License

MIT
