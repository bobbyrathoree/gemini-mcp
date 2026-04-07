<p align="center">
  <img src="assets/logo.png" alt="gemini-mcp" width="500">
</p>

<h3 align="center">Let your AI agents talk to Gemini.</h3>

<p align="center">
  <a href="#setup">Setup</a> •
  <a href="#tools">Tools</a> •
  <a href="#model-fallback">Fallback</a> •
  <a href="#tests">Tests</a> •
  <a href="#architecture">Architecture</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.0-blue.svg" alt="Version">
  <img src="https://img.shields.io/badge/node-%3E%3D18-00ADD8.svg" alt="Node Version">
  <img src="https://img.shields.io/badge/license-ISC-green.svg" alt="License">
</p>

---

MCP server that wraps the [Gemini CLI](https://github.com/google-gemini/gemini-cli) for Claude Code or any MCP client. Automatic model fallback, session management, and robust JSON parsing.

- **Cross-model conversations** — Ask Claude to consult Gemini for a second opinion, web search, or code review
- **Automatic fallback** — If 3.1 Pro is rate-limited, seamlessly falls back through the model chain
- **Session isolation** — Each conversation gets its own session ID, safe for multi-agent setups

## Setup

### Prerequisites

- [Gemini CLI](https://github.com/google-gemini/gemini-cli) installed and authenticated (`npm install -g @google/gemini-cli`)
- Node.js 18+

### Install

```bash
git clone https://github.com/bobbyrathoree/gemini-mcp.git && cd gemini-mcp
npm install
npm run build
```

### Add to Claude Code

```bash
claude mcp add --scope user gemini node /path/to/gemini-mcp/dist/index.js
```

Or add to `~/.claude.json` under `mcpServers`:

```json
{
  "gemini": {
    "type": "stdio",
    "command": "node",
    "args": ["/path/to/gemini-mcp/dist/index.js"],
    "env": {}
  }
}
```

### Add to Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.gemini]
command = "node"
args = ["/path/to/gemini-mcp/dist/index.js"]
```

## Tools

### `gemini_chat`

Send a message to Gemini and get a response.

```
message     — The prompt to send
session_id  — Resume a previous conversation (optional)
model       — Model to use (default: gemini-3.1-pro-preview)
mode        — readonly | chat | yolo (default: readonly)
working_dir — Working directory for project context (optional)
```

**Modes:**

| Mode | What Gemini can do | Use when |
|------|-------------------|----------|
| `readonly` | Read files, browse web, use tools — but can't modify anything | Research, code review, web lookups |
| `chat` | Text responses only, no tool access | Brainstorming, questions, summarization |
| `yolo` | Full tool access, no confirmation prompts | Browser automation, file generation |

### `gemini_list_sessions`

List all Gemini sessions for the current project.

### `gemini_get_session`

Get details about a specific session by ID or index.

### `gemini_delete_session`

Delete a session by ID or index.

## Model Fallback

When a model hits rate limits (429 / `RESOURCE_EXHAUSTED`), the server automatically tries the next model:

```
gemini-3.1-pro-preview  →  gemini-3-flash-preview  →  gemini-2.5-pro
```

The response includes `model_used` so you always know which model answered.

If you request a model mid-chain (e.g. `gemini-3-flash-preview`), fallback starts from there — it won't loop back to try models above it.

## Tests

```bash
npm test
```

Covers rate limit detection, JSON output parsing (including nested braces, code blocks, escaped characters), and fallback chain logic.

## Architecture

```
Claude Code / MCP Client
        │
        ▼
   gemini-mcp (stdio MCP server)
        │
        ▼
   gemini CLI (spawned per request)
        │
        ▼
   Gemini API
```

- **No API keys in the server** — authentication is handled by the Gemini CLI
- **Safe execution** — uses `spawn()` with array args (no shell injection)
- **Robust parsing** — balanced-brace JSON extraction handles any response content

## License

ISC
