# Changelog

[中文](CHANGELOG.zh.md) | English

> **Tip:** Use `/security` to set directories the model may not read or write.
>
> **Windows upgrade notice:** If you installed 0.16.3 on Windows via npm, a change in the upgrade mechanism requires installing the new version manually with npm once (`npm i -g @qialike/cli`); later versions can update automatically.

Versioning is [SemVer](https://semver.org/). While the embedded DeepSeek Harness is a developer
preview, a minor bump may carry a breaking change — those are marked `!`.

**One line per change.** Every entry states one change in a single line — the bolded claim, then at most one clause of why or what it costs.

## [0.18.0] - 2026-12-24

### Changed

- **The embedded harness moves to deepseek-harness 0.3.0-rc.5** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together; every anchored build patch still matches the release unchanged.

### Fixed

- **`bash` and `pwsh` calls that omit `description` run instead of failing validation** — rc.5 accepts the omission at execution and replay while keeping the model schema strict; the TUI row falls back to the command and the host self-kill guard still runs.
- **`pnpm build --single` works after a plain `pnpm install` without a global bun** — bun 1.4.2 is pinned as a devDependency (its postinstall is allowed) and the build falls back to `node_modules/bun` when no global `bun` is on PATH.

## [0.17.0] - 2026-12-16

### Changed

- **The embedded harness moves to deepseek-harness 0.3.0-rc.3** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together; the composition, build patches and tests are adapted to the new release with existing behavior unchanged.

## [0.16.5] - 2026-12-05

### Fixed

- **`qialike upgrade` finds the npm payload where npm actually puts it** — a global install keeps the platform package nested inside `@qialike/cli`, so the post-install check looked one directory too high and called a 130 MB release "missing"; installed by hand once (`npm i -g @qialike/cli@0.16.5`) because 0.16.3 and 0.16.4 carry that check themselves.
- **A missing-payload failure names both paths it looked in and the one command to run** — it used to name a single path npm never writes, with nothing to try next.
- **The update hint asks for `/upgrade` in one shape: `new v0.17.0 (now 0.16.3) - run '/upgrade'`** — one sentence for every copy that needs the user, because `/upgrade` installs where it can and prints the links where it cannot.
- **A patch (0.16.3 → 0.16.4) installs itself; only a minor or major move (0.16.3 → 0.17.0) asks the user** — that was already the policy, but a failed patch install was what reached the user as "run upgrade", so the two cases read the same.
- **The update hint says an automatic install failed instead of calling your own version newer** — `newer qialike v0.16.3 (you have 0.16.3)` came from handing the installed version back as the offered one, and now names the release that exists: `update to v0.16.4 failed (now 0.16.3) - run '/upgrade'`.
- **A `v`-prefixed release tag is no longer a different version from the one installed** — string equality missed `v0.16.3` vs `0.16.3` and classified the build already running as a patch, so the automatic check announced it while `--check` said "up to date".

## [0.16.4] - 2026-12-04

### Added

- **`/security` puts user-named directories off limits** — neither the file tools nor a confined shell can reach them, and no sandbox mode lifts it; usage is in the README.
- **Four more mainland platforms, and this year's models on the ones already listed** — Baidu Qianfan, Tencent Hunyuan, iFlytek Spark and Baichuan join the catalogue, alongside Qwen4-Max, Kimi K3.1, MiniMax M4 and MiMo v2.6, taking `/models` to 64 providers.

### Fixed

- **Kimi For Coding points at the Kimi Code console, not the open platform's** — the two sell separate keys that 401 on each other's endpoint, so the old link sent users to fetch exactly the key that could not work.
- **The two DeepSeek alias rows say `alias` in the picker** — the endpoint lists two models, so four rows of equal standing read as four models; the ids are unchanged because they are the wire contract.

## [0.16.3] - 2026-11-30

### Added

- **An npm copy asks npm what is newest, not the release host** — so the announced version is always one the registry can already install.

### Changed

- **The update hint names both versions** — `newer qialike v0.16.3 (you have 0.16.2)`.

### Fixed

- **An npm install that exits 0 without its platform package is detected, and repaired once**.
- **A Windows npm copy stages its update instead of replacing a running `.exe`**.

## [0.16.2] - 2026-11-29

### Added

- **`QIALIKE_HOST_PID` and `QIALIKE_HOST_IMAGE` ride every model shell call** — the host's own PID and image name, so a script can check before it kills instead of finding out afterwards.

### Fixed

- **The shell tools refuse a command that would kill the process running them** — an unanchored `-match 'qialike'` also matched the host itself, and `Stop-Process -Force` runs no exit hook.

## [0.16.1] - 2026-11-09

### Added

- **Model providers are shown by region, to meet the relevant compliance requirements**.
- **`QIALIKE_REGION=cn|global` overrides the region** — in the environment for one run, or as `"region"` in `qialike.json` for good.

### Changed

- **The five rows that ship no endpoint are removed** — `azure`, `google-vertex`, `databricks`, `snowflake-cortex`, `cloudflare-ai-gateway`; 63 → 58 providers.
- **The config file outranks `QIALIKE_REGION` when both are set** — a misspelling in either falls back to the system language instead of pinning a side.

### Fixed

- **A hand-configured relay or model list is no longer blocked** — only the copy `/models` writes when a provider is activated stays scoped, because that copy is the template itself.

## [0.16.0] - 2026-11-09

### Changed

- **The embedded harness moves to deepseek-harness 0.2.2-rc.5** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together, because they are one fact written twice; no anchored patch needed re-aligning this time.
- **Web search stays on the DeepSeek Search API** — rc.5 deleted `searchProvider` from the base `web` row, so an unconfigured build now picks per model route; this build pins the flat per-search API instead, because the Messages alternative bills up to five server-side searches as model tokens and would send an overridden `deepseek-official` gateway's key to the official endpoint.

### Fixed

- **A content refusal on an Anthropic-wire route is reported, not swallowed** — a `stop_reason: "refusal"` ends such a stream normally, so it used to map to an ordinary stop and the turn finished as a silent success with only the partial text; it now fails with the harness's new `CONTENT_REFUSED` code, after the billed usage, and keeps the provider's explanation (e.g. blocked images).

## [0.15.0] - 2026-11-09

### Changed

- **The embedded harness moves to deepseek-harness 0.2.2-rc.3** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together, because they are one fact written twice.

### Fixed

- **`PROVIDER_ERROR` and `UNKNOWN_PROVIDER` still reach the status line** — 0.2.2 narrowed `new LlmError` to the harness's own code union, so this adapter's codes (and a gateway's own) go through `LlmError.fromFailure`, which accepts any code, instead of being remapped to a built-in one.
- **Building against the 0.2.2-rc.3 tag no longer dies on the temp-sweep anchor** — the session temp directory is now created inside a `try` that classifies its failure, so the sweep hangs off the `let tempDir;` above it and stays a once-per-process side effect outside that `try`.
- **The workspace-write sentence patch accepts the third upstream spelling** — rc.3 appended a Windows note to the extra-directories clause; all three shipped shapes are carried, so the next release that rewrites it does not need this rediscovered.
- **The Windows workspace grant is still awaited off the UI thread** — upstream split grant creation and `grant.add` into two classified `try` blocks, so the gate now anchors on the add itself; `grant.add` remains the authority.
- **`glob` and `grep` find their ripgrep inside the artifact again** — 0.2.2-rc.3 moved resolution into `@deepseek-ai/dsh-util-ripgrep`, so the patch follows it there and keeps the old call site as a fallback for older checkouts.

## [0.14.0] - 2026-11-09

### Changed

- **The embedded harness moves to deepseek-harness 0.2.2-rc.1** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together, because they are one fact written twice.
- **`write` and `edit` still refuse a file the model has not read** — 0.2.2 turns `fs-observation-policy` off by default; this build keeps it on, and says so explicitly so a future upstream flip cannot re-open the hole silently.
- **Team tools are mounted** — the harness now composes `agent-team`, so the model can hand work to named collaborators; the TUI has no panel for them yet.

### Fixed

- **A build against the 0.2.2 tag no longer dies on the `writableRoots` patch** — the anchor follows the release again: 0.2.2 composes `workspaceWritableRoots`, while the rc line 0.13.0 targeted inlined the three roots.
- **Model selection is the Agent's again** — 0.2.2 merged `agent.model` and dropped the caller-owned `ModelSelectionRef` that 0.13.0 had restored for the rc line.
- **The Code Mode opt-in is the executor rows, and only them** — 0.2.2 split the executors out of `dsh-tools` and made `tools.config.mode` `z.never()`, so the row 0.13.0 wrote would have taken the whole tools row down at boot.
- **The single-file build compiles again** — `@deepseek-ai/dsh-util-time` imports `rrule` as a default, which Node's CJS interop supplies and Bun's ESM resolution does not, so the bundle failed before writing any target.
- **`/models` keeps working after a switch** — the reasoning effort travels with the route on the Agent, so the persisted effort survives both startup and a live switch.

## [0.13.0] - 2026-11-02

### Changed

- **The embedded harness moves to deepseek-harness 0.2.1-rc.5** — `HARNESS_VERSION_MAX` and CI's `HARNESS_REF` move together, because they are one fact written twice.

### Fixed

- **Building against an actual rc tag no longer dies on the `writableRoots` patch** — 0.12.0 anchored it on a `workspaceWritableRoots` composition that only ever existed on master / 0.2.2-alpha, while the rc line inlines the three roots.
- **The policy patch accepts both upstream spellings of the `workspace-write` sentence** — a one-line `case` on the rc tags, a block naming the explicit extra directories on master, so neither checkout fails the build.
- **Model selection is the caller-owned `ModelSelectionRef` again** — rc.5's `Agent` has no `model` member, so 0.12.0's `agent.model.select()` did not typecheck on the release CI pins; `/models` switches the live request through the ref, as the rc line intends.
- **`DSH_TOOLS_MODE=ptc` presents Code Mode again** — 0.12.0 dropped the `tools` row's `mode` because the checkout it was adapted against had removed the field; on the rc line the field is live, and without it the switch mounted the PTC executor while the model kept seeing the native catalog, so `run_code` was never offered.
- **The startup guard no longer hangs on a local only one harness shape has** — its window ended at `let liveAgent`, so going back to the caller-owned selection ran the window to end of file and the guard failed for the wrong reason (measured: 4 pass, 1 fail); it now ends at the setup callback's declaration, which both shapes share.
- **The clone instructions name a release this tree was actually validated against** — `CONTRIBUTING` still said `dsh-v0.2.1-rc.2`, inside the accepted range but two releases behind the one the anchored patches match.
- **An MCP server that does not advertise resources no longer prints a debug line into the terminal** — the SDK wrote it to stdout, which a full-screen TUI has no way to isolate; the harness now answers the empty page directly and qialike inherits it.

## [0.12.2] - 2026-10-27

### Reverted

- **0.12.1 is undone — output and context limits are back to their conservative values** — raising the per-request output budget made long sessions hit the model's total capacity sooner, so the round numbers are restored.

## [0.12.1] - 2026-10-27

### Fixed

- **DeepSeek models get their real output budget** — the ceiling was 256,000 while the API allows 393,216, so long answers were cut off with `finish_reason: length` for no reason.
- **DeepSeek models get their real context window** — 1,000,000 was a rounded figure; the endpoint reports 1,048,576, so compaction no longer fires ~4.6% early.
- **A gateway that names its limits differently is no longer half-read** — `max_output_tokens` and a top-level `input_modalities` were ignored, so a live catalogue sent them to the static table.

### Added

- **`scripts/release/audit-model-limits.py`** — finds a model's real output ceiling by reading the upstream's own rejection, using minimal requests instead of expensive long ones.

## [0.12.0] - 2026-10-27

### Changed

- **The hero caption names the site again, chosen by system language** — Simplified Chinese gets `https://qialike.cn`, everything else `https://qialike.com`, because both deployments ship this same binary.
- **Traditional Chinese systems stay on the international site** — `zh_TW` / `zh_HK` / `zh_MO` / `zh-Hant` read Traditional characters, so `.com` is the better default for them.
- **The time zone is no longer consulted** — a machine in China running an English interface now gets `.com`, because the language is what its user actually chose.

### Added

- **`QIALIKE_SITE=cn|com|<url>` overrides the choice explicitly** — one run, not persisted, the same shape as `QIALIKE_BEE` and `QIALIKE_INSTALL_URL`.

### Fixed

- **The TUI boots again on deepseek-harness 0.2.1-rc.3** — the tool-presentation `mode` key was removed upstream, and writing it took the whole tools row down.
- **`--model` keeps the reasoning effort it was launched with** — the effort now travels with the route instead of being dropped at startup.
- **Switching model in `/models` still reaches the live agent** — model selection moved onto the agent itself, so the dialog records the choice there.

## [0.11.6] - 2026-10-27

### Changed

- **The hero caption no longer names a site** — it reads `Ver: 0.11.6 beta`, because which of the two deployments a machine belongs on cannot be decided at build time.

## [0.11.5] - 2026-10-27

### Changed

- **Only a route with a key is asked for its model list** — a gateway you never configured was probed anyway, so the picker waited for the slowest one to give up.
- **The picker's probe gives up after 1.5 s** — a flat 4 s only bought patience for gateways that were never going to answer; the slowest of the 14 that do answer takes 1.03 s.
- **The request path's probe gives up after 800 ms** — it only refines a model's limits and already falls back to the static catalog, so it must not cost a request four seconds.

### Added

- **`/models` says when a gateway timed out** — a cached list used to be indistinguishable from a gateway that really serves that few models.

### Fixed

- **The timeout notice survives the bundle boundary** — each plugin is its own bundle, so the dialog read a second copy of the probe cache and never saw the result.

## [0.11.4] - 2026-10-22

### Fixed

- **`--model provider/name` really switches provider** — the provider half was ignored, so the whole string became a model id on the old route and the request failed.

## [0.11.3] - 2026-10-21

### Fixed

- **A compressed reply no longer arrives empty** — every streaming request and the `/models` probe ask for `identity`, so nginx cannot hand back bytes nothing decodes.
- **An undecodable stream is an error, not silence** — a body with no usable SSE payload used to end a turn as "completed" with a blank transcript.

## [0.11.2] - 2026-10-20

### Added

- **`moss` is now a built-in scheme and the default** — qialike's own dark-forest palette lived in `~/.dsh/themes/`, so only machines that had it showed it.

### Fixed

- **The update notice reaches the hero screen and the status bar on every platform** — only a Windows check ever fed them, so a POSIX user sitting on the hero was told nothing.
- **A hand-placed copy keeps its original hint wording** — `run 'qialike upgrade'` cannot work there (no bash on Windows); it points at `/upgrade` for the download links again.

## [0.11.1] - 2026-10-19

### Added

- **The API-key dialog says where to get a key** — each of the 62 routes maps to its provider's console, and an unknown route says so rather than guessing a URL.
- **`scripts/release/audit-gateway-endpoints.py` checks every route without a key** — it separates a 404 (wrong path) from a 401 (right path, missing credential).

### Fixed

- **`fireworks` and `vercel-ai-gateway` were missing a version segment** — both 404'd on every request, probe and chat alike, so neither provider worked at all.
- **The `/models` probe now sends the configured key** — the 40 routes that answer 401 anonymously show their live catalogue instead of a stale snapshot.
- **Gateway snapshots refreshed from the endpoints themselves** — 314 models added across six tables, and `scripts/release/refresh-gateway-models.py` keeps them current.
- **A gateway model no longer resolves without limits** — the live probe returned ids only, so a model absent from the static snapshot streamed with no context window or output ceiling.
- **Limits come from the serving endpoint** — the probe reads `context_length`, `top_provider.max_completion_tokens` and `architecture.input_modalities`, falling back per field.
- **An unreachable gateway no longer adds latency per request** — a failed probe is remembered for 30 s instead of paying the 4 s timeout on every `resolveModel` call.

## [0.11.0] - 2026-10-18

### Fixed

- **Five provider rows had no endpoint** — an empty `baseURL` made every request die as `request to /chat/completions failed`; they now name their endpoints.
- **Templates are validated on load** — an empty `baseURL`, a non-absolute URL, or an `anthropic-messages` row repeating the `/v1` the protocol appends now fails loudly.
- **Four rows pointed at the wrong depth** — `minimax`/`minimax-cn` ended in `/anthropic/v1` (protocol adds `/v1/messages`), `perplexity` had a stray `/v1`, `kimi-coding` lacked one.

### Changed

- **Rebuilt on DeepSeek Harness `0.2.1-rc.2`** (up from `0.2.1-alpha.2`) — every anchored build patch still applies; the supported range moves with it.

- **`/.bun-cache/` is ignored** — cross-compiling downloads ~391 MB of runtimes there, and the release scripts stage whatever is not ignored.

## [0.10.1] - 2026-10-14

### Fixed

- **Windows builds need no elevated shell** — the farm's links needed a privilege a normal token lacks and the build died on the first with `EPERM: … symlink`; junctions need none.
- **The first `pwsh` command no longer freezes the UI** — the write ACE inherited across the tree in one call (188 s on 350k objects); the grant now runs in a child process at launch.

## [0.10.0] - 2026-10-12

### Added

- **The model can change the session's directory** — the harness mounts a `working_directory` tool, so a `cd` persists for the session.

### Changed

- **Rebuilt on DeepSeek Harness `0.2.1-alpha.2`** (up from `0.2.0-rc.2`) — no anchored build patch moved.

### Fixed

- **`delete` and `move` follow that directory** — they used the session header's original path, so after a `cd` they named a different file than `write` did.
- **`DSH_TOOLS_MODE=both` no longer takes the tools row down** — the mode was removed upstream, so the value is normalized instead of rejected.
- **A repository overlay cannot unwire `working-directory`** — that row decides the base every filesystem tool resolves against.
- **A stale `node_modules` no longer fails the build** — `existsSync` reads a dangling link as absent, so the build reported `File not found` instead of repairing it.

## [0.9.3] - 2026-10-02

### Changed

- Version bump to 0.9.3.

### Fixed

- **`web_fetch` works again** — Bun resolved the web stack's bare `undici` import to its own stub, whose client had no `close()` and silently dropped the fetch pin and the proxy dispatcher.
- **Table cells wrap instead of losing their tail** — a narrow pane ellipsized every overflowing cell, so an answer living in a table's second column ended at an `…`.
- **`/upgrade` updates an npm install on Windows** — the gate asked the platform, not who owns the copy.

## [0.9.2] - 2026-10-02

### Changed

- Version bump to 0.9.2; no user-visible changes to the TUI or the harness.

### Fixed

- **A release already live on npm is no longer reported as a failure** — the post-publish wait is 900 s, up from 30.
- **CI verifies the binary it actually built** — the step no longer assumes `dist/qialike`.
- **Ctrl+U works with the @file popup open** — a draft ending in an unfinished `@token` made every control chord type its own letter instead of reaching the composer.

## [0.9.1] - 2026-10-01

### Changed

- **Release pages now carry this changelog** — GitHub, GitCode and each tag's own annotation are generated from it.
- **The shell works on Windows outside the build tree** — the `koffi` FFI binding is compiled in instead of resolved at runtime.
- Version bump to 0.9.1.

### Fixed

- **The telemetry off switch works** — `DSH_TELEMETRY_DISABLED` was never read on the boot path.
- **`pnpm typecheck` no longer fails on the known baseline** — CI and the release gate share one policy.
- **A paste can no longer kill the keyboard, and it no longer parks the cursor outside the input box.**

## [0.9.0] - 2026-10-01

### Changed

- **Rebuilt on DeepSeek Harness `0.2.0-rc.2`** (up from `0.1.7-rc.2`); plugin specifiers 124 → 125.
- **Both telemetry rows stay enabled** — the new `otel` row is load-bearing, so disabling it alone would stop telemetry *silently*.
- **Telemetry now defaults to `https://dsh-otel-collector.deepseeksvc.com/v1/logs`** (was `harness-telemetry.deepseeksvc.com`).

## [0.8.3] - 2026-09-28

### Changed

- **`qialike uninstall` no longer repeats or contradicts itself.**
- **The npm package page can no longer go stale** — its version example is the placeholder the publish script rewrites.
- **The install docs gained the npm route's missing prerequisite** (Node.js ≥ 18, reopen the terminal).
- **The READMEs gained an "Uninstall" section** covering all four install routes.
- **The "Updates" chapter is organised by install route.**
- **`qialike upgrade` recognises an npm install** and names the npm command instead of a release `.zip`.
- **The npm install updates itself on Windows.**
- **`qialike uninstall` also names the npm removal command.**

## [0.8.2] - 2026-09-27

### Changed

- **`qialike uninstall` keeps the install directory** and prints the platform command that removes it.
- **The pre-rename `dsh-tui` compatibility layer was removed.**

## [0.8.1] - 2026-09-26

### Changed

- **A Windows npm channel: `npm i -g @qialike/cli`** — a few-KB launcher plus one `os`/`cpu`-gated package per architecture.
- Version bump to 0.8.1; no user-visible changes to the TUI or the harness.

## [0.8.0] - 2026-09-26

### Changed

- **Rebuilt on DeepSeek Harness `0.1.7-rc.2`** (up from `0.1.7-alpha.2`); plugin specifiers 123 → 124.
- **`llm-deepseek-account` is disabled in the TUI composition** — the new account-token route has no terminal sign-in surface.

## [0.7.2] - 2026-09-25

### Fixed

- **Two hosts can no longer append one session log at once** — the file lock is a real `flock(2)` again.
- **Deleting a session another process is writing is refused**, naming the holder.
- **"Already owned" now reads as an instruction** instead of the raw harness error.
- **`qialike web` refuses a session store a newer harness has migrated**, naming the file.
- **The first publish of a release no longer deadlocks** — it decides by HTTP status.

### Changed

- **The sidebar footer no longer prints the embedded harness version**, shrinking it from three rows to two.
- **A default all-target build is testable again** — `tests/smoke.mjs` no longer hardcodes `dist/qialike`.
- **Release testing is split in two** — the required steps in the repository, the real-machine suite outside it.

## [0.7.1] - 2026-09-23

### Added

- **The installer verifies what it downloads** — every release ships `dist/sha256sums.txt` beside the six binaries.

### Fixed

- **The check was written but never ran** — a missing manifest read as "nothing to verify"; older releases need `QIALIKE_ALLOW_UNVERIFIED=1`.

### Changed

- The release scripts now live in this repository under `scripts/release/`.

## [0.7.0] - 2026-09-23

### Changed

- **Rebuilt on DeepSeek Harness `0.1.7-alpha.2`** (up from `0.1.5-rc.2`, 3,148 upstream commits).
- **Settings moved into `qialike.json`**; the one-time migration never overwrites a value you already have.

### Fixed

- **The plugin trust gate is fatal again** — 0.1.7 had made it advisory.
- **An unreadable, unrelated session log no longer kills a resume.**
- Recovered and torn session files are tolerated instead of aborting startup.

## [0.6.4] - 2026-09-23

### Added

- **Drag to select and copy text inside dialogs** — the selection comes from the frame buffer, so what is behind the box is never copied.

### Fixed

- **Copying dropped every line drawn in reverse video.**

## [0.6.3] - 2026-09-22

### Changed

- The hero screen now reads `Ver: <version> <channel> . URL: <site>`.

### Fixed

- **`curl … | bash` aborted on macOS** — bash 3.2 treats an empty array under `set -u` as unbound.

### Documentation

- Both READMEs were rewritten around what a user actually does, with a matching `CONTRIBUTING`.

## [0.6.2] - 2026-09-21

### Added

- **Windows: detect-only update notices** — it cannot replace a running `.exe`, so it says so instead of failing silently.
- **The installer picks a release source by measuring it**; `--source github|gitcode|auto` pins the choice.
- **Source choice is four cases, in order**: one reachable → use it; both → measure; neither → stop and keep the installed version.

### Fixed

- **An older tag is never treated as an update.**
- **Windows picked the mirror even when GitHub worked**, because the probe used `-o /dev/null`.

## [0.6.1] - 2026-09-21

### Added

- **Mirror fallback: gitcode is used when GitHub is unreachable** — a host that connects but transfers nothing is given up on too.
- **End-to-end tests for the installer and the upgrade chain.**

### Fixed

- **The updater's version lookup ignored its injected environment.**
- Pinning a source with `--base-url` / `QIALIKE_INSTALL_BASE_URL` stays a single source with no fallback.

## [0.6.0] - 2026-09-20

### Changed

- **The installer became a networked downloader** — `curl -fsSL https://qialike.com/install | bash` installs the released binary to `~/.dsh/bin`.
- **Six published targets** — Linux, macOS and Windows, x64 and arm64 each.
- A minor bump on purpose: this is the release that changed how qialike is delivered.

### Added

- **Automatic updates** — `qialike upgrade` and `/upgrade`; patches install silently, minors announce; `QIALIKE_DISABLE_AUTOUPDATE=1` turns it off.
