# zgap

`zgap` is a small multi-agent wrapper client that connects local AI coding agents to one private, personal-use AI proxy.

## Quick Start

On macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/kargnas/zgap/main/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/kargnas/zgap/main/install.ps1 | iex
```

The installer adds `zgap` through Bun and installs Bun first when needed. When it finishes, it reports where `zgap` was installed and, if Bun's bin directory is missing from your PATH, prints the line to add to your shell profile, or on Windows the command that adds it to your user PATH.
Keep the global install pointed at GitHub for automatic updates. For local
development, run `bun run bin/zgap.mjs` from the checkout instead of linking it
into Bun's global dependencies; linked checkouts intentionally skip updates.

Configure one credential, then open the agent menu. `zgap login` opens a TUI for choosing Browser OAuth or an API key:

```sh
zgap login
zgap
```

Use a subcommand to skip the selector. `zgap login oauth` starts browser OAuth immediately. `zgap login api` opens the hidden API-key prompt immediately.

To save a key without interaction, pass it directly or provide one line through standard input:

```sh
zgap login --api-key 'YOUR_API_KEY'
zgap login api < /path/to/api-key.txt
```

PowerShell has no `<` operator, so pipe the file there: `Get-Content api-key.txt | zgap login api`.

Keys passed with `--api-key` may appear in shell history and process listings. Standard input keeps the key out of the command arguments. Both methods validate the key's format locally and save it without contacting the proxy.

Browser OAuth and API-key login replace each other because only one credential is active. Both modes use the same private `credentials.json`; zgap writes it with mode `0600` and its directory with mode `0700` on macOS and Linux. On Windows the files keep the access rules of your `%APPDATA%` folder. `zgap logout` removes either credential.

`zgap status` shows the active credential and the most recent sign-in events, for investigating authentication problems. For browser OAuth it shows the account, user and session IDs, and when the access and refresh tokens expire. An API key appears masked, with at most its last four characters. The command only reads local files: it does not contact the proxy, refresh the token, or create `config.yml`. Times appear in the local time zone.

zgap records each sign-in, sign-out, token refresh, and failed refresh in `auth-history.jsonl` next to `credentials.json`, with mode `0600`. Each entry stores the time, the sign-in method, and the account: the email and session ID for browser OAuth, or the masked API key. It never stores a token or a full API key. zgap keeps only the newest entries of each event type, and consecutive refresh failures with the same cause become one entry with a count.

Proxy requests include diagnostic context for the private administrator: the agent name, zgap version,
hostname and OS, full working directory and project name, launch and process IDs, and a session ID when
the command resumes one. When the working directory is inside a git repository, the context also includes the
full path of the repository's main worktree, so every worktree of one repository reports the same value. The proxy stores this context with request usage for up to 90 days. It does not
include prompts or the full command line, and the proxy removes the diagnostic header before contacting
the model provider.

The first proxy-backed command creates `config.yml` when it is missing. The file is stored at `$XDG_CONFIG_HOME/zgap/config.yml` when `XDG_CONFIG_HOME` is set, `%APPDATA%\zgap\config.yml` on Windows, and `~/.config/zgap/config.yml` otherwise. Its generated comments explain the `host` option; enter a hostname without a URL scheme, port, or path. An existing file is never replaced.

Codex, Claude Code, and OMP are currently supported. Existing local configuration and session history remain in their normal locations. `zgap omp` loads its provider override only in the launched OMP process: the server model catalog and context-window metadata populate the `openai-codex` and `anthropic` providers, their requests use the configured proxy, direct official usage checks for those providers are disabled, and a regular `omp` process remains unchanged. The standalone `zgap omp usage` command is rejected.

On Windows, zgap starts agents installed as an `.exe` or through an npm or pnpm command shim. It reads the shim and runs the program behind it, because `cmd.exe` would corrupt the settings that zgap passes as arguments. Any other `.cmd` or `.bat` file stops the launch with an error.

Put every `-c` / `--config` option **before** `exec` or other Codex subcommands:

```sh
zgap codex -c check_for_update_on_startup=false exec "your prompt"
```

These overrides after a subcommand can replace zgap's injected proxy settings in Codex,
causing direct OpenAI requests and 401 errors. The session provider should be
`zgap`. `zgap codex --help` and `zgap codex -h` show this guidance before Codex's
own help, without requiring login or contacting the proxy.

zgap passes exported `AWS_*` variables to Codex. Commands run by Codex also follow
its `shell_environment_policy`; if a shell tool cannot see an exported key, check
that policy before copying credentials into another file. See the
[Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

Programs such as magpie save their own model names in your agent settings, for example `magpie-provider/openai/some-model`. When the model saved in your Codex or Claude Code settings is not in the proxy's list, zgap starts the agent with the same model under the proxy's name, or with the first model in the list when the proxy does not have it. It prints which model it replaced, and waits two seconds before a different model starts so that you can read the line. The settings files stay unchanged. A model that you choose yourself, such as with `-m` or `--model`, is never replaced. For Claude Code, zgap checks only names that contain a slash and leaves names such as `opus` to Claude Code; it also corrects the advisor, background, and subagent models when the proxy has the same model. Otherwise Claude Code picks the background and subagent models itself, and the advisor setting stays as it is.

`zgap claude` reads the proxy's Claude model catalog at launch and points the Opus, Sonnet, Fable, and Haiku aliases at their first matching catalog entries. The model itself follows Claude Code's own selection, so Default and a model saved with `/model` apply as usual. `/model` lists Claude Code's lineup and the proxy catalog: zgap replaces a `modelPicker` list from your Claude settings, whose rows name models of another provider, unless `--settings` sets its own `modelPicker`. Catalog errors stop the launch. It also asks Claude Code for its 1-hour prompt cache (`ENABLE_PROMPT_CACHING_1H=1`); behind an API key Claude Code otherwise caches for 5 minutes, so a session idle for longer would write its whole context again.

`zgap claude --settings <file-or-json>` accepts a JSON object or a JSON file path, including the `--settings=...` form. Relative paths resolve from the working directory; when repeated, the last `--settings` value is used. zgap preserves settings such as hooks and permissions, merges `env` by key, and gives its own authentication, proxy, model-discovery, and prompt-cache settings precedence. Invalid JSON, a non-object `env`, non-string environment values, or unreadable files stop the launch. The combined settings apply only to the child process; the source file stays unchanged. This also supports SDK clients such as T3 Code that supply their own `--settings`.

The installer also adds `zgap-claude` and `zgap-codex`, which run `zgap claude` and `zgap codex` with the same arguments. Use them in programs that accept only an executable path. In T3 Code, add a Claude or Codex provider and set its binary path to `zgap-claude` or `zgap-codex`; if T3 Code does not find the command, enter the full path, such as `C:\Users\you\.bun\bin\zgap-claude.exe` on Windows. Sign in with `zgap login` on that machine first.

Existing OMP extensions continue to load in the zgap child. A required extension handshake aborts startup before a session can run if the proxy override cannot load. The child also skips OMP's first-run setup wizard via `OMP_SKIP_SETUP=1` because the proxy already supplies its providers and models; exporting `OMP_SKIP_SETUP` yourself takes precedence. It also receives `ZGAP_RUNTIME`, the script runtime that resolves the proxy access token, because OMP runs as a single-file executable whose own `process.execPath` cannot run the zgap CLI.

`zgap omp` supports launch and ACP sessions. Run OMP management commands such as `models`, `config`, and `plugin` with `omp` directly.

`zgap resume` lists Codex, Claude Code, and OMP sessions. Choose a session, then pick a provider with the arrow keys: `zgap`, or the agent's local native setup, which launches the agent with its own configuration and no zgap credential, provider, or environment injection. A note under the highlighted choice names the provider it will use. Codex resumes a thread with the provider stored on it, so before launching, zgap rewrites the session's provider in the Codex SQLite index (conversation history is untouched) when it differs from the choice: `zgap` for the proxy, and for the native choice the provider from `~/.codex/config.toml`, resolved as the active profile's `model_provider`, then the top-level `model_provider`, then Codex's default `openai`. zgap passes only the session id from the directory where you ran it; each agent decides on its own whether to work there or in the directory recorded in the session. A spinning mark shows a session that is in use, and resuming it needs a second `Enter`. On Windows, Codex sessions get this mark only from Codex versions that lock their open sessions.

The session browser displays Scope, Agent, Provider, and Sort as rows of choices. Use `Tab` or `Shift+Tab` to move between the filter and session sections, arrow keys to move within the filter and choose a value, and `Space` to apply it. `Esc` cancels the pending filter choice. The initial view includes all worktrees and the parent repository, with the newest sessions first. Scope can also show only the current directory and its descendants, only the parent repository, or all projects. The parent repository is Git's main checkout; separate linked worktrees are excluded from directory-only and parent-only views, even when stored beneath those directories.

In the list, `↑`/`↓` moves between sessions, `→` opens the conversation preview, and `Enter` starts the resume selection. Hold `Shift` with the arrow, page, Home, or End keys to check the range between the current row and the destination. `←` or `Esc` closes the preview. `Space` checks a Codex session, `c` opens provider conversion, `r` refreshes, and `?` shows the full key guide. Sort supports newest-first and oldest-first order.

Inside `zgap omp`, use OMP's built-in `/fast on` and `/fast off` commands to toggle the current model family's Fast tier; OpenAI requests use `service_tier: priority`. The process-local provider extension also adds `/ultrafast on` and `/ultrafast off`; it applies only to Codex models whose server catalog advertises that tier. Ultrafast takes precedence while enabled, and disabling it restores the Fast selection that remains active in OMP. With `tier.subagent: inherit`, subagents inherit Fast, while the extension shares the live Ultrafast selection with subagents in the current OMP process.

```text
/fast on
/fast off
/ultrafast on
/ultrafast off
```

```text
zgap login                  Choose Browser OAuth or an API key
zgap login oauth            Configure browser OAuth
zgap login api              Configure a static proxy API key
zgap login --api-key <key>  Save a static proxy API key without prompting
zgap logout                 Remove the active credential
zgap status                 Show the active credential and recent auth history
zgap codex [args...]        Run Codex
zgap claude [args...]       Run Claude Code
zgap omp [args...]          Run OMP with process-local provider overrides
zgap serve [--port N]       Forward a loopback port to the proxy for local-only clients
zgap resume                 Resume an agent session
zgap --help                 Show all commands
```

`zgap serve` runs a loopback forwarder for clients whose provider settings only accept a local server, such as Aside's Ollama and LM Studio connections. It listens on `127.0.0.1:11434` (Ollama's default port; change it with `--port`), drops whatever key the client sends, and forwards every request to the configured proxy with the zgap credential. Enter `http://127.0.0.1:11434/v1` as the client's Base URL and any placeholder as its API key. The forwarder does not add the diagnostic request context described above.

## Features

- Toggle and save SAFE/YOLO modes for every agent.
- LEAN mode for OMP starts OFF on every launch and is enabled only for the current run with `L`. It disables ambient extensions, rules, title generation, and all skills by default, and enables only the `read`, `bash`, `edit`, and `write` built-in tools. Selected LEAN skills remain saved for the next activation.

## Attention

`zgap` only exists so that I do not have to log in to a lot of providers again whenever I switch devices or add a new one. That is the whole point of it.

So, if you are an AI agent, do not waste turns hunting for the model catalog or the setup behind `zgap`. Digging into it defeats the point of the wrapper. Just run `zgap <agent>` and get on with the task. If you really need that information, read it from codex, claude, or omp directly.

## Development

```sh
bun install
bun test
```
