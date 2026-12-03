# Self-Serve Character Agent (`@local/dsh-self-serve-agent`)

A DeepSeek Harness (DSH) bundle providing a **single-session, self-maintaining character agent** built around the **"Session = Character"** model:

- Every top-level session created under the **`self-serve`** preset is an independent, infinite-lifetime **Character** with its own configuration, persona, layered Markdown + SQLite memory (`./memory/<characterId>/`), associative recall, background consolidation, archive-pointer compaction, deep sleep reflection, and named topic worker pool.
- Heavy multi-step tasks (coding, shell commands, deep research, Office documents, cross-directory work) are delegated to persistent, cold-resumable **`self-serve-worker`** subsessions that have read-only access to their parent character's memory.

## Usage

1. Install this bundle directory into DeepSeek Harness (**Plugins -> Add plugin**, or via `plugin_manager`).
2. Start a new session using the **Self-Serve Character** (`self-serve`) preset. Each new session creates a fresh character directory under `./memory/<sessionId>/`.
3. Shape the character naturally in conversation (via `character_configure`), edit `./memory/<sessionId>/character.yaml` and `persona.md` directly, or use slash commands:
   - `/character [info | rename <name> | config <key> <value> | reload | list]`
   - `/memory [status | consolidate | sleep | reindex | workers]`

## Architecture

See [docs/architecture.md](docs/architecture.md) for the complete system design.
