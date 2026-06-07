# Memory Assistant

A small CLI that lets **Claude** manage your memories through an **MCP server** over
the git-backed memory repository — by text or by voice.

```bash
npm install
cp .env.example .env   # fill in ANTHROPIC_API_KEY + a repo (URL or DIR)

# Text request:
npm start -- "add a person memory for Alice, who lives in Paris"

# No argument → listen on the mic. If nothing is said for ~10s it exits and
# does nothing (timeout).
npm start
```

## How it works

- `src/mcp.ts` registers an in-process MCP server (`memory.*` tools) using the
  Claude Agent SDK's `createSdkMcpServer` / `tool`.
- `src/memoryStore.ts` reads/writes memory files in the **same on-disk format as
  the server** (`memory-server/src/git`): folders are directories with
  `.folder.json`, memories are markdown with YAML-ish frontmatter + `## Field`
  body sections. So the assistant, the web app, and a human editor share files.
- `src/gitRepo.ts` clones (`MEMORY_REPO_URL`) or opens a local repo
  (`MEMORY_REPO_DIR`); each mutating tool commits and pushes.
- `src/assistant.ts` drives Claude with `query()`, auto-approving the memory
  tools (`permissionMode: 'bypassPermissions'`).
- `src/voice.ts` captures the mic (`sox`/`arecord`) and transcribes with
  whisper.cpp, enforcing the 10-second silence timeout. The capture/transcribe
  steps are injectable, so the timeout behaviour is unit-tested without hardware.

## Tools exposed to Claude

`list_folders`, `list_memories`, `read_memory`, `search_memories`,
`create_memory`, `update_memory`, `delete_memory`, `create_folder`.

## Tests

```bash
npm test        # memory file round-trip + repo ops + voice timeout
npm run typecheck
```

## Requirements for voice mode

- `sox` (recommended) or `arecord` for recording.
- `whisper-cli` (whisper.cpp) + a model (e.g. `ggml-base.en.bin`) for STT.
  Set `WHISPER_BIN` / `WHISPER_MODEL` if they are not on the defaults.
