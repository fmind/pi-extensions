# pi-extensions

Personal, zero-dependency TypeScript extensions for the [Pi coding agent](https://github.com/earendil-works/pi).

## Included Extensions

- **`extensions/guard.ts`**: Fail-closed Pi tool-call guard delegating to `~/.gemini/antigravity-cli/guard.py` (overridable via `FMIND_GUARD_PY`).
- **`extensions/notify.ts`**: Emits sanitized OSC 777/99 terminal alerts in TUI mode outside Zellij.
- **`extensions/subagent/`**: Spawns isolated `pi --mode json -p --no-session --no-approve --exclude-tools subagent` workers confined to the current workspace.
- **`extensions/web-search/`**: Vertex AI ADC (or Gemini API) `web_search` and SSRF-pinned `web_fetch`.

## Install

Pin a full commit SHA in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "git:github.com/fmind/pi-extensions@<commit-sha>"
  ]
}
```

## Development

Install pinned tools and Git hooks, then run the full local gate (lint, type-check, formatting, workflow audit, leak scan, and native Node tests):

```bash
mise install
mise run install
mise run all
```

Run formatting or tests individually with `mise run format` and `mise run test`.

## License

[MIT](LICENSE)
