# AGENTS

This file guides automated coding agents working in this repository.
If guidance here conflicts with existing project conventions, follow the project.

## Repository status
- **Backend**: Bun + Elysia + Drizzle ORM (TypeScript) in `backend/`.
- **Frontend**: Next.js 16 App Router + React 19 + Tailwind + shadcn-compatible dark UI in `frontend/`.
- **Infra**: Rootless Podman + systemd Quadlet units in `quadlet/`; `infra/` kept for DB reference SQL and Caddyfile template.
- **Scripts**: `install.sh`, `uninstall.sh`, `start.sh`, `stop.sh`, `rebuild.sh`, `dev.sh`, `logs.sh`, `seed.sh` in `scripts/`.
- **Dev container**: `Containerfile.dev` (`oven/bun`) + `quadlet/api-manager-dev.container`.
- Frontend is served over HTTPS via Caddy. phpMyAdmin is opt-in (`ENABLE_PHPMYADMIN=true` or `scripts/install.sh --enable-phpmyadmin`).
- Auth uses DB-backed sessions with cookie `__Host-api_manager_session` (admin host only); the gateway host accepts only `Authorization: Bearer <token>`.
- OpenAPI spec at `/openapi.json` and Swagger UI at `/docs` only when `DOCS_ENABLED=true`.
- No Cursor or Copilot rules were found (`.cursor/rules/`, `.cursorrules`, `.github/copilot-instructions.md`).

## Build, lint, and test commands

Never run `npm`, `npx`, `bun`, `node` or any build, lint or test on the host. Everything runs in containers: the app through `scripts/`, and checks inside the dev container (`scripts/dev.sh` builds and starts `api-manager-dev`; dependencies are installed in its image).

### Backend (`backend/`)
- Build: `podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run build'`
- Lint: `podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run lint'`
- Run the app: `scripts/install.sh` then `scripts/start.sh` (after code changes: `scripts/rebuild.sh`)
- Seed (dev/test): `scripts/seed.sh`

### Frontend (`frontend/`)
- Build: `podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun run build'`
- Lint: `podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun run lint'`
- Typecheck: `podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bunx tsc --noEmit'`
- Run the app: `scripts/start.sh`, then open `https://admin.localhost:1100`

### Podman scripts
- Setup: `scripts/install.sh`
- Start: `scripts/start.sh`
- Stop: `scripts/stop.sh`
- Rebuild: `scripts/rebuild.sh`
- Remove: `scripts/uninstall.sh` (pass `--purge` to also delete volumes)
- Dev shell: `scripts/dev.sh`
- Logs: `scripts/logs.sh [service]`
- Seed: `scripts/seed.sh`
- Scripts load `.env` automatically; copy `.env.example` to `.env`.
- Use `scripts/rebuild.sh` after code changes to restart services.
- `uninstall.sh --purge` only deletes volumes not in use and scoped to `api-manager-pod`.
- Container names are explicit (no `_1` suffix), e.g., `api-manager-backend`, `api-manager-mariadb`.

### Tests
- Tests, in the dev container: `podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun test'` and the same with `/workspace/frontend` (the backend test script sets `BOOTSTRAP_ADMIN=false`; the frontend preload in `bunfig.toml` pins `TZ=America/New_York` and `en_US`).
- Single test: add `-t '<name pattern>'` or a file path after `bun test` in the same `podman exec` command.

### Health checks
- Healthchecks are configured in Quadlet container units (`quadlet/*.container`) for DB, backend, and frontend.

### Reports
- Report endpoints accept optional `from` and `to` query params (ISO date or datetime).

### Recommended canonical commands
All in the dev container (`scripts/dev.sh` first):
- Backend build / lint / test: `podman exec api-manager-dev sh -lc 'cd /workspace/backend && bun run build && bun run lint && bun test'`
- Frontend build / lint / test: `podman exec api-manager-dev sh -lc 'cd /workspace/frontend && bun run build && bun run lint --max-warnings=0 && bun test'`
- No formatter command yet

## Code style guidelines
- Follow existing conventions in the repo; if none exist, use the defaults below.
- Keep changes minimal and localized; avoid stylistic churn.
- Use ASCII unless the file already contains Unicode.

### Formatting
- Indentation: spaces, not tabs; use language formatter defaults.
- Line length: aim for 100–120 characters unless tooling enforces otherwise.
- One logical statement per line; wrap long conditionals for readability.
- Keep blank lines meaningful; avoid multiple consecutive blank lines.
- Prefer formatters (Prettier/Black/gofmt) over manual alignment.

### Imports
- Order imports: standard library, third-party, then local.
- Group imports with a single blank line between groups.
- Avoid unused imports; remove them immediately.
- Prefer named imports over deep relative paths.
- Do not introduce circular dependencies.

### Naming conventions
- Variables/functions: `camelCase` for JS/TS, `snake_case` for Python; follow language norms.
- Types/classes/components: `PascalCase`.
- Constants: `SCREAMING_SNAKE_CASE` when truly constant.
- Files/directories: `kebab-case` for non-component files; React components use `PascalCase.tsx`.
- Exception: follow language conventions (e.g., Python modules `snake_case`, Go files `snake_case`).
- Tests: name files to mirror the unit under test, e.g., `foo.test.ts` or `test_foo.py`.

### Types and interfaces
- Prefer explicit types at module boundaries and public APIs.
- Use type inference for obvious local variables.
- Avoid `any`/`object`/`interface{}` unless there is no alternative.
- Keep types close to usage; export only what is needed.
- For JSON parsing, validate and narrow types before use.

### Error handling
- Fail fast on invalid inputs at boundaries (API, CLI, file IO).
- Include context in errors: what failed and the relevant identifier.
- Do not swallow errors; handle or propagate with a clear message.
- Prefer typed errors/exceptions where the language supports it.
- Avoid broad `catch` that hides failures; log and rethrow or return.

### Logging
- Log at appropriate levels (debug/info/warn/error).
- Avoid logging secrets or PII.
- Use structured logs when possible (key/value).

### Tests
- Write tests for new behavior and for bug fixes.
- Keep tests deterministic; avoid network or time dependencies unless mocked.
- Name tests to describe intent, not implementation.
- Prefer unit tests; add integration tests only when needed.

### File and directory layout
- Keep modules small and cohesive; split files when they exceed ~300–500 lines.
- Co-locate tests with code if the ecosystem prefers it; otherwise use `tests/`.
- Avoid deeply nested directories; keep paths readable.
- Keep configuration files at repo root when possible.

### Documentation
- Update README or docs when behavior changes.
- Write docstrings/comments only for non-obvious logic.
- Include usage examples for public APIs.

### Git hygiene
- Keep commits focused on a single change.
- Avoid committing generated files unless the repo expects them.
- Do not commit secrets; use env vars or config templates.

## Linting guidance (until tooling exists)
- Prefer a single linter/formatter per language.
- Run formatters before linting when both are configured.
- Treat lint warnings as errors in CI when possible.
- If adding tooling, document exact versions and commands here.

## File naming conventions (recommended defaults)
- Directories: `kebab-case`.
- JS/TS files: `camelCase.ts` or `camelCase.tsx`.
- React components: `PascalCase.tsx`.
- SQL files: `snake_case.sql`.
- Python files: `snake_case.py`.
- Go files: `snake_case.go`.
- Rust files: `snake_case.rs`.
- Tests: match the language norm (`*.test.ts`, `*_test.go`, `test_*.py`).
- Config files: follow tool conventions (e.g., `.eslintrc.cjs`, `pyproject.toml`).
- DB columns: `snake_case`.
- API JSON fields: `camelCase`.
- Docs filenames must be strict camelCase (repo-owned docs only).

## When you add tooling, update this section
- Add exact commands for build/lint/format/test (include single-test example).
- Link to config files and note any non-default rules.
- Record minimum required versions (Node, Python, Go, etc.).
- Document any pre-commit hooks or CI requirements.

## Agent operating rules
- Do not assume language or framework; inspect the repo first.
- Never delete or revert unrelated changes.
- Keep changes minimal and consistent with existing style.
- Ask a targeted question only if blocked.
- Do not run any git commands.

## TODO for repository maintainers
- Add automated tests and document commands here.

## Cursor/Copilot rules
- None found at the time of writing.

# Data / Time Conventions
·	Database stores UTC timestamps in `*_UTC` columns (e.g. `created_UTC`); APIs send ISO 8601 with Z.
·	Frontend displays the viewer's local time as yyyy-MM-dd HH:mm:ss (24-hour). Access windows (start/end times) are wall-clock times in `ACCESS_WINDOW_TZ` (default Africa/Johannesburg).
·	Never store local time in DB.
·	Access logs include response header bytes (response_header_bytes).
·	Frontend date inputs use YYYY-MM-DD format.

# Do / Don’t Checklist
## Do
·	Use archive/unarchive endpoints (no delete).
·	Keep dark theme contrast high.
·	Update docs when endpoints or ports change.
·	Document systemd/quadlet changes if scripts change.

## Don’t
·	Add delete endpoints.
·	Store local timestamps in DB.
·	Bypass validation middleware.
·	Introduce new time pickers outside TimeSelector.
·	Use non-camelCase doc filenames.


## Appendix: command placeholders (replace with real ones)
Run these in the dev container: `podman exec api-manager-dev sh -lc 'cd /workspace/<backend|frontend> && <command>'`. Never on the host.
- Build: `bun run build`
- Lint: `bun run lint`
- Format: `<command>`
- Test (all): `bun test`
- Test (single): `bun test -t '<name pattern>'`
- Run the app: `scripts/start.sh` (after code changes: `scripts/rebuild.sh`)
- Typecheck: `bun run build` (backend) / `bunx tsc --noEmit` (frontend)
- Clean: `<command>`
- Docs: `<command>`
- Release: `<command>`
- Bench: `<command>`
- Coverage: `<command>`

# context-mode — MANDATORY routing rules

You have context-mode MCP tools available. These rules are NOT optional — they protect your context window from flooding. A single unrouted command can dump 56 KB into context and waste the entire session.

## BLOCKED commands — do NOT attempt these

### curl / wget — BLOCKED
Any shell command containing `curl` or `wget` will be intercepted and blocked by the context-mode plugin. Do NOT retry.
Instead use:
- `context-mode_ctx_fetch_and_index(url, source)` to fetch and index web pages
- `context-mode_ctx_execute(language: "javascript", code: "const r = await fetch(...)")` to run HTTP calls in sandbox

### Inline HTTP — BLOCKED
Any shell command containing `fetch('http`, `requests.get(`, `requests.post(`, `http.get(`, or `http.request(` will be intercepted and blocked. Do NOT retry with shell.
Instead use:
- `context-mode_ctx_execute(language, code)` to run HTTP calls in sandbox — only stdout enters context

### Direct web fetching — BLOCKED
Do NOT use any direct URL fetching tool. Use the sandbox equivalent.
Instead use:
- `context-mode_ctx_fetch_and_index(url, source)` then `context-mode_ctx_search(queries)` to query the indexed content

## REDIRECTED tools — use sandbox equivalents

### Shell (>20 lines output)
Shell is ONLY for: `git`, `mkdir`, `rm`, `mv`, `cd`, `ls`, `podman`, `systemctl --user`, the repo's `scripts/`, and other short-output commands (never `npm`, `bun` or `pip` on the host).
For everything else, use:
- `context-mode_ctx_batch_execute(commands, queries)` — run multiple commands + search in ONE call
- `context-mode_ctx_execute(language: "shell", code: "...")` — run in sandbox, only stdout enters context

### File reading (for analysis)
If you are reading a file to **edit** it → reading is correct (edit needs content in context).
If you are reading to **analyze, explore, or summarize** → use `context-mode_ctx_execute_file(path, language, code)` instead. Only your printed summary enters context.

### grep / search (large results)
Search results can flood context. Use `context-mode_ctx_execute(language: "shell", code: "grep ...")` to run searches in sandbox. Only your printed summary enters context.

## Tool selection hierarchy

1. **GATHER**: `context-mode_ctx_batch_execute(commands, queries)` — Primary tool. Runs all commands, auto-indexes output, returns search results. ONE call replaces 30+ individual calls.
2. **FOLLOW-UP**: `context-mode_ctx_search(queries: ["q1", "q2", ...])` — Query indexed content. Pass ALL questions as array in ONE call.
3. **PROCESSING**: `context-mode_ctx_execute(language, code)` | `context-mode_ctx_execute_file(path, language, code)` — Sandbox execution. Only stdout enters context.
4. **WEB**: `context-mode_ctx_fetch_and_index(url, source)` then `context-mode_ctx_search(queries)` — Fetch, chunk, index, query. Raw HTML never enters context.
5. **INDEX**: `context-mode_ctx_index(content, source)` — Store content in FTS5 knowledge base for later search.

## Output constraints

- Keep responses under 500 words.
- Write artifacts (code, configs, PRDs) to FILES — never return them as inline text. Return only: file path + 1-line description.
- When indexing content, use descriptive source labels so others can `search(source: "label")` later.

## ctx commands

| Command | Action |
|---------|--------|
| `ctx stats` | Call the `stats` MCP tool and display the full output verbatim |
| `ctx doctor` | Call the `doctor` MCP tool, run the returned shell command, display as checklist |
| `ctx upgrade` | Call the `upgrade` MCP tool, run the returned shell command, display as checklist |
