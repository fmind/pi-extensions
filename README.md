<p align="center">
  <img src="docs/assets/banner.svg" alt="pi-extensions: Zero-dependency TypeScript extensions for Pi" width="760">
</p>

# pi-extensions

[![CI](https://github.com/fmind/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/fmind/pi-extensions/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-174EA6)](LICENSE)

Personal TypeScript extensions for the [Pi coding agent](https://github.com/earendil-works/pi) with **zero third-party runtime dependencies**.

They add desktop alerts, isolated subagent workers, safe web fetching, and Google-grounded web search.

```mermaid
mindmap
  root((pi-extensions))
    notify
      Terminal alerts
      Zellij aware
    subagent
      Isolated workers
      Workspace confined
    web-fetch
      SSRF-safe HTTPS
      Readable text
    web-search
      Vertex AI ADC
      Gemini API
```

## Features

- **Safe web fetching**: Read public pages and endpoints with private-network blocking and readable text extraction.
- **Isolated subagents**: Delegate tasks to isolated workers, with `/agents` to inspect built-in, user, and project roles.
- **Desktop notifications**: Send sanitized alerts when Pi finishes a turn or waits for input.
- **Grounded web search**: Search the live web through Google Search grounding.

## Prerequisites

| Requirement                        | Used for       | Notes                                      |
| :--------------------------------- | :------------- | :----------------------------------------- |
| Pi coding agent                    | All extensions | Loads extensions from your Pi settings     |
| Google Cloud ADC or Gemini API key | Web search     | Optional if you only use other tools       |
| Terminal with notification support | Desktop alerts | Ghostty, Kitty, iTerm2, WezTerm, or Zellij |

## Install

Pin a full commit SHA in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    "git:github.com/fmind/pi-extensions@<commit-sha>"
  ]
}
```

Restart `pi`, then run `/agents` to confirm the built-in research and worker agents are available.

## Usage

All four extensions load automatically once pinned in settings, with optional environment variables for search and subagent limits.

| Variable                     | Default                | Purpose                                                    |
| :--------------------------- | :--------------------- | :--------------------------------------------------------- |
| `PI_WEB_SEARCH_MODEL`        | `gemini-3.8-flash`     | Override the Gemini model used for web search              |
| `GOOGLE_CLOUD_PROJECT`       | ADC or gcloud config   | GCP project for Vertex AI search                           |
| `GOOGLE_CLOUD_LOCATION`      | global                 | Vertex AI region for search requests                       |
| `GOOGLE_CLOUD_QUOTA_PROJECT` | ADC quota project      | Optional billing header project for Vertex AI              |
| `GEMINI_API_KEY`             | unset                  | Fallback Gemini API key when ADC is unavailable            |
| `PI_SUBAGENT_CONCURRENCY`    | 4 (1 for local models) | Maximum parallel subagents, from 1 to 8                    |
| `PI_SUBAGENT_TIMEOUT_MS`     | 600000                 | Per-subagent timeout in milliseconds, from 1000 to 3600000 |

## Development

| Task                               | Purpose                                                     |
| :--------------------------------- | :---------------------------------------------------------- |
| `mise install && mise run install` | Install pinned tools and Git hooks                          |
| `mise run format`                  | Format all sources and config files                         |
| `mise run test`                    | Run native Node tests with coverage floors                  |
| `mise run all`                     | Run all offline checks and tests                            |
| `mise run upgrade`                 | Upgrade mise tools, GitHub Actions SHAs, and dprint plugins |

## Security

Report vulnerabilities via the [security policy](https://github.com/fmind/pi-extensions/security/policy).

## License

[MIT](LICENSE) © Médéric Hurier (Fmind)
