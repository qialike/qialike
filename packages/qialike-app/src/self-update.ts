/**
 * The IO half of the automatic update: which install this is, what the newest
 * release is, and how to hand the work to the installer.
 *
 * Deliberately stateless. The launcher bundle (`apps/tui-bin`, which imports this
 * through the `./src/*` export) and the app bundle (`lib/index.js`, which the
 * Cordis tree mounts) are built separately, so a module shared by both exists as
 * TWO instances in the binary. Nothing here may rely on module-level mutable
 * state — which is also why the concurrency guard is a file lock rather than a
 * flag: qialike runs as many processes, and two of them must not download and
 * install at once.
 *
 * The actual download and placement is not reimplemented here. `upgrade()` runs
 * the installer — the same script a fresh install uses — with `QIALIKE_VERSION`
 * pinning the target, mirroring opencode's `upgradeCurl`. The installer owns
 * platform naming, extraction and the `mv` that replaces a running binary.
 *
 * **Windows is detect-only EXCEPT for npm copies.** Two facts make the installer's
 * in-place replacement impossible there and neither is a policy choice: a running
 * `.exe` cannot be overwritten (the `mv` that saves a running ELF on POSIX does not
 * work on Windows), and the installer is bash, which the platform does not ship. So
 * `upgrade()` refuses the installer route on `win32` and the notice carries download
 * links instead — see `downloadUrls()`. An npm-installed copy is the exception and
 * takes {@link upgradeViaNpm}: npm is already the thing that owns those files, needs
 * no bash, and is how the user installed in the first place. `nullDevice()` and `binaryName()` exist for the same reason:
 * both are spellings that differ on Windows, and each silently broke one half of
 * the chain (the probe and the install guard respectively).
 *
 * @module @qialike/qialike-app/self-update
 */

import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { InstallMethod } from './upgrade-policy.ts'

/** The installed executable's name. */
export const BIN = 'qialike'

/**
 * The name the binary has ON DISK for a platform.
 *
 * Windows cannot run a suffix-less executable, so the release archive carries
 * `qialike.exe` there (`scripts/install.d/20-platform.sh` derives the same name
 * from the archive member). Every place that builds a path to the installed
 * binary has to use this rather than `BIN`: the guard in `upgrade()` used `BIN`
 * and therefore reported "not installed at …\qialike" on a Windows machine where
 * the file was sitting right beside it as `qialike.exe`.
 */
export function binaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `${BIN}.exe` : BIN
}

/**
 * The curl output path that discards a response body on this platform.
 *
 * NOT `/dev/null` everywhere. Measured on Windows 11 with the shipped
 * `C:\Windows\System32\curl.exe` (8.21.0), against the real release host:
 * `curl -fsS -o /dev/null -w '%{http_code} %{filename_effective}' …` answers
 * `302 /dev/null` — the request succeeds and the redirect is resolved — and then
 * exits **23**, because curl did NOT map the POSIX spelling onto the null device:
 * it tried to create the literal file `<drive>:\dev\null` and failed (`C:\dev` is
 * never created, on an administrator's account either). `-o NUL` prints
 * `302 NUL` and exits 0.
 *
 * That exit status is the whole problem: `latestFrom` only believes a tag when
 * curl exited 0, so on Windows the PRIMARY (GitHub) probe always threw its tag
 * away — measured end to end on the released 0.6.1 build, whose `--check` against
 * a GitHub-only source list answered "could not determine the newest version (no
 * network?)". It looked healthy only because the source list has a second entry:
 * the gitcode mirror's API call passes no `-o` at all, so the update was resolved
 * through the MIRROR. Requirement "GitHub first, mirror as the fallback" had
 * silently collapsed into "mirror only" on Windows.
 */
export function nullDevice(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

/** The releases directory the installer also defaults to. */
export const DEFAULT_RELEASES_URL = 'https://github.com/qialike/qialike/releases'

/**
 * Where the installer script is fetched from when upgrading.
 *
 * DELIBERATELY FIXED AT `.com`, even though the two deployments ship the same
 * binary and a mainland machine would reach `.cn` faster. The installer is not a
 * static file: it carries the list of release sources to measure, and the two sites'
 * builds have DIVERGED —
 *
 *   .com  DEFAULT_SOURCES='https://github.com/qialike/qialike/releases,https://gitcode.com/…'
 *   .cn   DEFAULT_SOURCES='https://gitcode.com/qialike/qialike/releases'
 *
 * (measured 2026-10-27: the two scripts no longer share an md5). Fetching `.cn`'s
 * installer would therefore silently drop GitHub from the upgrade path — the source
 * speed test would stop being a test. Reaching across the border for this one small
 * script is the cheaper cost, and it keeps `/upgrade` behaving identically
 * everywhere.
 */
export const DEFAULT_INSTALL_URL = 'https://qialike.com/install'

/** How much of an asset a source is asked to deliver when it is being measured. */
export const MEASURE_BYTES = 262144

/** How long one source gets to deliver that sample, in seconds. */
export const MEASURE_TIMEOUT = '8'

/**
 * How long `npm install -g` may take before it is abandoned.
 *
 * Generous, because it unpacks ~130 MB, but bounded: this runs on the startup path
 * of the automatic check, and a registry that accepts the connection and then stalls
 * must not hold the session hostage.
 */
export const NPM_INSTALL_TIMEOUT_MS = 180_000

/**
 * How long `npm view <pkg> dist-tags.latest` may take before it is abandoned.
 *
 * A registry metadata read, not an unpack — but it runs before the version is
 * announced, so a wedged npm must not delay the notice. Falling through to the
 * release host on timeout is a supported outcome (see {@link latestNpmVersion}).
 */
export const NPM_VIEW_TIMEOUT_MS = 30_000

/** What `npm view` may legitimately print as a version, and nothing else. */
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/** The mirror used when the primary release host does not answer. */
export const MIRROR_RELEASES_URL = 'https://gitcode.com/qialike/qialike/releases'

/**
 * One place releases can be read from, and how to read its newest tag.
 *
 * Two resolution shapes exist, and they differ because the hosts differ:
 * GitHub answers `<base>/latest/download/<asset>` with a 302 whose Location carries
 * the tag — free of the API's 60/hour unauthenticated limit, so it is tried first
 * and is all GitHub needs. gitcode answers that same path with an HTML page
 * (verified: 200, `text/html`, no redirect), so its tag has to come from the v5
 * releases API instead, which does answer unauthenticated.
 */
export interface ReleaseSource {
  /** The releases directory: assets live at `<base>/download/<tag>/<asset>`. */
  base: string
  /** A URL answering JSON with `tag_name`, for a host with no `latest` redirect. */
  api?: string
}

/**
 * The primary release host, then the mirror.
 *
 * Order is the whole policy: the first source that can name the newest release wins,
 * so a user who can reach GitHub keeps getting GitHub's (always the freshest) tag,
 * and one who cannot falls through to the mirror. `scripts/install.d/00-common.sh`
 * carries the same list, and `tests/self-update.test.ts` fails if the two drift.
 */
/**
 * The releases API for a host with no `latest` redirect, derived from the base
 * rather than hardcoded per repository — `<host>/<owner>/<repo>/releases` becomes
 * `<host>/api/v5/repos/<owner>/<repo>/releases/latest`. Only gitcode is known to
 * need one, so only gitcode is asked; mirrors without an API keep working through
 * the redirect, which is why an unknown host is undefined rather than an error.
 */
export function sourceApiFor(base: string): string | undefined {
  const match = /^https:\/\/gitcode\.com\/(.+)\/releases$/.exec(base)
  if (match === null) return undefined
  return `https://gitcode.com/api/v5/repos/${match[1]}/releases/latest`
}

export const RELEASE_SOURCES: readonly ReleaseSource[] = [
  { base: DEFAULT_RELEASES_URL },
  { base: MIRROR_RELEASES_URL, api: sourceApiFor(MIRROR_RELEASES_URL) },
]

/** How long a source gets to prove it is reachable, in seconds. */
export const CONNECT_TIMEOUT = '4'

/**
 * How long the whole probe may take. Deliberately short: the point is to notice a
 * blackholed GitHub quickly enough that falling back to the mirror feels immediate,
 * rather than hanging the check for curl's default (and spawnSync's 120s cap).
 */
export const PROBE_TIMEOUT = '10'

/**
 * Split a source specification into sources.
 *
 * The format is `base` or `base|api`, comma-separated, matching the installer's
 * `QIALIKE_INSTALL_SOURCES` so a mirror list is written one way in both places. An
 * empty entry is ignored rather than becoming a nameless source.
 */
function parseSources(spec: string): ReleaseSource[] {
  const sources: ReleaseSource[] = []
  for (const entry of spec.split(',')) {
    const trimmed = entry.trim()
    if (trimmed === '') continue
    const [base, api] = trimmed.split('|')
    const normalized = (base ?? '').replace(/\/+$/, '')
    if (normalized === '') continue
    if (api === undefined || api === '') {
      const derived = sourceApiFor(normalized)
      sources.push(derived === undefined ? { base: normalized } : { base: normalized, api: derived })
      continue
    }
    sources.push({ base: normalized, api })
  }
  return sources
}

/**
 * The sources to try, in order.
 *
 * `QIALIKE_INSTALL_BASE_URL` still wins outright and yields exactly ONE source, so an
 * explicit host never has a fallback appended to it — that is what the installer's
 * fixture tests and a user's private mirror both rely on.
 */
export function releaseSources(env: NodeJS.ProcessEnv = process.env): ReleaseSource[] {
  if (env.QIALIKE_INSTALL_BASE_URL !== undefined && env.QIALIKE_INSTALL_BASE_URL !== '') {
    const base = env.QIALIKE_INSTALL_BASE_URL.replace(/\/+$/, '')
    const derived = sourceApiFor(base)
    return [derived === undefined ? { base } : { base, api: derived }]
  }
  const spec = env.QIALIKE_INSTALL_SOURCES
  if (spec !== undefined && spec.trim() !== '') return parseSources(spec)
  return [...RELEASE_SOURCES]
}

/** The tag out of a releases API answer, whatever JSON surrounds it. */
export function parseTagFromJson(body: string): string | undefined {
  return /"tag_name"\s*:\s*"([^"]+)"/.exec(body)?.[1]
}

/** How one source is asked for its newest tag. */
function latestFrom(source: ReleaseSource, asset: string, run: Runner): string | undefined {
  const budget = ['--connect-timeout', CONNECT_TIMEOUT, '--max-time', PROBE_TIMEOUT]
  // The redirect first, and without `-L`: this reads the recipe, it does not
  // download 55 MB. The output path is the platform's null device — see
  // `nullDevice()` for why the POSIX spelling silently killed this probe on Windows.
  const redirect = run('curl', ['-fsS', ...budget, '-o', nullDevice(), '-w', '%{redirect_url}', `${source.base}/latest/download/${asset}`])
  if (redirect.status === 0) {
    const tag = parseTagFromRedirect(redirect.stdout)
    if (tag !== undefined) return tag
  }
  if (source.api === undefined) return undefined

  const answer = run('curl', ['-fsS', ...budget, source.api])
  if (answer.status !== 0) return undefined
  return parseTagFromJson(answer.stdout)
}

/**
 * The newest published tag, or undefined when no source can be reached.
 *
 * Undefined is not an error: no network, a rate-limited host or an unpublished
 * platform all mean "we do not know of a newer version", and the caller stays
 * quiet. The alternative — throwing — would surface a background check in the
 * middle of the user's session.
 */
export function latestVersion(
  options: { target?: string; sources?: readonly ReleaseSource[]; releases?: string; run?: Runner } = {},
): string | undefined {
  const target = options.target ?? detectTarget()
  if (target === undefined) return undefined
  const asset = assetFor(target)
  if (asset === undefined) return undefined

  const run = options.run ?? runShell
  const sources = options.sources ?? (options.releases !== undefined ? [{ base: options.releases }] : releaseSources())

  for (const source of sources) {
    const tag = latestFrom(source, asset, run)
    if (tag !== undefined) return tag
  }
  return undefined
}

/**
 * The newest version the npm registry serves for the CLI package, or undefined.
 *
 * WHO INSTALLS ANSWERS WHAT IS NEWEST. An npm copy is upgraded by `npm install -g
 * <pkg>@<exact version>`, so the release host must not be the one announcing: the
 * two are published minutes apart and npm is always the later of the pair
 * (measured: GitHub published 0.16.2 at 18:48:53Z, the registry at 18:57:48Z).
 * Announcing the tag during that window turns the automatic patch install into
 * `ETARGET: No matching version found for @qialike/cli@0.16.2`, which the user
 * reads as "automatic update failed" while `npm view` plainly says the version
 * does not exist yet.
 *
 * The same lag bites in the other direction right after a publish: npm's local
 * packument cache can still describe the previous release, so the caller's retry
 * needs `--prefer-online` (the repair path passes it).
 *
 * Undefined — not an error — when npm is missing, offline, or prints anything that
 * is not a version. Every caller then falls back to the release host, which is no
 * worse than the behaviour before this probe existed.
 * @param options - runner, environment, package name and timeout overrides (tests).
 * @returns the `latest` dist-tag, or undefined when npm could not say.
 */
export function latestNpmVersion(
  options: { run?: Runner; env?: NodeJS.ProcessEnv; packageName?: string; timeoutMs?: number } = {},
): string | undefined {
  const run = options.run ?? runShell
  const result = run('npm', ['view', options.packageName ?? NPM_PACKAGE, 'dist-tags.latest'], {
    env: options.env,
    // A registry round trip, not a 130 MB unpack: long enough for a slow link,
    // short enough that a background check does not hang on a wedged npm.
    timeoutMs: options.timeoutMs ?? NPM_VIEW_TIMEOUT_MS,
  })
  if (result.status !== 0) return undefined
  const version = result.stdout.trim()
  // npm prints nothing (and sometimes a warning) on a package it cannot resolve;
  // a bare truthiness test would let that through as a tag.
  return SEMVER.test(version) ? version : undefined
}

/** The result of one child process, as much as this module needs. */
export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

/**
 * Injectable process runner, so tests never touch the network or bash.
 *
 * `timeoutMs` is per call rather than one constant because the calls differ by an
 * order of magnitude: a probe must fail fast, while `npm install -g` legitimately
 * unpacks ~130 MB.
 */
export type Runner = (
  cmd: string,
  args: readonly string[],
  options?: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => RunResult

const runShell: Runner = (cmd, args, options) => {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    input: options?.input,
    env: options?.env,
    timeout: options?.timeoutMs ?? 120_000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * The directory the installer writes to.
 *
 * NOT derived from `$DSH_HOME`, for the same reason the installer hardcodes it:
 * `qialike uninstall` scans exactly `$HOME/.local/bin` and `$HOME/.dsh/bin`, so a
 * binary placed elsewhere could not be removed.
 */
export function installDir(home: string = homedir()): string {
  return join(home, '.dsh', 'bin')
}

/** Where the concurrency guard lives. */
export function lockPath(home: string = homedir()): string {
  return join(installDir(home), '.upgrade.lock')
}

/**
 * Whether this process is the kind of install the updater may replace.
 *
 * Path-based, like opencode's probe: a binary running from the install directory
 * was put there by the installer, so the installer is how it gets upgraded. A
 * checkout build (`apps/tui-bin`, `dist/qialike`, a `~/.local/bin` symlink) is
 * "unknown" and is never touched.
 */
export function installMethod(
  execPath: string = process.execPath,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): InstallMethod {
  const dir = installDir(home)
  if (execPath === join(dir, BIN) || execPath.startsWith(dir + sep)) return 'curl'
  // A package manager's copy: under the manager's prefix, not in the install dir.
  // npm is its own updater, which is what makes this layout updatable on Windows.
  if (packageManagerInstall(execPath, env)) return 'npm'
  return 'unknown'
}

/** The npm package that carries the Windows channel. */
export const NPM_PACKAGE = '@qialike/cli'

/** Set by the npm launcher (`packages/npm/qialike-cli/bin/qialike.js`) when it
 *  spawns the binary — the launcher IS the npm install, so it is authoritative. */
export const INSTALLED_VIA_ENV = 'QIALIKE_INSTALLED_VIA'

/** The command that updates, and removes, an npm-installed copy. */
export const NPM_UPGRADE_COMMAND = `npm i -g ${NPM_PACKAGE}@latest`
export const NPM_REMOVE_COMMAND = `npm uninstall -g ${NPM_PACKAGE}`

/**
 * Whether a package manager placed this copy, rather than the shell installer.
 *
 * WHY IT IS ITS OWN QUESTION. `installMethod()` answers "may I replace this?"
 * and is deliberately conservative: only `~/.dsh/bin` counts, so an npm install
 * (under the manager's prefix — `%APPDATA%\\npm\\node_modules\\@qialike\\…` on
 * Windows) comes back `'unknown'`. That is correct for the decision and useless
 * for the ADVICE: telling an npm user to "download the release and replace the
 * file by hand" names a file their layout does not have, when the command that
 * works is right there. Both `uninstall` and `upgrade` need that distinction, so
 * it lives here once instead of in each caller.
 *
 * TWO SIGNALS, because there are two ways to arrive here:
 *   - the npm launcher sets {@link INSTALLED_VIA_ENV} when it spawns the binary;
 *   - running the nested binary directly leaves no such variable, so fall back to
 *     the executable's own path: this channel's payload always sits under a
 *     `node_modules/@qialike/…` directory (npm's prefix, an `npx` cache, a
 *     pnpm/yarn store).
 * @param execPath - the running executable (injected in tests).
 * @param env - environment to read (injected in tests).
 * @returns whether a package manager installed this copy.
 */
export function packageManagerInstall(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if ((env[INSTALLED_VIA_ENV] ?? '').trim() !== '') return true
  // Windows uses backslashes; compare in one spelling on every platform.
  return /\/node_modules\/@qialike\//.test(execPath.replace(/\\/g, '/'))
}

/** `platform`/`arch` mapped to the release target naming, or undefined if unknown. */
export function detectTarget(platform: string = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === 'linux' ? 'linux' : platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : undefined
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : undefined
  if (os === undefined || cpu === undefined) return undefined
  return `${os}-${cpu}`
}

/**
 * The release asset for a target.
 *
 * This table MIRRORS `scripts/install.d/20-platform.sh`; `tests/self-update.test.ts`
 * executes the shell module and fails if the two ever disagree, because a silent
 * divergence here would surface as "could not resolve the latest version" — the
 * updater would simply stop seeing releases.
 */
export function assetFor(target: string): string | undefined {
  switch (target) {
    case 'linux-x64': return 'qialike-linux-x64.tar.gz'
    case 'linux-arm64': return 'qialike-linux-arm64.tar.gz'
    case 'darwin-x64':
    case 'darwin-arm64': return `qialike-${target}.zip`
    case 'windows-x64':
    case 'windows-arm64': return `qialike-${target}.zip`
    default: return undefined
  }
}

/**
 * The tag out of the redirect a releases server issues for `latest/download/…`.
 *
 * Reading the redirect rather than the GitHub API is what keeps the check free of
 * the 60-requests/hour unauthenticated limit.
 */
export function parseTagFromRedirect(url: string): string | undefined {
  return /\/download\/([^/]+)\/[^/]+$/.exec(url.trim())?.[1]
}

/**
 * The installer endpoint to use.
 *
 * `QIALIKE_INSTALL_URL` overrides it (a mirror, or a test); otherwise it is
 * {@link DEFAULT_INSTALL_URL} — `.com`, for the reason recorded there: the two
 * deployments' installers have diverged, and `.cn`'s carries a gitcode-ONLY source
 * list. Pointing a mainland machine at `.cn` would quietly remove GitHub from the
 * upgrade path, so this stays fixed and the speed test keeps meaning what it says.
 * @param env - environment to read.
 * @returns the installer URL.
 */
export function installUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.QIALIKE_INSTALL_URL ?? DEFAULT_INSTALL_URL
}

/**
 * Where a person can fetch one release by hand, one URL per release source.
 *
 * The installer's copies never update themselves on Windows (see the module note), so a notice to a
 * Windows user has to carry a LINK rather than a command — and it carries every
 * source, primary first, because the user who needs this most is the one behind a
 * blocked GitHub who must recognise the mirror as the way out.
 *
 * With no version to name (nothing resolved yet, or `upgrade` refusing offline)
 * or no asset for this platform, the releases page is the honest answer: it always
 * resolves, where a guessed asset name would 404.
 */
export function downloadUrls(
  version: string | undefined,
  options: { target?: string; sources?: readonly ReleaseSource[] } = {},
): string[] {
  const sources = options.sources ?? releaseSources()
  const target = options.target ?? detectTarget()
  const asset = target === undefined ? undefined : assetFor(target)
  if (version === undefined || asset === undefined) return sources.map((source) => source.base)
  return sources.map((source) => `${source.base}/download/${version}/${asset}`)
}

/**
 * How fast one source can actually deliver this release, in bytes per second, or
 * undefined when it cannot serve it at all.
 *
 * This is the same measurement the installer makes (`scripts/install.d/40-fetch.sh`),
 * and it exists here for a reason the installer cannot cover: the updater's choice of
 * host used to be whatever the DEPLOYED `/install` decided, so a deployed script
 * without the measurement — which is exactly what was live when this was written —
 * kept a throttled GitHub in the path. Measuring here makes the choice the updater's
 * own.
 *
 * Reachability is a different question from throughput: GitHub answers the small
 * `latest/download` redirect from `github.com` and serves the body from
 * `release-assets.githubusercontent.com`, so a GitHub whose asset CDN is throttled
 * passes every probe and then crawls.
 *
 * The exit status is deliberately ignored: the source that needs measuring most is the
 * one that hits `--max-time`, and curl still prints the speed it managed. Only "not a
 * single byte" (a dead host, or a mirror that has not caught up to this tag and 404s)
 * means "not a candidate".
 */
export function measureSpeed(
  source: ReleaseSource,
  version: string,
  options: { target?: string; run?: Runner } = {},
): number | undefined {
  const target = options.target ?? detectTarget()
  const asset = target === undefined ? undefined : assetFor(target)
  if (asset === undefined) return undefined

  const run = options.run ?? runShell
  const result = run('curl', [
    '-fsSL',
    '-r', `0-${MEASURE_BYTES - 1}`,
    '--connect-timeout', CONNECT_TIMEOUT,
    '--max-time', MEASURE_TIMEOUT,
    '-o', nullDevice(),
    '-w', '%{speed_download}',
    `${source.base}/download/${version}/${asset}`,
  ])
  const speed = Number.parseFloat(result.stdout.trim())
  if (!Number.isFinite(speed) || speed <= 0) return undefined
  return speed
}

/**
 * The fastest source that can serve this release, or undefined when none can.
 *
 * Ties keep the earlier source, so an inconclusive comparison leaves the configured
 * order exactly as it was.
 */
export function fastestSource(
  sources: readonly ReleaseSource[],
  version: string,
  options: { target?: string; run?: Runner } = {},
): ReleaseSource | undefined {
  if (sources.length < 2) return undefined

  let best: ReleaseSource | undefined
  let bestSpeed = 0
  for (const source of sources) {
    const speed = measureSpeed(source, version, options)
    if (speed === undefined) continue
    if (best === undefined || speed > bestSpeed) {
      best = source
      bestSpeed = speed
    }
  }
  return best
}

/**
 * The status the installer exits with when NO configured release source is reachable
 * — the fourth case of the source policy (`scripts/install.d/30-version.sh` decides
 * it, and `EXIT_NO_SOURCE` there carries the same number).
 *
 * It exists so this side can tell "the network is not there, nothing was written, the
 * installed copy still works" apart from "the install failed". The first is not worth
 * reporting to anyone or retrying; the second is.
 */
export const EXIT_NO_SOURCE = 3

/** What an update attempt that reached nobody reports. */
export const NO_SOURCE_ERROR = 'no release source is reachable — keeping the installed version'

/**
 * Did this source answer AT ALL?
 *
 * Any status counts — the question is whether the host replied, not whether it liked
 * the path — so a 404 from a live host is reachable while a refused or blackholed
 * connection is not. `-f` is deliberately absent (it would turn a 404 into a failure)
 * and `%{http_code}` is read instead, because curl prints `000` when no response
 * arrived: only that definite answer counts as unreachable. An empty or unparsable
 * answer means the probe itself said nothing, and guessing "down" there would stop an
 * update that might have worked.
 *
 * `-I` (HEAD), not a plain GET: the releases page is ~234 KB on GitHub (measured) and
 * only the answer is wanted. Measured on both hosts: HEAD answers `200` with
 * `size_download=0` in 0.23 s (GitHub) / 0.39 s (gitcode).
 */
export function sourceReachable(source: ReleaseSource, options: { run?: Runner } = {}): boolean {
  const run = options.run ?? runShell
  const result = run('curl', [
    '-sS',
    '-I',
    '-o', nullDevice(),
    '-w', '%{http_code}',
    '--connect-timeout', CONNECT_TIMEOUT,
    '--max-time', PROBE_TIMEOUT,
    source.base,
  ])
  return result.stdout.trim() !== '000'
}

/** What `routeUpgrade` decided about where an update would come from. */
export type SourceRoute =
  /** One source to hand the installer as `QIALIKE_INSTALL_BASE_URL`. */
  | { kind: 'pinned'; source: ReleaseSource }
  /** Some source is there, but nothing could be compared: let the installer decide. */
  | { kind: 'unpinned' }
  /** Nothing answered (case 4): no attempt is worth making. */
  | { kind: 'unreachable' }

/**
 * Where the update should come from — the source policy, applied by the updater.
 *
 * The four cases are the installer's (`scripts/install.d/30-version.sh`), applied in
 * the same order, and they are applied here as well because the updater used to leave
 * this entirely to the DEPLOYED `/install`: with no comparison of its own, a throttled
 * GitHub stayed in the automatic path whatever this repository said.
 *
 *   1. only the mirror answers -> pin the mirror
 *   2. only the primary answers -> pin the primary
 *   3. both answer -> sample both, pin the faster one
 *   4. neither answers -> unreachable, and nothing is spawned
 *
 * CONNECTIVITY FIRST, then throughput: a host that cannot be reached is not a
 * candidate for anything, and sampling it would only buy a connect timeout. The two
 * questions are different — a host can answer "what is your newest release" and then
 * crawl on the 55 MB body, which is why case 3 has to measure at all.
 *
 * `measure: false` is the documented `QIALIKE_INSTALL_MEASURE=0`: no comparison, so
 * the installer's own list decides — but the connectivity question is still asked,
 * because case 4 is about whether an attempt is worth making at all.
 */
export function routeUpgrade(
  sources: readonly ReleaseSource[],
  version: string,
  options: { measure?: boolean; target?: string; run?: Runner } = {},
): SourceRoute {
  const run = options.run ?? runShell
  const measure = options.measure ?? true

  const reachable = sources.filter((source) => sourceReachable(source, { run }))
  if (reachable.length === 0) return { kind: 'unreachable' }
  if (reachable.length === 1) return { kind: 'pinned', source: reachable[0] as ReleaseSource }

  // Two or more answered, so the body decides — unless the comparison was refused.
  if (measure) {
    const fastest = fastestSource(reachable, version, { target: options.target, run })
    if (fastest !== undefined) return { kind: 'pinned', source: fastest }
  }
  return { kind: 'unpinned' }
}

/** The version the installed binary reports, or undefined if it will not run. */
export function installedVersion(options: { dir?: string; run?: Runner; platform?: NodeJS.Platform } = {}): string | undefined {
  const dir = options.dir ?? installDir()
  const run = options.run ?? runShell
  const result = run(join(dir, binaryName(options.platform)), ['--version'])
  if (result.status !== 0) return undefined
  const out = result.stdout.trim()
  return out === '' ? undefined : out.split(/\s+/).pop()
}

/** Whether an existing lock file belongs to a process that is gone. */
function isStaleLock(path: string): boolean {
  let pid: number
  try {
    pid = Number(readFileSync(path, 'utf8').trim())
  } catch {
    return true
  }
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // ESRCH means no such process; EPERM means it exists but belongs to someone
    // else, which still counts as "held".
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Create the lock, stealing one whose owner died (a crashed upgrade must not
 * block every later one). Returns false when the lock is genuinely held.
 */
export function acquireLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx')
      writeFileSync(fd, String(process.pid))
      closeSync(fd)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
      if (attempt === 0 && isStaleLock(path)) {
        try { unlinkSync(path) } catch { /* raced with another process; fall through */ }
        continue
      }
      return false
    }
  }
  return false
}

/** Release the lock. Safe to call when it was never taken. */
export function releaseLock(path: string): void {
  try { unlinkSync(path) } catch { /* already gone */ }
}

/** Run `fn` under the lock, or return undefined when another upgrade holds it. */
export function withUpgradeLock<T>(path: string, fn: () => T): T | undefined {
  if (!acquireLock(path)) return undefined
  try {
    return fn()
  } finally {
    releaseLock(path)
  }
}

/** What `upgrade()` reports back. */
export interface UpgradeResult {
  ok: boolean
  /** The version the installed binary reports afterwards. */
  version?: string
  error?: string
  /**
   * True when the payload was installed but becomes live on the NEXT launch rather
   * than in this call — a Windows npm copy, where the running `.exe` cannot be
   * replaced (see {@link stageViaNpm}). The caller's wording already says "restart
   * to use it" for a successful install, so this only needs to reach the JSON report.
   */
  staged?: boolean
  /**
   * Case 4 of the source policy: nobody answered, so NOTHING was attempted and the
   * installed copy is untouched. Callers branch on this instead of on `error` text —
   * an automatic check keeps the installed version and says nothing, while an explicit
   * `qialike upgrade` tells the user why there is nothing to install.
   */
  unreachable?: boolean
}

/**
 * The platform package that carries this machine's payload, e.g.
 * `@qialike/cli-win32-x64`.
 *
 * The npm launcher spawns the binary out of this package, so "is the payload
 * present" and "is this package installed" are the same question — and it is the
 * one npm's own exit code fails to answer (see {@link npmPayloadPresent}).
 * @param platform - target platform (tests).
 * @param arch - target architecture (tests).
 * @returns the scoped package name.
 */
export function payloadPackage(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${NPM_PACKAGE}-${platform}-${arch}`
}

/**
 * Whether the payload the npm launcher will spawn is actually on disk.
 *
 * npm CAN EXIT 0 WITH THE PAYLOAD MISSING. On Windows the `.exe` being replaced is
 * the one running the command, and a mapped image cannot be unlinked: the swap's
 * cleanup fails with `EPERM`, npm prints `npm warn cleanup` and still reports
 * success. What is left is `@qialike/cli` at the new version with no
 * `@qialike/cli-win32-x64` beside it, and the NEXT launch dies with "the
 * @qialike/cli-win32-x64 package is missing" — a message that blames the user's
 * flags for what the platform did.
 *
 * So the installer's verdict is checked against the filesystem instead of trusted.
 * `npm root -g` is asked rather than the prefix assumed, because the layout differs
 * (`lib/node_modules` on POSIX, `node_modules` on Windows) and a guessed path would
 * report a false miss — which is worse than not checking at all.
 *
 * WHERE IT IS LOOKED FOR is {@link payloadCandidates}, not one hardcoded spelling:
 * npm NESTS a global package's dependencies inside the package, so the payload of a
 * normal `npm i -g @qialike/cli` sits at `<prefix>/@qialike/cli/node_modules/…` and
 * a check against `<prefix>/@qialike/…` answers "missing" on a perfectly good
 * install (that is exactly how 0.16.3 → 0.16.4 reported a staged payload that was
 * sitting on disk).
 *
 * THREE ANSWERS, NOT TWO. `undefined` means npm could not say where its global root
 * is, so this cannot tell a missing payload from an unreadable prefix. Callers keep
 * npm's own verdict in that case: turning "unverifiable" into "failed" would break
 * working installs (an unusual prefix, a shimmed npm) to catch a case the probe was
 * never able to see.
 * @param run - process runner.
 * @param options - env, package name, platform/arch and filesystem probe (tests).
 * @returns whether the payload file exists, or undefined when it cannot be checked.
 */
export function npmPayloadPresent(
  run: Runner,
  options: {
    env?: NodeJS.ProcessEnv
    packageName?: string
    platform?: NodeJS.Platform
    arch?: string
    exists?: (path: string) => boolean
  } = {},
): boolean | undefined {
  const root = run('npm', ['root', '-g'], { env: options.env })
  if (root.status !== 0) return undefined
  const prefix = root.stdout.trim()
  if (prefix === '') return undefined
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const exists = options.exists ?? existsSync
  return firstExisting(payloadCandidates(prefix, platform, arch), exists) !== undefined
}

/**
 * The payload's path as the LAUNCHER resolves it, inside a global prefix.
 *
 * `bin/qialike.js` does `require.resolve('@qialike/cli-<platform>-<arch>/package.json')`
 * from the launcher's own directory, so Node walks `<prefix>/@qialike/cli/bin/node_modules`,
 * then `<prefix>/@qialike/cli/node_modules` and only then `<prefix>/@qialike/…`. The
 * first spelling below is where that lands for the layout npm actually produces.
 * @param prefix - a `npm root -g` answer.
 * @param platform - target platform.
 * @param arch - target architecture.
 * @returns the path of the executable the launcher spawns.
 */
export function payloadBinary(
  prefix: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return payloadCandidates(prefix, platform, arch)[0] as string
}

/**
 * Every place the payload can legitimately sit under a global prefix, best first.
 *
 * TWO LAYOUTS, and the order is not cosmetic — it is the launcher's:
 *
 *   1. NESTED, `<prefix>/@qialike/cli/node_modules/@qialike/cli-win32-x64/qialike.exe`.
 *      This is what `npm install -g` produces (npm keeps a global package's tree
 *      inside the package), and `require.resolve` therefore picks it whenever it
 *      exists.
 *   2. HOISTED, `<prefix>/@qialike/cli-win32-x64/qialike.exe`. A directly installed
 *      platform package (`npm i -g @qialike/cli-win32-x64`, which is how the old
 *      repair step left one behind), a hoisting manager (pnpm/yarn), or a leftover
 *      of an older layout. It can be a STALE file at a version nobody runs, which is
 *      why nesting is asked first rather than merged.
 *
 * Existence, not version, is the question each caller asks; {@link npmPayloadPresent}
 * documents why "present but stale" is left to the launcher's own resolution order
 * instead of a version comparison here.
 * @param prefix - a `npm root -g` answer.
 * @param platform - target platform.
 * @param arch - target architecture.
 * @returns candidate paths for the executable, most authoritative first.
 */
export function payloadCandidates(
  prefix: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const payload = payloadPackage(platform, arch)
  const binary = binaryName(platform)
  return [
    join(prefix, NPM_PACKAGE, 'node_modules', payload, binary),
    join(prefix, payload, binary),
  ]
}

/**
 * The first candidate that is on disk.
 * @param candidates - paths, most authoritative first.
 * @param exists - filesystem probe.
 * @returns the path found, or undefined when none is.
 */
function firstExisting(candidates: readonly string[], exists: (path: string) => boolean): string | undefined {
  return candidates.find((candidate) => exists(candidate))
}

/**
 * Install `target` by handing the job to npm.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE INSTALLER. The npm channel is the one layout
 * Windows can update in place: the shell installer is bash (which Windows does not
 * ship) and cannot replace a running `.exe`, while npm is already the thing that
 * owns this copy and needs neither. So the same `qialike upgrade` serves both, and
 * the caller picks the route from {@link installMethod}.
 *
 * The package is named with an exact version rather than a tag, because the version
 * was already decided by the policy — letting npm resolve `@latest` again could
 * install something newer than the release the user was told about.
 *
 * Failure is reported, never swallowed: a Windows install that cannot replace its
 * own payload (a locked `.exe`, a read-only prefix) must say so instead of appearing
 * to succeed. Nothing is verified with `--version` here, because the running copy is
 * the old one by definition until the session restarts — that check belongs to the
 * next launch, not to this call.
 *
 * WHAT IS VERIFIED is the landing, not the version: npm's exit code is necessary and
 * not sufficient, because a blocked swap still exits 0 (see {@link npmPayloadPresent}).
 * When the payload did not arrive, one explicit install of the platform package is
 * attempted — `--prefer-online` because npm's packument cache can still describe the
 * previous release right after a publish, which is the same lag that produces
 * `ETARGET` — and if that does not land either, the result is a failure that names
 * the missing package rather than a cheerful "updated".
 * @param target - the exact version to install, without a `v` prefix.
 * @param options - runner, environment, timeout and filesystem-probe overrides (tests).
 * @returns whether the payload is on disk afterwards, with npm's own words when not.
 */
export function upgradeViaNpm(
  target: string,
  options: {
    run?: Runner
    env?: NodeJS.ProcessEnv
    packageName?: string
    timeoutMs?: number
    platform?: NodeJS.Platform
    arch?: string
    exists?: (path: string) => boolean
  } = {},
): UpgradeResult {
  const run = options.run ?? runShell
  const spec = `${options.packageName ?? NPM_PACKAGE}@${target}`
  // `install -g` spelled out rather than `i -g`: this is the command that has to work
  // on a stranger's machine, and npm's own docs spell it this way.
  const result = run('npm', ['install', '-g', spec], {
    env: options.env,
    timeoutMs: options.timeoutMs ?? NPM_INSTALL_TIMEOUT_MS,
  })
  if (result.status !== 0) {
    // `stderr` first: npm prints its actual reason there (`EPERM`, `EBUSY`, a 404 on
    // the version), and the generic sentence alone would hide it.
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ')
    return {
      ok: false,
      error: `npm could not install ${spec}${detail === '' ? '' : `: ${detail}`}`,
    }
  }

  const probe = { env: options.env, packageName: options.packageName, platform: options.platform, arch: options.arch, exists: options.exists }
  const landed = npmPayloadPresent(run, probe)
  // `undefined` = the prefix could not be read, so nothing was learned. Keep npm's
  // verdict rather than inventing a failure the probe cannot substantiate.
  if (landed !== false) return { ok: true, version: target }

  // The payload is missing after a "successful" install. One explicit install of the
  // platform package is the cheapest thing that can fix it, and `--prefer-online` is
  // required rather than optional: the cached packument for a version published
  // minutes ago still resolves to the previous release (measured during the incident).
  const payload = payloadPackage(options.platform ?? process.platform, options.arch ?? process.arch)
  const repair = run('npm', ['install', '-g', `${payload}@${target}`, '--prefer-online'], {
    env: options.env,
    timeoutMs: options.timeoutMs ?? NPM_INSTALL_TIMEOUT_MS,
  })
  if (repair.status === 0 && npmPayloadPresent(run, probe) !== false) return { ok: true, version: target }

  const detail = (repair.stderr || repair.stdout).trim().split('\n').slice(-3).join(' ')
  return {
    ok: false,
    error: `npm installed ${spec} but the ${payload} payload is missing and could not be repaired`
      + `${detail === '' ? '' : `: ${detail}`}`
      + ' — close every qialike window and run the same command again',
  }
}

/**
 * Where a staged npm install waits for the next launch.
 *
 * Beside the installer's own directory (`~/.dsh`), not inside npm's prefix: this is
 * qialike's bookkeeping, and it must survive whatever npm does to its own tree.
 * @param home - the home to place it under (tests).
 * @returns the staging prefix, suitable for `npm install -g --prefix`.
 */
export function stageDir(home: string = homedir()): string {
  return join(home, '.dsh', 'npm-stage')
}

/**
 * The marker that tells the npm launcher a staged payload is waiting.
 *
 * Format, shared with `packages/npm/qialike-cli/bin/qialike.js` (which is plain JS
 * and cannot import this module):
 * `{ "version": "0.16.3", "from": "<staged qialike.exe>", "to": "<live qialike.exe>" }`.
 * @param home - the home to place it under (tests).
 * @returns the marker's path.
 */
export function pendingPath(home: string = homedir()): string {
  return join(home, '.dsh', 'npm-pending.json')
}

/** A payload that is installed but not yet in place; see {@link stageViaNpm}. */
export interface PendingInstall {
  version: string
  /** The staged binary the launcher copies FROM. */
  from: string
  /** The live binary the launcher copies TO. */
  to: string
}

/**
 * Install `target` into a staging prefix, to be applied by the next launch.
 *
 * WHY NOT IN PLACE. `npm install -g` replaces the payload by unlinking it, and on
 * Windows the payload is the `.exe` running the command: a mapped image cannot be
 * unlinked, so the swap's cleanup fails with `EPERM` and npm still exits 0. What is
 * left behind is the parent package at the new version with no platform package
 * beside it, and the next launch dies reporting a corrupt install. Nothing in npm's
 * flags avoids this — the file has to not be running, and while `qialike upgrade`
 * runs, it is.
 *
 * So the install goes somewhere the running image does not own, and the swap happens
 * on the next start from `bin/qialike.js` — a Node process, with the old `.exe` not
 * yet spawned. That is the shape Chrome and VS Code use for the same reason, and it
 * needs neither elevation nor a background daemon.
 *
 * The prefix is asked of npm (`root -g --prefix`) rather than assumed, because the
 * layout is `lib/node_modules` on POSIX and `node_modules` on Windows. The payload
 * INSIDE that prefix is asked of {@link payloadCandidates}, for the reason recorded
 * there: npm nests a global package's dependencies, so the `.exe` is one level
 * deeper than `<prefix>/@qialike/…` and a check at that spelling reports "missing"
 * on an install that is sitting on disk — the 0.16.3 → 0.16.4 failure.
 * @param target - the exact version to install, without a `v` prefix.
 * @param options - runner, env, home, platform/arch and filesystem overrides (tests).
 * @returns the staged result, or a failure naming what npm said.
 */
export function stageViaNpm(
  target: string,
  options: {
    run?: Runner
    env?: NodeJS.ProcessEnv
    home?: string
    packageName?: string
    timeoutMs?: number
    platform?: NodeJS.Platform
    arch?: string
    writeFile?: (path: string, text: string) => void
    exists?: (path: string) => boolean
  } = {},
): UpgradeResult {
  const run = options.run ?? runShell
  const packageName = options.packageName ?? NPM_PACKAGE
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const stage = stageDir(home)
  const spec = `${packageName}@${target}`

  const install = run('npm', ['install', '-g', '--prefix', stage, spec], {
    env: options.env,
    timeoutMs: options.timeoutMs ?? NPM_INSTALL_TIMEOUT_MS,
  })
  if (install.status !== 0) {
    const detail = (install.stderr || install.stdout).trim().split('\n').slice(-3).join(' ')
    return { ok: false, error: `npm could not install ${spec}${detail === '' ? '' : `: ${detail}`}` }
  }

  const stagedRoot = run('npm', ['root', '-g', '--prefix', stage], { env: options.env })
  const liveRoot = run('npm', ['root', '-g'], { env: options.env })
  const stagedPrefix = stagedRoot.status === 0 ? stagedRoot.stdout.trim() : ''
  const livePrefix = liveRoot.status === 0 ? liveRoot.stdout.trim() : ''
  if (stagedPrefix === '' || livePrefix === '') {
    return {
      ok: false,
      error: `npm installed ${spec} into ${stage} but could not report both roots, so it cannot be applied`,
    }
  }

  const exists = options.exists ?? existsSync
  const from = firstExisting(payloadCandidates(stagedPrefix, platform, arch), exists)
  // The live side is only advisory (the launcher resolves its own target), so it
  // names the layout that is actually there, falling back to the nested one npm
  // produces.
  const to = firstExisting(payloadCandidates(livePrefix, platform, arch), exists)
    ?? payloadBinary(livePrefix, platform, arch)
  if (from === undefined) {
    // The parent package installed and its binary did not, so the useful next step is
    // the payload package on its own — the meta package is already proven installable,
    // and re-running it would re-download 130 MB to ask the same question. Both
    // spellings are printed because WHICH one npm would have written is the
    // disagreement being reported; naming only one is what sent the 0.16.4 report to
    // a directory npm never fills.
    const looked = payloadCandidates(stagedPrefix, platform, arch)
    return {
      ok: false,
      error: `npm installed ${spec} into ${stage} but the ${payloadPackage(platform, arch)} binary is missing`
        + `\n  looked in: ${looked.join('\n             ')}`
        + `\n  usually an interrupted download or optional dependencies switched off (--omit=optional, npm_config_optional=false)`
        + `\n  install it on its own to see npm's own error:`
        + `\n      npm install -g --prefix "${stage}" ${payloadPackage(platform, arch)}@${target}`,
    }
  }

  // `~/.dsh` need not exist: an npm-only machine never ran the shell installer, and
  // this is the first thing that writes there. Creating it here also keeps the marker
  // write from throwing on a fresh home — a throw would abort the upgrade in the
  // middle of the startup check.
  const markerPath = pendingPath(home)
  const write = options.writeFile ?? ((path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  })
  try {
    write(markerPath, `${JSON.stringify({ version: target, from, to }, null, 2)}\n`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `npm installed ${spec} into ${stage} but the marker ${markerPath} could not be written: ${reason}` }
  }
  return { ok: true, version: target, staged: true }
}

/**
 * Install `target` by running the installer, exactly as a fresh install would.
 *
 * The script is fetched and piped to bash's stdin with `QIALIKE_VERSION` set, so
 * the installer resolves nothing itself and the version cannot drift from the one
 * the policy decided on. `--no-modify-path` is NOT passed: the PATH step is
 * idempotent (an already-configured profile is left alone), and suppressing it
 * would mean a broken PATH never gets repaired by an upgrade.
 *
 * The whole thing runs under the lock, so two qialike processes cannot install
 * over each other.
 *
 * Route selection happens FIRST, on the install method rather than the platform: an
 * npm copy is updated by npm ({@link upgradeViaNpm}) on every platform including
 * Windows, because npm owns those files and needs no bash. The installer route is
 * then refused on Windows outright, before anything is spawned: there is no `mv`
 * that replaces a running `.exe`, and no bash to run the installer with. The refusal
 * names the manual route, which is the only one left there — see `downloadUrls()` for
 * the links the caller prints with it.
 */
export function upgrade(
  target: string,
  options: {
    installUrl?: string
    dir?: string
    lock?: string
    run?: Runner
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    /** The home the install-method probe reads (tests). */
    home?: string
    /** The executable the install-method probe reads; defaults to this process's. */
    execPath?: string
    /** Override the measurement decision (tests, and the env hatch it mirrors). */
    measure?: boolean
    /** Filesystem probe for the npm landing (tests). */
    exists?: (path: string) => boolean
  } = {},
): UpgradeResult {
  const run = options.run ?? runShell
  const dir = options.dir ?? installDir()
  const platform = options.platform ?? process.platform
  // The lock sits beside the binary it guards, so an overridden install dir gets
  // its own lock rather than contending on the default home's.
  const lock = options.lock ?? join(dir, '.upgrade.lock')

  // The npm channel is its own updater and needs no bash, so it is the one layout
  // that updates on Windows. WHERE it lands differs by platform: POSIX can unlink a
  // running binary and npm's in-place swap works, while Windows cannot unlink the
  // running `.exe` and npm exits 0 anyway after failing to (see `stageViaNpm`), so
  // there the install is staged and the next launch applies it.
  const method = installMethod(options.execPath ?? process.execPath, options.home ?? homedir(), options.env ?? process.env)
  if (method === 'npm') {
    if (platform === 'win32') {
      return stageViaNpm(target, {
        run: options.run,
        env: options.env,
        home: options.home,
        platform,
        exists: options.exists,
      })
    }
    return upgradeViaNpm(target, { run: options.run, env: options.env, exists: options.exists })
  }
  if (platform === 'win32') {
    return { ok: false, error: 'qialike does not replace a running .exe on Windows — update it by hand' }
  }
  // The platform's own name: a Windows build is `qialike.exe` on disk, and asking
  // for `qialike` there answered "not installed" about a file that was present.
  const binary = join(dir, binaryName(platform))
  if (!existsSync(binary)) {
    return { ok: false, error: `qialike is not installed at ${binary}` }
  }
  if (run('bash', ['--version']).status !== 0) {
    // The installer is bash: arrays, `[[ ]]` and process substitution are load
    // bearing, so POSIX sh cannot stand in for it.
    return { ok: false, error: 'bash is required to run the installer' }
  }

  const url = options.installUrl ?? installUrl(options.env)
  const script = run('curl', ['-fsSL', url])
  if (script.status !== 0 || script.stdout === '') {
    return { ok: false, error: `could not fetch the installer from ${url}` }
  }

  const env = options.env ?? process.env
  // Which host to hand the installer, decided HERE rather than left to the deployed
  // script (`measureSpeed` explains why). Only for the built-in pair: an explicit
  // `QIALIKE_INSTALL_BASE_URL` or `QIALIKE_INSTALL_SOURCES` is the user's call, and
  // `QIALIKE_INSTALL_MEASURE=0` is the documented way to refuse the comparison.
  const explicit = env.QIALIKE_INSTALL_BASE_URL !== undefined || env.QIALIKE_INSTALL_SOURCES !== undefined
  const measure = options.measure ?? env.QIALIKE_INSTALL_MEASURE !== '0'
  const sources = releaseSources(env)
  let pinned: ReleaseSource | undefined
  if (!explicit) {
    const route = routeUpgrade(sources, target, { measure, run })
    // Case 4: with no reachable source there is nothing to try. Not spawning bash at
    // all is the point — the installer would reach the same conclusion, twice (once
    // per attempt), and report it as a failure of an attempt that was never possible.
    if (route.kind === 'unreachable') return { ok: false, unreachable: true, error: NO_SOURCE_ERROR }
    if (route.kind === 'pinned') pinned = route.source
  }

  // The winner goes in as `QIALIKE_INSTALL_BASE_URL`, which EVERY installer version
  // understands — including the ones deployed before the measurement existed. The
  // price is that a pinned host has no fallback, so a failed attempt is retried once
  // without the pin, and that retry gets the installer's own list (and its own
  // comparison, if it has one). Both attempts are inside the lock: another upgrade
  // must not slip between them.
  const result = withUpgradeLock(lock, () => {
    const attempt = (extra: NodeJS.ProcessEnv) =>
      run('bash', [], { input: script.stdout, env: { ...env, QIALIKE_VERSION: target, ...extra } })

    const first = pinned === undefined
      ? attempt({})
      : attempt({ QIALIKE_INSTALL_BASE_URL: pinned.base, QIALIKE_INSTALL_MEASURE: '0' })
    if (first.status === 0 || pinned === undefined) return first
    // The retry is worth making even when the pinned host answered case 4: the host may
    // have gone away between the measurement and the download, and the other source is
    // still there.
    return attempt({})
  })
  if (result === undefined) return { ok: false, error: 'another upgrade is already running' }
  // The installer decided case 4 for itself (a host died, or the pin pointed at a
  // network that is gone): report it as "keep the installed version", not as a failed
  // attempt — that is the same distinction, one layer down.
  if (result.status === EXIT_NO_SOURCE) return { ok: false, unreachable: true, error: NO_SOURCE_ERROR }
  if (result.status !== 0) {
    const detail = result.stderr.trim().split('\n').pop() ?? `exit ${result.status}`
    return { ok: false, error: `installer failed: ${detail}` }
  }

  return { ok: true, version: installedVersion({ dir, run, platform }) }
}
