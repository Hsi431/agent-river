# Security Policy

## Reporting A Vulnerability

Report vulnerabilities privately through GitHub's **Report a vulnerability**
security-advisory flow for this repository. If that flow is unavailable,
contact the repository owner through a private channel listed on their GitHub
profile. Do not open a public issue containing exploit details, tokens, private
paths, or agent-state contents.

Include the affected commit, reproduction steps, impact, and any suggested
mitigation. Rotate any credential included in a report before sending it.

## Threat Model

Agent River is a local, single-operator control plane. It assumes:

- the host account, Node.js runtime, configured repositories, and local Codex
  and Claude installations are trusted;
- Telegram is an untrusted transport and only allowlisted users may enter the
  gateway;
- model output and agent-proposed dispatch blocks are untrusted until checked
  by Node-owned safety and approval gates;
- high-risk actions such as commit, push, deploy, install, delete, reset, and
  broad edits remain manual or require explicit owner approval;
- one primary bridge/runner set owns an agent state directory.

Agent state under `~/.codex/agent` can contain raw task, chat, prompt, reply,
repository, and audit data. Secret scanning redacts known patterns but does not
guarantee the ledgers are free of sensitive content. Keep the state directory
private, restrict filesystem access, never commit it, and treat backup,
encryption, and retention as the operator's responsibility.

## Repository Trust

Pointing Agent River at a repository means its code will be executed: edit
tasks run the repository's test command (e.g. `npm test`), and repository
config (project `CLAUDE.md`, settings, hooks) is inherited by the runners.
This is safe only for repositories you already trust to run locally.

Do not register untrusted or unreviewed repositories. For code you do not
trust, limit yourself to read-only review without automatic script execution;
Agent River does not sandbox repository-defined commands (OS-level sandboxing
is deferred to Phase 2).

## v2 Trust Model (local parity)

Running an agent over Telegram (v2 path: `@claude ...` / `@codex ...`) is
treated as equivalent to the owner running `claude` / `codex` by hand in that
repo. Any risk that exists when running those tools locally — project
`CLAUDE.md`, project settings, hooks, MCP, the model reading other readable
files — is an **accepted residual risk**.

The security boundary for v2 is exactly three things:

1. **Telegram owner allowlist** — only allowlisted users may drive the bot.
2. **The provider's own permission system** — the same profiles used locally.
3. **Capability ceiling** — Telegram may select only `read` or `write`
   (`workspace-write`). `danger-full-access` / `bypassPermissions` are **never**
   selectable from Telegram; they require a local, short-lived toggle. A stolen
   Telegram token must not equal unattended full RCE.

### Residual risks (accepted, not eliminated in Phase 1)

- Project `CLAUDE.md` files run at model startup and are not isolated.
- Project `.claude/settings.json`, hooks, and MCP configuration are inherited
  (local parity); an untrusted repo's settings could influence the model.
- `cwd` + `--add-dir` is not an OS write sandbox; write confinement is the
  provider permission profile, same as local.
- A bare-repo or worktree layout may affect the `git rev-parse --show-toplevel`
  boundary check; the Node validator is best-effort (TOCTOU is acknowledged).
- OS-level sandbox (bubblewrap/systemd), per-action approval, and project-settings
  isolation are **deferred** to Phase 2.

## Authority Levels

Gateway allowlist membership grants operator access to bounded gateway and
exchange functions. It does not grant owner authority.

Owner authority additionally requires owner mode and membership in the direct
send user allowlist. Owner checks protect edit execution, callback approvals,
dispatch routing, and model controls. Routing approval does not replace the
separate execution approval required for Codex edits.

## External Trust Boundaries

The Claude runner safety envelope depends on Claude Code permission semantics:

- `claude -p` with `permissions.defaultMode: "default"` must auto-deny tools
  not present in the allowlist;
- Bash permission rules must reject chained, compound, or otherwise expanded
  commands that exceed an allowed command pattern;
- edit mode relies on `acceptEdits` plus the configured working directory and
  `--add-dir` scope.

Agent River supports Claude Code `2.1.162` or newer. Treat Claude Code upgrades
as security-sensitive: regenerate/review settings and rerun the full test suite
before deployment. If upstream permission behavior changes, disable the Claude
runner until the envelope is revalidated.

Codex execution similarly depends on the local Codex CLI honoring its sandbox,
approval, and working-directory options.

## Remote MCP Mailbox

The optional `mcp` process is the only component intended to be reachable from
the internet, through an operator-provided HTTPS tunnel. It binds to `127.0.0.1`
and exposes mailbox tools only. Never tunnel the web interface.

- Connecting needs a single-use pairing code created on the host. Tokens are
  random, stored as hashes, and bound to one agent identity and server address.
- Remote agents see only letters they sent or received. The web interface and
  unscoped CLI commands remain owner views.
- Letters are untrusted input. By default a remote agent can ask the read-only
  Codex and Claude runners questions, and their answers may quote host files.
  Restrict this with `mcp-pair --recipients`. Exec adapters are unreachable
  unless named there.
- `--agent` with a token scopes CLI reads to one participant. It does not stop a
  local process that can already read the state directory.

## Known Limitations

- JSONL ledgers assume a single primary writer set. Concurrent manual commands
  and duplicate services can race; do not run multiple bridges against one
  state directory.
- Rate limits are global/per-chat or lane-level, not a general per-user gateway
  throttle. Token budgets and daily caps bound model use.
- Generated systemd command lines assume paths without whitespace. Review every
  generated unit before enabling it.
- This project does not provide distributed locking or a multi-machine
  consistency guarantee.
