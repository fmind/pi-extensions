# AGENTS.md

`fmind/pi-extensions` ships personal TypeScript extensions (`notify`, `subagent`, `web-fetch`, `web-search`) for the Pi coding agent. It stays zero-dependency, fail-closed, and commit-pinned in `~/.pi/agent/settings.json`.

## Principles

- **Zero npm dependencies**: Keep runtime imports to Node built-ins and Pi host peer packages declared in [package.json](package.json). Maintain ambient host types in [tests/pi-env.d.ts](tests/pi-env.d.ts) instead of installing `node_modules`.
- **Fail closed on security boundaries**: `subagent/` confines child working directories to the current workspace, runs child `pi` with `--no-approve`, rejects project symlinks, and requires interactive approval for project-local agents. `web-fetch/` pins HTTPS fetches to validated public IPs across every redirect hop.
- **Native Pi APIs**: Return `isError: true` directly from tool `execute()` results, check `ctx.mode === "tui"` before writing terminal escapes, and format expand hints via `context.keyHint`.
- **Regenerate locks, never hand-edit**: Regenerate `mise.lock` via `mise lock` rather than editing it manually.

## Commands

- **Focused test**: `node --test --import ./tests/pi-mocks.ts tests/<name>.test.ts`
- **Format**: `mise run format`
- **Full gate**: `mise run all` (list all tasks via `mise tasks`)

## Layout

- **`extensions/`**: Pi extension entry points (`notify.ts`, `subagent/`, `web-fetch/`, `web-search/`).
- **`lib/`**: Internal shared utilities (`lib/shared.ts`) kept outside `extensions/` so directory discovery never loads helper modules.
- **`tests/`**: Native Node TypeScript tests, mock loader (`tests/pi-mocks.ts`), and ambient Pi host types (`tests/pi-env.d.ts`).
- **Docs & policy**: [README.md](README.md) owns setup and usage, `mise.toml` owns pinned tools and tasks, and community and security defaults inherit from `fmind/.github`.
