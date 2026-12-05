/**
 * What the launcher reports about releases, and the hints the TUI shows for it.
 *
 * Three jobs, all pure so they are testable without a terminal:
 *
 *  1. read the ONE JSON line `qialike upgrade --check --json` / `--auto --json`
 *     prints (`apps/tui-bin/src/upgrade-command.ts`). The kernel and the launcher's
 *     startup relay both branch on it, and parsing the human text instead would be a
 *     contract nobody wrote down.
 *  2. compose the STATUS-LINE hint: what the user is told about a release they have to
 *     act on, in the line already on screen — the hero's row under the card, or the
 *     docked status bar. No dialog: a takeover would interrupt whatever they were
 *     typing, and this is news, not a question.
 *  3. compose the transcript lines that carry the download URLs, so the hint can stay
 *     short and the links are still there to copy.
 *
 * ONE SENTENCE FOR EVERY COPY THAT NEEDS THE USER — `/upgrade` — because who owns the
 * installation is not something a status line should have to guess: that command
 * installs where it can (npm owns an npm copy, the shell installer owns `~/.dsh/bin`)
 * and prints the download links where it cannot. The transcript lines still say
 * "download it and replace the file by hand", which is true exactly for the copies
 * that reach them: the ones no package manager owns (`canSelfInstall` in
 * `upgrade-policy.ts`).
 *
 * @module @qialike/qialike-app/update-hint
 */

import { bareVersion, compareVersions } from './upgrade-policy.ts'

/**
 * What the launcher decided, and what a caller may do about it.
 *
 * One shape for both entry points: `--check --json` reports what the newest release
 * is (`decision: 'check'`), and `--auto --json` reports what the update POLICY
 * decided — including the outcomes that are not about a newer release at all
 * (`skip`, `unknown`).
 */
export interface UpdateReport {
  decision: 'check' | 'skip' | 'up-to-date' | 'unknown' | 'notify' | 'install'
  /** The version this binary reports. */
  installed: string
  /** The newest published release, or null when no source could be reached. */
  newest: string | null
  /** How `newest` relates to `installed`; null when there is nothing to compare. */
  relation: 'up-to-date' | 'older' | 'patch' | 'minor' | 'major' | null
  /** Whether `qialike upgrade` may replace this copy itself. */
  canSelfInstall: boolean
  /** One download URL per release source — primary first, mirror second. */
  downloads: readonly string[]
  /** Why a `skip` happened (`disabled` / `dev-build` / `unmanaged-install`). */
  reason?: string
  /** Whether an `install` landed (the launcher already did it). */
  ok?: boolean
}

/** A newer release, and how far the updater got with it. */
export interface UpdateOffer {
  /** The version this process runs, i.e. what `qialike --version` says. */
  installed: string
  /** The release on offer, possibly `v`-prefixed (a release host's tag is). */
  version: string
  /** Download links, for the transcript notices — never for the status line. */
  urls: readonly string[]
  /**
   * How far along the update is, which is what the hint line reports.
   *
   * `available` — a newer release exists and this copy will install it by itself
   * (a patch on a layout the updater owns); `installing` — that install is running;
   * `installed` — it finished and the running process is still the OLD build until
   * it restarts; `failed` — it was attempted and did not land, so the release is
   * still waiting and only the user can finish it; `manual` — the release cannot be
   * installed by the updater (a minor/major bump, or a copy nobody's package manager
   * owns), so the user runs `/upgrade` themselves.
   */
  phase?: 'available' | 'installing' | 'installed' | 'failed' | 'manual'
  /** True when the user has to run `/upgrade` (the `manual` wording). */
  manual?: boolean
}

const RELATIONS = ['up-to-date', 'older', 'patch', 'minor', 'major'] as const
const DECISIONS = ['check', 'skip', 'up-to-date', 'unknown', 'notify', 'install'] as const

/**
 * Read the launcher's JSON report out of a captured stdout.
 *
 * The LAST non-empty line is taken, not the first: `--auto --json` prints the human
 * notice FIRST and the report last (the notice is what a person reads; the report is
 * what a caller branches on), and callers merge the child's stdout and stderr into
 * one buffer. Anything that does not validate reads as undefined — a caller then says
 * "could not check" rather than acting on a half-parsed answer.
 */
export function parseUpdateReport(stdout: string): UpdateReport | undefined {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return undefined

  let raw: unknown
  try {
    raw = JSON.parse(lines[lines.length - 1] as string)
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object') return undefined

  const node = raw as Record<string, unknown>
  const decision = node.decision
  const installed = node.installed
  const newest = node.newest
  const relation = node.relation
  const canSelfInstall = node.canSelfInstall
  const downloads = node.downloads
  const reason = node.reason
  const ok = node.ok

  if (!DECISIONS.includes(decision as (typeof DECISIONS)[number])) return undefined
  if (typeof installed !== 'string') return undefined
  if (newest !== null && typeof newest !== 'string') return undefined
  if (relation !== null && !RELATIONS.includes(relation as (typeof RELATIONS)[number])) return undefined
  if (typeof canSelfInstall !== 'boolean') return undefined
  if (!Array.isArray(downloads) || downloads.some((url) => typeof url !== 'string')) return undefined
  if (reason !== undefined && typeof reason !== 'string') return undefined
  if (ok !== undefined && typeof ok !== 'boolean') return undefined

  return {
    decision: decision as UpdateReport['decision'],
    installed,
    newest: newest as string | null,
    relation: relation as UpdateReport['relation'],
    canSelfInstall,
    downloads: downloads as string[],
    ...(reason === undefined ? {} : { reason }),
    ...(ok === undefined ? {} : { ok }),
  }
}

/**
 * Whether there is a release the user should be told about.
 *
 * The launcher has already done the version arithmetic and refuses to call a lagging
 * mirror's older tag an update (`relation === 'older'`), so this reads its verdict
 * rather than comparing anything here.
 */
export function isNewerAvailable(report: UpdateReport): boolean {
  return report.newest !== null && (report.relation === 'patch' || report.relation === 'minor' || report.relation === 'major')
}

/**
 * The one-line hint shown while a newer release is waiting.
 *
 * SHAPE, fixed by the user (2026-12-05): `new v<release> (now <installed>) - <action>`.
 * Kept short on purpose — it is painted in the hero's row under the card and at the
 * RIGHT of the docked status bar, both of which truncate — so the leading part is the
 * fact ("a newer release exists") and the tail the way to act on it. The URLs are NOT
 * here: two 85-character links cannot fit a status line, so `/upgrade` puts them in
 * the transcript instead (see {@link updateNoticeLines}).
 *
 * ONE ACTION WORD FOR EVERY COPY THAT NEEDS THE USER, `/upgrade`. It used to split on
 * whether the updater could replace the copy at all — `run 'qialike upgrade'` for an
 * npm layout, "Update available: … - /upgrade for links" for a hand-placed one — and
 * that split is now the TUI's job to answer, not the hint's to guess: `/upgrade`
 * installs where it can and prints the links where it cannot. Naming the slash command
 * also cannot be wrong about bash, which the CLI form was on Windows.
 */
export function updateHintText(offer: UpdateOffer): string {
  if (offer.phase === 'installed') return 'Updated, please restart qialike'
  // Both numbers WITHOUT a `v`: a release host's tag arrives as `v0.16.3` and the
  // template writes its own `v`, so the raw tag used to render `vv0.16.3`.
  const version = bareVersion(offer.version)
  const now = bareVersion(offer.installed)
  // NEVER CALL THE INSTALLED BUILD NEWER THAN ITSELF. An offer whose version is not
  // past the installed one has nothing to announce, and rendering it is how the line
  // `newer qialike v0.16.3 (you have 0.16.3)` reached a user: it says an update
  // exists and, in the same breath, that the update is the build in front of them.
  // Empty means "nothing to say"; `noteUpdate` clears the line for it.
  if (compareVersions(version, now) <= 0) return ''
  if (offer.phase === 'installing') return `new v${version} (now ${now}) - updating`
  // An install that was ATTEMPTED and did not land. `<release> failed` rather than
  // `new …`, because the news is not that a release exists (it did before) but that
  // the automatic path will not deliver it — and `/upgrade` is the way past that.
  if (offer.phase === 'failed') return `update to v${version} failed (now ${now}) - run '/upgrade'`
  // BOTH numbers. This line is a snapshot taken once at startup, and it keeps being
  // shown after the release it announced has moved on, so a line carrying only the
  // offered version looks like it contradicts `qialike --version`. The pair makes the
  // sentence self-evident instead of inviting doubt about the notice.
  if (offer.manual) return `new v${version} (now ${now}) - run '/upgrade'`
  return `new v${version} (now ${now}) - updating`
}

/**
 * The transcript lines that carry the download URLs.
 *
 * One line per source, so each URL is a whole line a terminal or a mouse selection
 * can copy without dragging neighbouring text along. The wording matches the CLI's
 * `--auto` notice on purpose: it is the same sentence a person sees in either place.
 */
export function updateNoticeLines(offer: UpdateOffer): string[] {
  return [
    `qialike ${bareVersion(offer.version)} is available (you have ${offer.installed}) — download it and replace the file by hand:`,
    ...offer.urls,
  ]
}
