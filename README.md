<p align="center">
  <img src="docs/assets/banner.svg" alt="pi-extensions: Zero-dependency TypeScript extensions for Pi" width="760">
</p>

# pi-extensions

[![CI](https://github.com/fmind/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/fmind/pi-extensions/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-174EA6)](LICENSE)

Personal, **zero-dependency** TypeScript extensions for the [Pi coding agent](https://github.com/earendil-works/pi).

```mermaid
mindmap
  root((pi-extensions))
    notify
      OSC 777/99 alerts
      Zellij aware
    subagent
      Isolated workers
      Workspace confined
    web-fetch
      SSRF-pinned HTTPS
      HTML readability
    web-search
      Vertex AI ADC
      Gemini API
```

## Features

- **`extensions/notify.ts`**: Emits sanitized, session-labeled OSC 777/99 terminal alerts in TUI mode outside Zellij.
- **`extensions/subagent/`**: Spawns isolated `pi --mode json -p --no-session --no-approve --exclude-tools subagent` workers in single or parallel mode confined to the current workspace, injects user agents lazily via `before_agent_start`, and exposes `/agents` to inspect resolved agents.
- **`extensions/web-fetch/`**: SSRF-pinned HTTPS `web_fetch` with bounded `gzip`/`deflate`/`br` decompression, HTML5 readability extraction, and Pi `outputSchema`/`structuredContent` for `codemode`.
- **`extensions/web-search/`**: Vertex AI ADC (or Gemini API / Pi `modelRegistry`) `web_search` with catalog cost tracking and Pi `outputSchema`/`structuredContent` for `codemode`.

## Install

Pin a full commit SHA in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "git:github.com/fmind/pi-extensions@<commit-sha>"
  ]
}
```

## Usage

After adding the pinned entry to `~/.pi/agent/settings.json`, restart `pi` to load the four extensions automatically.

| Environment variable         | Default            | Purpose                                                                                                   |
| :--------------------------- | :----------------- | :-------------------------------------------------------------------------------------------------------- |
| `PI_WEB_SEARCH_MODEL`        | `gemini-3.8-flash` | Override the Gemini model used by `web_search`                                                            |
| `GOOGLE_CLOUD_PROJECT`       | ADC or `gcloud`    | GCP project for Vertex AI `web_search`                                                                    |
| `GOOGLE_CLOUD_LOCATION`      | `global`           | Vertex AI location for `web_search`                                                                       |
| `GOOGLE_CLOUD_QUOTA_PROJECT` | ADC quota project  | Optional `x-goog-user-project` billing header for Vertex AI                                               |
| `GEMINI_API_KEY`             | unset              | Fallback Gemini Developer API key when Vertex AI ADC is unavailable                                       |
| `PI_SUBAGENT_CONCURRENCY`    | `4` (`1` local)    | Cap parallel subagent workers from `1` to `8` (default `4`, or `1` for local providers and loopback URLs) |
| `PI_SUBAGENT_TIMEOUT_MS`     | `600000`           | Per-subagent timeout in milliseconds (`1000` to `3600000`)                                                |

## Development

| Task                               | Purpose                                                                          |
| :--------------------------------- | :------------------------------------------------------------------------------- |
| `mise install && mise run install` | Install pinned tools and Git hooks                                               |
| `mise run format`                  | Format all sources and configs                                                   |
| `mise run test`                    | Run native Node tests with coverage floors                                       |
| `mise run all`                     | Lint, type-check, format-check, link-check, audit workflows, leak scan, and test |
| `mise run upgrade`                 | Upgrade GitHub Actions SHAs and dprint plugins                                   |

## Security

Report vulnerabilities via the [security policy](https://github.com/fmind/pi-extensions/security/policy).

## License

[MIT](LICENSE) © Médéric Hurier (Fmind)
