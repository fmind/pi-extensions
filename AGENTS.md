# AGENTS.md

`fmind/pi-extensions` ships personal TypeScript extensions (`notify`, `subagent`, `web-fetch`, `web-search`) for the Pi coding agent.

It stays zero-dependency, fail-closed, and commit-pinned in `~/.pi/agent/settings.json`, leaving host settings and external packages outside this repo.

## Principles

- **Zero npm dependencies**: Keep runtime imports to Node built-ins and Pi peer packages declared in [package.json](package.json), maintaining ambient types in [tests/pi-env.d.ts](tests/pi-env.d.ts) and mocks in [tests/pi-mocks.ts](tests/pi-mocks.ts) instead of `node_modules`.
- **Isolate subagents fail-closed**: Confine child `cwd` to the workspace, run child `pi` with `--no-approve` and `--exclude-tools subagent`, reject project symlinks, default omitted project tools to read-only, and require interactive approval for project-local agents.
- **Guard network and terminal IO**: Pin `web-fetch/` HTTPS fetches to validated public IPs across every redirect hop with bounded decompression, keep `web-search/` on official Google endpoints without redirects, and sanitize untrusted text via [lib/shared.ts](lib/shared.ts).
- **Use native Pi APIs**: Return `isError: true` directly from tool `execute()` results, check `ctx.mode === "tui"` before writing terminal escapes, expose `outputSchema` and `structuredContent` on web tools, and format expand hints via `context.keyHint`.
- **Keep helpers outside `extensions/`**: Place shared utilities in `lib/` so Pi directory discovery never loads helper modules, and declare every extension entry point in [package.json](package.json).
- **Regenerate locks only**: Never hand-edit `mise.lock`. Run `mise lock` after updating tool pins.

## Commands

- **Full CI gate**: `mise run all` (runs `check` and `test`). List tasks via `mise tasks`.
- **Format sources**: `mise run format` (runs `dprint` and `biome`).
- **Focused checks & tests**: `mise run check:<area>` (`ts`, `pi`, `links`, `format`, `leaks`, `tasks`, `actions`), `mise run test`, or `node --test --import ./tests/pi-mocks.ts tests/<name>.test.ts`.
- **Online security audit**: `mise run secure` (audits tools, workflows, and documentation links online).

## Layout

- **`extensions/`**: Pi extension entry points (`notify.ts`, `subagent/`, `web-fetch/`, `web-search/`).
- **`lib/`**: Shared terminal sanitization, UTF-8 truncation, abort, and TUI helpers (`lib/shared.ts`).
- **`tests/`**: Native Node TypeScript tests, mock loader (`tests/pi-mocks.ts`), ambient Pi host types (`tests/pi-env.d.ts`), and real Pi CLI smoke tests (`tests/pi-smoke.test.ts`).
- **Docs & policy**: [README.md](README.md) owns setup and usage, [package.json](package.json) declares Pi exports and peer packages, `mise.toml` owns pinned tools and tasks, and community and security defaults inherit from `fmind/.github`.

## Gotchas

- **Project trust excludes `.pi/agents/`**: Never rely on `ctx.isProjectTrusted()` alone for project-local agents, because Pi omits `.pi/agents/` from trust triggers. Keep per-file canonical path and SHA-256 interactive confirmation in `extensions/subagent/index.ts`.
- **Disable proxy agents on pinned fetches**: Keep `agent: false` in `extensions/web-fetch/fetch.ts` so `NODE_USE_ENV_PROXY` and `HTTPS_PROXY` cannot bypass pinned public IP lookup.
- **Sync host mocks on Pi upgrades**: Because `tsconfig.json` sets `"types": []`, bumping `pi` in `mise.toml` requires keeping `tests/pi-env.d.ts` and `tests/pi-mocks.ts` aligned with real Pi APIs verified by `tests/pi-smoke.test.ts`.
