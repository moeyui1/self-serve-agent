# Self-Serve Character Agent (`@local/dsh-self-serve-agent`)

A DeepSeek Harness (DSH) bundle providing a **single-session, self-maintaining character agent** built around the **"Session = Character"** model:

- Every top-level session created under the **`self-serve`** preset is an independent, infinite-lifetime **Character** with its own configuration, persona, layered Markdown + SQLite memory (`./memory/<characterId>/`), associative recall, background consolidation, archive-pointer compaction, deep sleep reflection, and named topic worker pool.
- Heavy multi-step tasks (coding, shell commands, deep research, Office documents, cross-directory work) are delegated to persistent, cold-resumable **`self-serve-worker`** subsessions that have read-only access to their parent character's memory.

## Installation

### Option 1: Custom Plugin Market Index (Recommended for NAS / Auto-Update)

In DeepSeek Harness Web/Desktop (**Plugins -> Discover -> Add index source**), add:

```text
https://raw.githubusercontent.com/moeyui1/self-serve-agent/main/market-index.json
```

Then install **Self-serve character agent** from the Discover tab. Future releases can be upgraded with one click via **Update**.

### Option 2: Direct Local Directory

Install this bundle directory into DeepSeek Harness (**Plugins -> Add plugin**, or via `plugin_manager`).

## Usage

1. Start a new session using the **Self-Serve Character** (`self-serve`) preset. Each new session creates a fresh character directory under `./memory/<sessionId>/` (or `$DSH_HOME/self-serve-memory/<sessionId>/` when installed into `node_modules`).
2. Shape the character naturally in conversation (via `character_configure`), edit `character.yaml` and `persona.md` directly, or use slash commands:
   - `/character [info | rename <name> | config <key> <value> | reload | list]`
   - `/memory [status | consolidate | sleep | reindex | workers]`

## Architecture

See [docs/architecture.md](docs/architecture.md) for the complete system design.
