# pi-extensions

Personal TypeScript extensions for the [Pi coding agent](https://github.com/earendil-works/pi).

## Included Extensions

- **`extensions/guard.ts`**: Fail-closed Pi tool-call guard delegating to `~/.gemini/antigravity-cli/guard.py` (overridable via `FMIND_GUARD_PY`).
- **`extensions/notify.ts`**: Emits OSC 777/99 terminal alerts on turn end outside Zellij.
- **`extensions/subagent/`**: Spawns isolated `pi --mode json -p --no-session --exclude-tools subagent` workers.
- **`extensions/web-search/`**: Vertex AI ADC `web_search` and SSRF-pinned `web_fetch`.

## Install

Pin a full commit SHA in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "git:github.com/fmind/pi-extensions@<commit-sha>"
  ]
}
```

## Verify

```bash
biome check --config-path tests/ts extensions
tsc -p tests/ts/tsconfig.json
pytest -q tests/test_extensions.py
```
