# AGENTS.md

## Guardrail

- This is a public repository. Do not expose any identical information except the domain `ai-proxy.zz.gg`. Even in this domain, you can only expose these:
  - Login protocol
  - Identity, Usage Information
  - LLM protocols (like openai-compat, anthropic-compat and etc)
- NEVER do hard-coding model ID. Model ID changes everymonth, so need to be very flexibile and the server should handle it rather than client(`zgap`) handles it.

## Project Map

- `bin/zgap.mjs`: Bun executable entrypoint.
- `bin/zgap-claude.mjs` and `bin/zgap-codex.mjs`: per-agent commands for programs that accept only an executable path; `src/agent-command.mjs` runs both.
- `src/cli.mjs`: command dispatch, help, installation detection, and start screen wiring.
- `src/login.mjs` and `src/credentials.mjs`: browser OAuth, private credential storage, and the auth history.
- `src/status.mjs`: the read-only `zgap status` report.
- `src/config.mjs`: strict `config.yml` parsing and agent proxy host normalization.
- `src/preferences.mjs`: persistent local launch-mode preferences.
- `src/catalog.mjs` and `src/codex.mjs`: Codex-specific discovery, ephemeral catalog assembly, and launch arguments.
- `src/models.mjs`: the model saved in an agent's settings and its replacement when the proxy does not list it.
- `src/executable.mjs`: agent lookup on PATH, Windows command shim resolution, and the agent process lifecycle with signal forwarding.
- `src/claude.mjs`: Claude Code launch arguments, inline settings, and child environment cleanup.
- `src/omp.mjs`: OMP authentication/version gates, process arguments, and process-local extension loading.
- `src/omp-skills.mjs`: read-only OMP skill discovery for the LEAN selector.
- `src/serve.mjs`: `zgap serve`, the loopback forwarder that attaches the zgap credential for local-only clients.
- `src/omp-provider-extension.mjs`: process-local OpenAI Codex and Anthropic transport/auth definitions.
- `src/omp-provider-compat.mjs`: explicitly marked OMP 18.0.3 compatibility workarounds for additive fail-closed loading, provider ownership, and usage suppression.
- `src/sessions.mjs`: Multi-agent session discovery and shared history parsing.
- `src/tui/`: OpenTUI start screen and locale resources.
- `test/`: Node test-runner suites executed by Bun.

## Commands

- Install with `bun install`; keep `bun.lock` as the only dependency lockfile.
- Run all tests with `bun test`.
- Run a focused suite with `bun test test/task3.test.mjs` or `bun test test/zgap.test.mjs`.
- Check the executable help with `bun bin/zgap.mjs --help`.
- Use Bun for package installation and scripts. Do not use npm, pnpm, or yarn to change dependencies or lockfiles.

## Runtime and Modules

- Use the Bun runtime declared by `package.json`; keep the executable shebang and `.mjs` ESM modules.
- Use `node:*` built-ins and existing dependencies before adding packages.
- Keep repository-owned defaults in source modules, not new environment variables.

## Runtime Configuration

- `config.yml` supports only `host`; reject unknown keys and values containing a scheme, port, or path.
- Keep `ai-proxy.zz.gg` as the source-owned default when `config.yml` is absent.
- Apply the configured host to login, refresh, JWT identity validation, the model catalog, agent APIs, and health checks.

## Child Agent Runtime

- OMP on PATH is either a `#!/usr/bin/env bun` script or a Bun single-file executable. Treat both as valid targets and never assume one form.
- Never derive a script runtime from `process.execPath` inside a child agent. Under the single-file executable it resolves to the agent binary, so running it relaunches the agent instead of the zgap CLI and yields an empty credential. `runOmp` passes its own runtime in `ZGAP_RUNTIME` for this reason.
- Verify credential-command and launch changes against both OMP forms. The npm script alone does not prove the single-file executable works.
- A spawned child receives only descriptors 0-2; an inherited credential descriptor never reaches OMP by itself. `zgap omp --credential-fd` therefore reads the descriptor in the parent and re-delivers the key through an explicit pipe on descriptor 3 announced by the extension-owned `--zgap-credential-fd` flag. Keep every credential read in that mode off `process.env` and off the credential path.

## Windows

- Find and start agents only through `src/executable.mjs`. Never spawn a `.cmd` file or build a `cmd.exe` command line for an agent: Bun refuses the first, and the second corrupts JSON and TOML arguments.
- Do not send a signal to an agent on Windows. The console already delivers Ctrl+C to it, and `kill()` there ends the process without cleanup.
- Write credential and preference files only through `writePrivateJson` or its helpers in `src/credentials.mjs`, which wait for a reader that blocks the replacement.
- Windows has no `lsof`. `src/sessions.mjs` finds open Codex sessions through the lock files that Codex holds.
- Keep `install.sh` and `install.ps1` equivalent: change both when an install step changes.
- Keep the per-agent commands as package `bin` entries. Bun installs them as `.exe` files on Windows, and T3 Code cannot start Claude Code from a `.cmd` wrapper.
- Verify Windows changes on a real Windows machine; POSIX runs skip the `windowsTest` cases.

## Ownership Boundaries

- Keep OAuth protocol and credential-file changes in `src/login.mjs` and `src/credentials.mjs`.
- Record auth history in `src/credentials.mjs` inside the credential lock, after the credential change. Never store a token or a full API key there, and never let a history write failure change the auth result.
- Keep `zgap status` read-only in `src/status.mjs`: no proxy request, token refresh, credential lock, or `config.yml` creation.
- Keep runtime host parsing and validation in `src/config.mjs`.
- Keep persistent launch-mode state in `src/preferences.mjs`.
- Keep catalog validation and temporary-file lifecycle in `src/catalog.mjs`.
- Keep Codex process arguments and child environment cleanup in `src/codex.mjs`.
- Keep signal handling for agent processes in `superviseAgent` in `src/executable.mjs`; an agent module cleans up its own temporary files inside the function it passes there.
- Keep OMP launch gates and process arguments in `src/omp.mjs`; keep read-only skill discovery in `src/omp-skills.mjs`; keep proxy provider definitions and credential commands in `src/omp-provider-extension.mjs`; keep every version-specific workaround in `src/omp-provider-compat.mjs`.
- Keep menu rendering and keyboard handling in `src/tui/menu.mjs`; keep translations in `src/tui/locales/*.json`.
- Keep the loopback forwarder in `src/serve.mjs`; it binds `127.0.0.1` only and never forwards a client's own credential.

## OpenTUI

- Read `.agents/skills/opentui/SKILL.md` before changing `src/tui/`; use its linked docs for renderer, keyboard, and testing details.
- Preserve the alternate-screen renderer, selectable text, signal cleanup, and renderer destruction on selection, errors, and exit signals.
- Preserve the two-press Ctrl+C and Esc quit behavior within one second; a confirmed quit returns exit code 130.
- Use `orbit` as the default loading spinner and green `cli-spinners` `circleHalves` frames as the active-session indicator.

## i18n

- Use `i18next` through the existing menu translator; do not add an object-based translation system.
- Add or edit locale JSON only under `src/tui/locales/`; keep English as the fallback and preserve the existing locale keys in every file.
- Keep user-facing menu copy in the locale resources rather than hard-coding new strings in render code.

## Multi-Agent Contract

- Keep `login` credential-only: write the zgap credential path and its auth history, and do not mutate the user's Codex configuration.
- Keep agent configuration process-local: `zgap codex` injects launch arguments and a temporary catalog, `zgap claude` injects child environment and inline settings, and `zgap omp` additively loads the shipped provider override with a required extension-owned CLI flag. Regular OMP configuration, ambient extensions, and history remain active and untouched.
- Preserve each supported agent's normal local configuration and history.
- Replace an unlisted model only when it comes from saved settings, always from the server's list, and always with a printed notice for the main model. Never replace a model that the caller chose.

## Self reviewing

- Run the TUI and see how it looks visually. Fix anything that looks weird or unpolished.

## Tests and Changes

- Add behavior coverage beside the relevant existing suite in `test/` and run the focused test before `bun test`.
- Create fake agents with `installFakeAgent` from `test/harness.mjs` so the same test runs on Windows. Use `posixTest` and `windowsTest` only for behavior that the other platform does not have.
- Process start is slow on Windows, so run the suites there one file at a time with `--timeout 90000`.
- Preserve unrelated dirty files, `.agents/ai-tasks/**`, and plan files.
- Use Korean Conventional Commit titles for completed changes; stage only files belonging to the change.
