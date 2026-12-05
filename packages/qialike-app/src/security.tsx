/**
 * The `/security` panel — the user-facing half of the local directory guard.
 * `security-paths.ts` owns the whole policy (the persisted
 * `security.protected_paths` section, `checkProtectedPath`'s refusals, and the
 * tool pre-execute decision); this module only edits and shows that list.
 *
 * WHY A DIRECTORY BROWSER. The directories worth protecting are usually the
 * ones the workspace does NOT contain (`~/client-work`, `~/.ssh`), and an
 * absolute path typed from memory is exactly how a protection quietly protects
 * nothing. `checkProtectedPath` refuses a typo (a non-existent path), but only
 * a listing makes the intended target visible before it is committed. So the
 * panel opens on `homedir()`, and `space` protects the directory being SHOWN —
 * not the highlighted child: the user is protecting what he is looking at.
 *
 * WHY MODULE-LEVEL STATE. The `tui` service calls the three entry points
 * separately: `register` takes `render` and `handleKey` as plain functions, and
 * `CommandItem.run` receives only the argument string. `theme-picker.tsx` keeps
 * its dialog state the same way for the same reason. There is at most one open
 * panel per process, so a module singleton IS the model.
 *
 * WHY REPAINTS GO THROUGH `setPanel`. `Store.notify()` is private and must stay
 * so; the published `setPanel` notifies even when the id does not change, which
 * is the route `openThemePicker`/`themePickerKey` already take. Every mutation
 * below ends in `repaint()`.
 *
 * WHAT THE FOOTER MUST KEEP SAYING. This panel edits the tool-layer fence AND
 * the kernel mask that `apps/tui-bin/harness-patches/protected-roots.mjs`
 * installs — but the mask does not exist under `danger-full-access` (the shell
 * is unconfined there by definition) and on Windows it constrains writes only.
 * `boundaryLines()` states those gaps, in the same terms `security-paths.ts`'s
 * header and the README use. Do not shorten it into a promise the mechanism
 * cannot keep.
 *
 * PATHS ARE DISPLAYED `~`-SHORTENED (`display()`), STORED ABSOLUTE. The list in
 * `qialike.json` is written by `security-paths.ts` as canonical absolute paths;
 * this panel only ever passes canonical absolute paths back to it, so the two
 * forms cannot drift into a protection that names something else.
 *
 * @module @qialike/qialike-app/security
 */

import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, sep, win32 } from 'node:path'
import React, { useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxMode, Store, TuiPanelDefinition } from './index.tsx'
import type { RawKey } from './stdin.ts'
import { theme } from './theme.ts'
import { dialogListContains, dialogListIndexFromRow, useListGeometry } from './list-geometry.ts'
import {
  canonicalize,
  checkProtectedPath,
  covers,
  expandHome,
  protectedRootOf,
  readProtectedPaths,
  writeProtectedPaths,
} from './security-paths.ts'

/** Stable Cordis plugin name. */
export const name = 'tui-security'

/**
 * Services this plugin needs to mount.
 *
 * `sandboxPolicy` is deliberately absent: this cordis version's `inject` has no
 * optional form, so listing a service holds the whole plugin (and with it
 * `/security`) until that service exists. The policy is read through `ctx.get`
 * instead — only the footer's full-access warning uses it, and the panel is
 * useful without it (see `boundaryLines`).
 */
export const inject = ['tui', 'tuiStore']

// ── the panel's model ───────────────────────────────────────────────────────

/** Which of the two lists owns the keyboard and the mouse. `list-geometry.ts`
 *  holds exactly ONE box, so the pointer acts on the focused list — pressing
 *  `[`/`]` is what moves both the highlight and the pointer target. */
type Pane = 'browse' | 'protected'

/** A message the user must read: a refusal (`checkProtectedPath`) or a result. */
interface Notice {
  readonly tone: 'success' | 'warning'
  readonly text: string
}

/** The outcome of an add/remove, so the panel and the command word it the same. */
type Mutation = Notice

interface SecurityState {
  open: boolean
  /** Directory the browser shows. Home at open, then wherever the user walked. */
  browseDir: string
  /** Highlighted browser row (index into `browseDirectory(browseDir).rows`). */
  index: number
  /** Highlighted entry of the protected list. */
  protectedIndex: number
  /** Scroll windows captured during render, so a hovered screen row maps back to
   *  a flat index (`dialogListIndexFromRow` returns a VISIBLE row). */
  top: number
  protectedTop: number
  focus: Pane
  notice: Notice | null
  /** The path armed by the FIRST `d`; the SECOND one removes it. A string rather
   *  than an index because an index silently names a different entry after an
   *  add/remove shifted the list. Any other key clears it, so a stray press
   *  cannot leave a removal armed (`/sessions`' Ctrl+D behaves the same way). */
  pendingRemove: string | null
}

const state: SecurityState = {
  open: false,
  browseDir: '',
  index: 0,
  protectedIndex: 0,
  top: 0,
  protectedTop: 0,
  focus: 'browse',
  notice: null,
  pendingRemove: null,
}

/** The effective sandbox mode the policy service reports, when the tree has one.
 *  Assigned once in `apply`; `store.permission` alone is the view-side value and
 *  can lag the session log, so the warning fires when EITHER says full access
 *  (the fail-closed direction: a stale view value must not hide a real gap). */
let policyModeOf: () => SandboxMode | undefined = () => undefined

// ── paths and listings ──────────────────────────────────────────────────────

/** `~`-shortened path for display only; nothing is ever written back in this form. */
function display(path: string): string {
  const home = homedir()
  if (path === home) return '~'
  const prefix = home.endsWith(sep) ? home : home + sep
  return path.startsWith(prefix) ? `~${sep}${path.slice(prefix.length)}` : path
}

/** One row of the browser list. */
interface BrowseRow {
  /** Directory this row opens (`..` is the parent). */
  readonly path: string
  /** `../` for the parent, `<name>/` for a child. */
  readonly label: string
  /** `..` — never the thing `space` protects. */
  readonly parent: boolean
  /** A `.`-prefixed name: listed (the user may need it) but dimmed. */
  readonly hidden: boolean
}

interface Listing {
  readonly rows: readonly BrowseRow[]
  /** The OS message when the directory could not be read; the panel stays put. */
  readonly error?: string
}

/** `Error.message` without an `any` at the catch site. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * `path` in the dialect a platform really uses.
 *
 * `node:path`'s defaults are the HOST's dialect, which is what production runs —
 * but it also makes every Windows branch unreachable from a test on Linux, and an
 * unreachable branch is how a multi-root bug ships twice. Threading the dialect
 * lets a Linux test drive the Windows rules for real.
 * @param platform - the platform whose path rules to use.
 * @returns the matching `node:path` dialect.
 */
function dialectOf(platform: NodeJS.Platform): typeof posix {
  return platform === 'win32' ? win32 : posix
}

/**
 * Whether `dir` names the ROOT of its tree — `/` on POSIX, `C:\` on Windows.
 *
 * Expressed through `parse().root` rather than `dirname(dir) === dir`, because
 * the two questions differ on Windows: `dirname` answers "is there a parent",
 * `root` answers "which tree is this". Windows has ONE ROOT PER DRIVE with no
 * common ancestor, so a browser that only asks the first question stops at
 * `C:\` and can never see `E:\`.
 * @param dir - a path to test.
 * @param platform - the dialect to read it in.
 * @returns true when `dir` is a root and therefore has no `../`.
 */
export function isRootPath(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  return dialectOf(platform).parse(dir).root === dir
}

/**
 * The Windows drive roots that currently exist.
 *
 * Windows has no filesystem-wide root to walk up to, so the drives have to be
 * ENUMERATED to be reachable at all — that is the whole reason this panel could
 * only ever show `C:` (reported from a copy running out of `E:\work`). Probing
 * the 26 letters is portable and needs no PowerShell, no `wmic` and no child
 * process; a letter with no ready volume (an empty card reader, a disconnected
 * network share) throws and is skipped rather than listed as a dead entry.
 * @returns the existing drive roots, `C:\` first-scan order (i.e. alphabetical).
 */
export function windowsDrives(): string[] {
  if (process.platform !== 'win32') return []
  const drives: string[] = []
  for (let letter = 65; letter <= 90; letter += 1) {
    const root = `${String.fromCharCode(letter)}:\\`
    try {
      if (statSync(root).isDirectory()) drives.push(root)
    } catch {
      // No such volume, or none that is ready right now: not a browse target.
    }
  }
  return drives
}

/** Options that exist for TESTS: the real call sites pass neither. */
export interface BrowseOptions {
  readonly platform?: NodeJS.Platform
  /** Injected drive enumeration, so the Windows branch is testable off Windows. */
  readonly drives?: () => readonly string[]
}

/**
 * Read one directory level for the browser.
 *
 * Subdirectories only — the guarded tools judge paths, not file contents, so
 * files would be rows that can be highlighted and then do nothing. `.`-entries
 * are listed (a dimmed `.config` is a likelier target than its absence) and
 * `../` leads whenever a parent exists. Symbolic links are listed WITHOUT being
 * resolved: entering one is an ordinary `readdirSync`, so a broken link or a link
 * loop lands in `error` instead of throwing out of a render.
 *
 * AT A WINDOWS DRIVE ROOT the `../` slot carries the OTHER DRIVES instead. There
 * is no parent to walk to, and offering nothing there is what made every drive
 * but the starting one unreachable; the row is still marked `parent: true` so it
 * is never mistaken for a directory that could be protected on its own (a whole
 * volume is refused by `checkProtectedPath`).
 * @param dir - the directory to list.
 * @param options - test seams (platform, drive enumeration).
 * @returns the rows, or an `error` when the directory cannot be read.
 */
export function browseDirectory(dir: string, options: BrowseOptions = {}): Listing {
  const platform = options.platform ?? process.platform
  const dialect = dialectOf(platform)
  const rows: BrowseRow[] = []
  if (!isRootPath(dir, platform)) {
    rows.push({ path: dialect.dirname(dir), label: '../', parent: true, hidden: false })
  } else if (platform === 'win32') {
    const root = dialect.parse(dir).root
    for (const drive of (options.drives ?? windowsDrives)()) {
      // The drive being browsed is already "here": listing it would be a row that
      // reloads the same directory under a different spelling.
      if (drive.toLowerCase() === root.toLowerCase()) continue
      rows.push({ path: drive, label: drive, parent: true, hidden: false })
    }
  }
  let names: string[]
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
  } catch (error) {
    return { rows, error: errorText(error) }
  }
  names.sort((a, b) => a.localeCompare(b))
  for (const entry of names) {
    rows.push({ path: dialect.join(dir, entry), label: `${entry}/`, parent: false, hidden: entry.startsWith('.') })
  }
  return { rows }
}

/**
 * The directory a protection key acts on.
 *
 * These are DIFFERENT directories and conflating them was a real defect: `space`
 * originally protected the directory being SHOWN, so standing in `~` with
 * `test/` highlighted protected `~` and answered "your home directory cannot be
 * protected" — while the user had unambiguously selected a row. The cursor is
 * the selection, so:
 *  - `highlight` (`space`) acts on the row under the cursor;
 *  - `here` (`a`) acts on the directory the browser is showing.
 * An empty listing leaves `space` no row, and "this directory" is then the only
 * meaning it can carry.
 * @param mode - which of the two keys was pressed.
 * @param row - the highlighted row, or undefined when the listing is empty.
 * @param browseDir - the directory the browser is showing.
 * @returns the absolute path to protect.
 */
export function protectTarget(
  mode: 'highlight' | 'here',
  row: BrowseRow | undefined,
  browseDir: string,
): string {
  return mode === 'highlight' && row !== undefined ? row.path : browseDir
}

// ── the list, as the user edits it ──────────────────────────────────────────

/** Add `input` (a command argument or the browser's own directory).
 *  `workspaceRoot` is `undefined` when the surface has not reported one yet; the
 *  guard then cannot apply its workspace rule, which is the honest behaviour —
 *  it is the same "unknown" the empty string means there. */
export function addProtected(input: string, workspaceRoot: string | undefined): Mutation {
  // `checkProtectedPath` is the single gate: the root, `$HOME`, any path that
  // covers the workspace, and non-directories are refused there, with the reason
  // the user needs to read (a typo MUST NOT look like a working protection).
  const checked = checkProtectedPath(input, { workspaceRoot })
  if (!checked.ok) return { tone: 'warning', text: `not protected: ${checked.rejection.reason}` }
  const current = readProtectedPaths()
  const covering = protectedRootOf(current, checked.path)
  if (covering !== undefined) {
    return { tone: 'warning', text: `${display(checked.path)} is already off limits (covered by ${display(covering)})` }
  }
  if (!writeProtectedPaths([...current, checked.path])) {
    return { tone: 'warning', text: 'not saved: the qialike config file is not writable' }
  }
  return { tone: 'success', text: `protected ${display(checked.path)}` }
}

/** Whether `path` is an existing directory (the panel only ever stores those). */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Remove the entry responsible for `input`. */
export function removeProtected(input: string): Mutation {
  const target = canonicalize(expandHome(input))
  const current = readProtectedPaths()
  // Exact first (through `covers` in both directions, i.e. the shared comparison
  // key): `rm` must act on the entry the user named whenever there is one.
  const exact = current.findIndex((entry) => covers(entry, target) && covers(target, entry))
  if (exact >= 0) return removeProtectedAt(exact)
  // A CHILD path removes the entry that covers it (`security-paths.ts`'s own
  // relation), and only when that path really exists: `rm ~/test/typo` must not
  // unprotect `~/test` merely because the typo sits inside it lexically. A
  // protected directory deleted from disk is still removable with `d` in the
  // panel, which addresses the entry by position.
  if (!isDirectory(target)) return { tone: 'warning', text: `${display(target)} is not protected` }
  const covering = current.findIndex((entry) => covers(entry, target))
  if (covering >= 0) return removeProtectedAt(covering)
  return { tone: 'warning', text: `${display(target)} is not protected` }
}

/**
 * Which stored entry a removal request names, if any.
 *
 * Two relations, in order, and the asymmetry is the point:
 *  - EXACT (`covers` both ways) always wins, because the user named that entry;
 *  - COVERING is accepted only when the named path still EXISTS as a directory,
 *    so `d` on `~/test/typo` cannot silently unprotect `~/test` on lexical
 *    containment alone — the same rule `removeProtected` applies to `/security rm`,
 *    kept in one place instead of two.
 * @param entries - the current list, in stored order.
 * @param target - the path the removal request names.
 * @returns the entry's index, or a reason it names none.
 */
export function resolveRemoval(
  entries: readonly string[],
  target: string,
): { index: number } | { unmatched: string } {
  const exact = entries.findIndex((entry) => covers(entry, target) && covers(target, entry))
  if (exact >= 0) return { index: exact }
  if (!isDirectory(target)) return { unmatched: `${display(target)} is not protected` }
  const covering = entries.findIndex((entry) => covers(entry, target))
  if (covering >= 0) return { index: covering }
  return { unmatched: `${display(target)} is not protected` }
}

/** Remove one entry by position (the second `d`, and the `/security rm` path). */
export function removeProtectedAt(index: number): Mutation {
  const current = readProtectedPaths()
  const entry = current[index]
  if (entry === undefined) return { tone: 'warning', text: 'nothing to remove there' }
  if (!writeProtectedPaths(current.filter((_, i) => i !== index))) {
    return { tone: 'warning', text: 'not saved: the qialike config file is not writable' }
  }
  return { tone: 'success', text: `unprotected ${display(entry)}` }
}

// ── repaint and open/close ──────────────────────────────────────────────────

/**
 * Repaint by re-selecting the same panel id: `Store.notify()` is private, and
 * `setPanel` notifies on an unchanged id (the reason `theme-picker.tsx` uses it
 * too).
 */
function repaint(store: Store): void {
  store.setPanel('security')
}

/**
 * Open the panel on `homedir()`: the workspace is one refusal case anyway
 * (`checkProtectedPath` rejects anything covering it), so it is the wrong place to
 * start browsing from.
 * @param store - the live store, for the repaint.
 * @param startDir - where the browser opens; defaults to `homedir()`. Injectable
 *   because `homedir()` cannot be redirected at runtime, which made every
 *   test of the KEYBOARD paths impossible to aim.
 */
export function openSecurity(store: Store, startDir: string = homedir()): void {
  state.open = true
  state.browseDir = startDir
  state.index = 0
  state.protectedIndex = 0
  state.focus = 'browse'
  state.notice = null
  state.pendingRemove = null
  repaint(store)
}

// ── keys ────────────────────────────────────────────────────────────────────

/** Clamp a list index into range (no wrap: a directory browser wraps wrong). */
function clampIndex(index: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(index, total - 1))
}

/** The window start that keeps `selected` centered (theme-picker/models rule). */
function windowStart(selected: number, rows: number, total: number): number {
  return Math.max(0, Math.min(selected - Math.floor(rows / 2), Math.max(0, total - rows)))
}

/** Move the highlighted row of the focused list. */
function moveFocus(delta: number, entries: readonly string[], rows: readonly BrowseRow[]): void {
  if (state.focus === 'protected') state.protectedIndex = clampIndex(state.protectedIndex + delta, entries.length)
  else state.index = clampIndex(state.index + delta, rows.length)
}

/** Home/End: the first or last row of the focused list. */
function jumpFocus(toEnd: boolean, entries: readonly string[], rows: readonly BrowseRow[]): void {
  if (state.focus === 'protected') state.protectedIndex = toEnd ? Math.max(0, entries.length - 1) : 0
  else state.index = toEnd ? Math.max(0, rows.length - 1) : 0
}

/** Walk the browser one level down (a row) or up (`..` is just another row). */
function enterRow(store: Store, row: BrowseRow): void {
  // Probe before moving: a symlink to a file, or a directory that lost its
  // permission bit since the listing, must leave the browser where it works.
  const probe = browseDirectory(row.path)
  if (probe.error !== undefined) {
    state.notice = { tone: 'warning', text: `cannot read ${display(row.path)} — ${probe.error}` }
    repaint(store)
    return
  }
  state.browseDir = row.path
  state.index = 0
  state.notice = null
  repaint(store)
}

/** Walk the browser up one level. */
function goUp(store: Store): void {
  const parent = dirname(state.browseDir)
  if (parent === state.browseDir) {
    // Windows has a root PER DRIVE, so "the filesystem root" would be a lie there —
    // and the useful next step is different too: pick another drive, not walk up.
    state.notice = {
      tone: 'warning',
      text: process.platform === 'win32'
        ? 'already at the root of this drive — pick another drive from the list'
        : 'already at the filesystem root',
    }
  } else {
    state.browseDir = parent
    state.index = 0
    state.notice = null
  }
  repaint(store)
}

/**
 * Consume one key while the panel is active. Always `true`: a fullscreen panel
 * owns the keyboard (see `themePickerKey` for the same contract).
 */
export function securityKey(k: RawKey, store: Store): boolean {
  if (!state.open) return false
  const entries = readProtectedPaths()
  const rows = browseDirectory(state.browseDir).rows
  const count = rows.length
  const char = k.char ?? ''
  const plain = char.length === 1 && !k.ctrl && !k.meta ? char : ''

  // Mouse first (theme-picker/models order). A press is consumed without acting;
  // a RELEASE selects the row under the pointer — a click never enters anything,
  // because a mis-click that navigates and a mis-click that deletes look alike.
  if (k.mousePress) return true
  if (k.mouseRelease) {
    const kind = store.mouseRelease(k.mouseRelease.row, k.mouseRelease.col)
    const at = k.mouseRelease
    if (kind === 'click' && dialogListContains(at.row, at.col)) {
      const visible = dialogListIndexFromRow(at.row, at.col)
      if (visible >= 0) {
        if (state.focus === 'protected') state.protectedIndex = clampIndex(state.protectedTop + visible, entries.length)
        else state.index = clampIndex(state.top + visible, count)
        repaint(store)
      }
    }
    return true
  }
  if (k.mouseMove !== undefined) {
    // The registered geometry belongs to the FOCUSED list, so a hover can only
    // mean that list's rows (see `Pane`).
    const visible = dialogListIndexFromRow(k.mouseMove.row, k.mouseMove.col)
    if (visible >= 0) {
      if (state.focus === 'protected') state.protectedIndex = clampIndex(state.protectedTop + visible, entries.length)
      else state.index = clampIndex(state.top + visible, count)
      repaint(store)
    }
    return true
  }
  if (k.wheelUp !== undefined || k.wheelDown !== undefined) {
    // Upstream already dropped a tick outside the dialog's list box.
    moveFocus(k.wheelDown !== undefined ? 1 : -1, entries, rows)
    repaint(store)
    return true
  }

  // ANY other key disarms a first Ctrl+D: a removal must expire the moment the
  // user does something else, or a stale arm would fire on a second press meant
  // for a different row. Esc closes the panel outright, arm included. The
  // confirm itself is exempt — without that, Ctrl+D would disarm and then arm
  // again forever and never remove anything.
  // TWO exemptions, and both are load-bearing: the confirming Ctrl+D (or nothing
  // could ever complete), and Esc (which owns its own two-step handling below —
  // letting this rule disarm first would make Esc look unarmed and close the
  // panel, turning "no, don't delete" into "discard this panel").
  const keepsArm = (k.ctrl === true && char === 'd') || k.escape === true || (k.ctrl === true && char === 'c')
  if (state.pendingRemove !== null && !keepsArm) {
    state.pendingRemove = null
    if (state.notice?.tone === 'warning') state.notice = null
  }

  if (k.escape === true || (k.ctrl === true && char === 'c')) {
    // TWO-STEP, exactly like `/sessions`: an armed removal is cancelled by Esc and
    // the dialog STAYS OPEN. Closing here would make Esc mean "discard my whole
    // session in this panel" when the user only meant "no, don't delete that".
    if (state.pendingRemove !== null) {
      state.pendingRemove = null
      state.notice = null
      repaint(store)
      return true
    }
    state.open = false
    state.notice = null
    store.setPanel('conversation')
    return true
  }

  // Focus switch: `[` = protected list, `]` = browser. Two keys, no Tab — Tab is
  // the composer's sandbox-mode cycle on the conversation surface, and reusing it
  // inside a dialog that TALKS about that mode invites the wrong reflex.
  if (plain === '[') { state.focus = 'protected'; repaint(store); return true }
  if (plain === ']') { state.focus = 'browse'; repaint(store); return true }

  if (k.upArrow === true || plain === 'k') { moveFocus(-1, entries, rows); repaint(store); return true }
  if (k.downArrow === true || plain === 'j') { moveFocus(1, entries, rows); repaint(store); return true }
  if (k.pageUp === true) { moveFocus(-10, entries, rows); repaint(store); return true }
  if (k.pageDown === true) { moveFocus(10, entries, rows); repaint(store); return true }
  if (k.home === true) { jumpFocus(false, entries, rows); repaint(store); return true }
  if (k.end === true) { jumpFocus(true, entries, rows); repaint(store); return true }

  if (k.return === true || k.rightArrow === true || plain === 'l') {
    if (state.focus === 'protected') {
      // Enter on a protected entry only POINTS the browser at it — read-only, so
      // it cannot be mistaken for an edit.
      const entry = entries[state.protectedIndex]
      if (entry !== undefined) {
        const probe = browseDirectory(entry)
        if (probe.error !== undefined) state.notice = { tone: 'warning', text: `cannot read ${display(entry)} — ${probe.error}` }
        else { state.browseDir = entry; state.index = 0; state.focus = 'browse'; state.notice = null }
      }
      repaint(store)
      return true
    }
    const row = rows[state.index]
    if (row !== undefined) enterRow(store, row)
    return true
  }

  if (k.leftArrow === true || plain === 'h' || k.backspace === true) { goUp(store); return true }

  // TWO keys, because the two intended targets are different directories and
  // conflating them was a real defect: `space` used to protect the directory
  // being SHOWN, so standing in `~` with `test/` highlighted protected `~` and
  // reported "your home directory cannot be protected" — the user read the
  // highlight as the selection, which is exactly what it looks like.
  //   space → the HIGHLIGHTED row (the thing the cursor is on);
  //   a     → the directory the browser is SHOWING (what `Enter` walked into).
  if (plain === ' ' || plain === 'a') {
    state.notice = addProtected(
      protectTarget(plain === ' ' ? 'highlight' : 'here', rows[state.index], state.browseDir),
      store.workspace,
    )
    repaint(store)
    return true
  }

  // Ctrl+D works from EITHER list, and always takes TWO presses. Same key, same
  // two-press contract, as `/sessions`' delete: one destructive gesture per
  // surface, so a user who has learned it once has learned it everywhere.
  //
  // Why not a bare `d`: an unmodified letter is far too easy to fire by accident
  // in a dialog whose whole point is guarding directories, and Ctrl+D already
  // means "remove" elsewhere in this TUI. The earlier design went further the
  // wrong way — it demanded `[` to move focus onto the protected list first,
  // which was a dead end nobody could guess; the target is now simply the
  // highlighted row, whichever pane owns the cursor.
  if (k.ctrl === true && char === 'd') {
    const target = state.focus === 'protected'
      ? entries[state.protectedIndex]
      // The SAME rule `space` uses ({@link protectTarget}), not a second reading of
      // "the selected thing": two keys with two notions of the target is how the
      // earlier `space` defect happened.
      : protectTarget('highlight', rows[state.index], state.browseDir)
    if (target === undefined) {
      state.notice = { tone: 'warning', text: 'nothing highlighted to unprotect' }
      repaint(store)
      return true
    }
    const resolved = resolveRemoval(entries, target)
    if ('unmatched' in resolved) {
      state.pendingRemove = null
      state.notice = { tone: 'warning', text: resolved.unmatched }
      repaint(store)
      return true
    }
    if (state.pendingRemove !== target) {
      state.pendingRemove = target
      state.notice = null
      repaint(store)
      return true
    }
    state.pendingRemove = null
    state.notice = removeProtectedAt(resolved.index)
    state.protectedIndex = clampIndex(state.protectedIndex, readProtectedPaths().length)
    repaint(store)
    return true
  }

  if (plain === 'd') {
    // A bare `d` used to remove. Silence here is the dead end this panel has been
    // reported for twice ("nothing happened, what does this mean?"), so the key
    // answers with the binding instead of being swallowed.
    state.pendingRemove = null
    state.notice = { tone: 'warning', text: 'unprotect is Ctrl+D (press it twice)' }
    repaint(store)
    return true
  }

  return true
}

// ── render ──────────────────────────────────────────────────────────────────

/** Rows `text` needs at `width` — the budget for the wrapping footer lines, so
 *  their own wrapping cannot push the title off the top (Ink 4 has no scroll). */
function lineRows(text: string, width: number): number {
  return Math.max(1, Math.ceil(text.length / Math.max(20, width)))
}

/** One footer line about what the protection does NOT cover. */
interface BoundaryLine {
  readonly text: string
  /** The full-access gap: painted in the warning colour, not as grey fine print. */
  readonly emphasis: boolean
}

/**
 * The honest boundary of the protection, in the order the user must read it.
 *
 * `security-paths.ts` and `protected-roots.mjs` fence the harness's file tools
 * on every platform and, on Linux/macOS, the shell as well — but the mask is
 * absent under full access and constrains Windows writes only. Each case below
 * names the gap rather than a general promise.
 */
export function boundaryLines(
  store: Store,
  protectedCount: number,
  // Injected so the platform branches can be TESTED: `process.platform` is
  // read-only at runtime, and a footer nobody exercises is exactly how an
  // over-claiming sentence survives (this one did, until a review read it).
  platform: NodeJS.Platform = process.platform,
): BoundaryLine[] {
  const fullAccess = store.permission === 'danger-full-access' || policyModeOf() === 'danger-full-access'
  const lines: BoundaryLine[] = []
  if (fullAccess && protectedCount > 0) {
    lines.push({
      emphasis: true,
      text: 'Full access is on: no kernel mask is installed, so only the command-text check stands between a shell command and these directories — and that check cannot see a path assembled at runtime. The file tools stay blocked.',
    })
  }
  if (platform === 'win32') {
    lines.push({
      emphasis: true,
      // NOT "the ACL mask blocks writes": no mask exists for these directories on
      // Windows. `protectedRoots` is consumed only by the bwrap and Seatbelt
      // profile builders; the ACL runner reads the mode and the workspace root and
      // nothing else. The only write denial there is the ordinary
      // `workspace-write` fence, which does NOT cover a protected directory that
      // sits INSIDE the workspace.
      text: 'Windows: there is no kernel mask for these directories. Reads and writes are refused by the file tools, and a shell command that NAMES one of them is refused too — but a command that builds the path at runtime is not caught, and a protected directory inside the workspace stays shell-writable.',
    })
  }
  if (lines.length === 0) {
    lines.push({
      emphasis: false,
      // NOT an unqualified "the shell is covered": a Linux host that falls back to
      // Landlock (bwrap unavailable) cannot express a subtraction at all — its
      // profile is an allow-list — so the mask silently does not exist there.
      // The file-tool fence does, on every platform.
      text: 'Linux/macOS: the kernel mask covers shell reads and writes too — except on a Landlock-only Linux host, where the sandbox cannot mask a path. The file tools block reads and writes on every platform.',
    })
  }
  return lines
}

/** One horizontal rule inside the panel; the box border only frames it. */
function Divider({ width }: { width: number }): React.ReactNode {
  return <Text color={theme.borderSubtle} wrap="truncate">{'─'.repeat(Math.max(0, width))}</Text>
}

/**
 * Render the fullscreen panel: the protected list, the directory browser, and
 * the footer that says what the protection does not cover.
 */
export function SecurityDialog({ store }: { store: Store }): React.ReactNode {
  // One ref is attached to whichever list is FOCUSED: `list-geometry.ts` holds a
  // single box, and models.tsx solves the same problem with a shared ref.
  const listRef = useRef<DOMElement>(null)
  if (!state.open) return null

  const entries = readProtectedPaths()
  const listing = browseDirectory(state.browseDir)
  const rows = listing.rows

  const boxWidth = Math.min(108, Math.max(44, store.width - 8))
  const contentWidth = Math.max(20, boxWidth - 4)
  const boxHeight = Math.max(12, store.rows - 2)
  const contentRows = Math.max(8, boxHeight - 2)

  const hint = '↑/↓ move · Enter open · ← back · space protect highlighted · a protect this directory · Ctrl+D unprotect (×2) · [ ] switch list · Esc close'
  const compactHint = '↑/↓ · Enter open · space protect sel. · a this dir · Ctrl+D remove ×2 · Esc'
  const boundary = boundaryLines(store, entries.length)
  const noticeRows = state.notice === null ? 0 : 1
  // The armed removal gets its own line, like `/sessions`' inline confirm — it
  // must be budgeted, or on a short terminal it would push the title off the top.
  const armRows = state.pendingRemove === null ? 0 : 1
  const boundaryRows = boundary.reduce((n, line) => n + lineRows(line.text, contentWidth), 0)
  // title + 3 rules + browse title, plus the wrapping footer.
  const chrome = (hintRows: number): number => 5 + hintRows + noticeRows + armRows + boundaryRows
  // A short terminal shrinks the hint before it shrinks the lists: the lists are
  // the panel, and a hint wrapping over them clips the title off the top (Ink 4
  // has no scroll — the failure models.tsx's `rows - 15` budget guards against).
  const hintText = chrome(lineRows(hint, contentWidth)) + 2 > contentRows ? compactHint : hint
  const hintRows = lineRows(hintText, contentWidth)
  const body = Math.max(2, contentRows - chrome(hintRows))
  const protectedRows = Math.max(1, Math.min(Math.max(entries.length, 1), Math.max(2, Math.floor(body / 3))))
  const browseRows = Math.max(1, body - protectedRows)

  const protectedIndex = entries.length > 0 ? Math.min(state.protectedIndex, entries.length - 1) : -1
  const protectedTop = entries.length === 0 ? 0 : windowStart(protectedIndex, protectedRows, entries.length)
  const selectedIndex = rows.length > 0 ? Math.min(state.index, rows.length - 1) : -1
  const top = rows.length === 0 ? 0 : windowStart(selectedIndex, browseRows, rows.length)
  const protectedVisible = entries.slice(protectedTop, protectedTop + protectedRows)
  const browseVisible = listing.error === undefined ? rows.slice(top, top + browseRows) : []
  // Captured for the pointer mapping: a hovered screen row is a VISIBLE row.
  state.top = top
  state.protectedTop = protectedTop
  useListGeometry(listRef, state.focus === 'protected' ? protectedVisible.length : browseVisible.length, 1, [
    state.focus,
    state.browseDir,
    state.index,
    state.protectedIndex,
    entries.length,
    rows.length,
    store.rows,
  ])

  return (
    <Box flexDirection="column" height={store.rows} alignItems="center" justifyContent="center">
      <Box position="absolute" width="100%" height={store.rows} flexDirection="column">
        <Text backgroundColor={theme.bg} wrap="wrap">{' '.repeat(Math.max(0, store.width * store.rows))}</Text>
      </Box>
      <Box width={boxWidth} height={boxHeight} borderStyle="round" borderColor={theme.border} flexDirection="column" paddingX={1}>
        <Box flexDirection="column" height={contentRows}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold color={theme.accent}>Security · protected directories</Text>
            <Text dimColor>{entries.length === 0 ? 'none yet' : `${entries.length} protected`}</Text>
          </Box>
          <Divider width={contentWidth} />
          <Box flexDirection="column" height={protectedRows} ref={state.focus === 'protected' ? listRef : undefined}>
            {protectedVisible.map((entry, i) => {
              const index = protectedTop + i
              const selected = index === protectedIndex
              return (
                <Text key={entry} wrap="truncate" inverse={selected} color={selected ? theme.accent : theme.text}>
                  {selected ? '› ' : '  '}✗ {display(entry)}
                </Text>
              )
            })}
            {entries.length === 0 && (
              <Text dimColor wrap="truncate">no protected directories yet — space protects the directory shown below</Text>
            )}
          </Box>
          <Divider width={contentWidth} />
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold color={state.focus === 'browse' ? theme.accent : theme.text} wrap="truncate">
              Browse {display(state.browseDir)}
            </Text>
            <Text dimColor>{state.focus === 'browse' ? 'focus: browse' : 'focus: protected'}</Text>
          </Box>
          <Box flexDirection="column" height={browseRows} ref={state.focus === 'browse' ? listRef : undefined}>
            {listing.error !== undefined ? (
              <Text color={theme.warning} wrap="truncate">cannot read this directory — {listing.error}</Text>
            ) : (
              browseVisible.map((row, i) => {
                const index = top + i
                const selected = index === selectedIndex
                // A child already inside a protected root says so, so the marker is
                // not a mystery the user has to guess the origin of.
                const covered = protectedRootOf(entries, row.path) !== undefined
                return (
                  <Text key={row.path} wrap="truncate" inverse={selected}
                    color={selected ? theme.accent : undefined}
                    dimColor={row.hidden && !selected}>
                    {selected ? '› ' : '  '}{row.label}{covered ? '  ✗' : ''}
                  </Text>
                )
              })
            )}
            {listing.error === undefined && browseVisible.length === 0 && (
              <Text dimColor wrap="truncate">no subdirectories</Text>
            )}
          </Box>
          <Divider width={contentWidth} />
          <Text dimColor wrap="wrap">{hintText}</Text>
          {state.pendingRemove !== null && (
            <Text wrap="truncate" color={theme.warning}>
              unprotect "{display(state.pendingRemove)}"? Ctrl+D again to confirm · Esc to cancel
            </Text>
          )}
          {state.notice !== null && (
            <Text wrap="truncate" color={state.notice.tone === 'success' ? theme.success : theme.warning}>
              {state.notice.text}
            </Text>
          )}
          {boundary.map((line) => (
            <Text key={line.text} wrap="wrap" color={line.emphasis ? theme.warning : theme.textMuted}>{line.text}</Text>
          ))}
        </Box>
      </Box>
    </Box>
  )
}

// ── the plugin ──────────────────────────────────────────────────────────────

/**
 * Register the `security` fullscreen panel and the `/security` command.
 *
 * The store and the policy are resolved ONCE here and captured, exactly like
 * `theme-plugin.ts`: the panel functions above are module-level because `render`
 * and `handleKey` are called as plain functions by the registry.
 */
export function apply(ctx: Context): void {
  const tui = ctx.get('tui') as {
    commands: { register(c: { name: string; hint: string; run: (arg: string) => void }): void }
    panels?: { register(def: TuiPanelDefinition): void }
  } | undefined
  const store = ctx.get('tuiStore') as Store | undefined
  if (tui === undefined) return

  // Optional by design (see `inject`): only the footer's full-access warning uses
  // it, and `store.permission` already covers the common case.
  const policy = ctx.get('sandboxPolicy') as
    | { resolve(request?: { session?: unknown }): { mode?: SandboxMode } }
    | undefined
  if (policy !== undefined) {
    policyModeOf = () => {
      try {
        return policy.resolve().mode
      } catch {
        return undefined // a tree that cannot resolve yet: fall back to the view value
      }
    }
  }

  tui.panels?.register({
    id: 'security',
    mode: 'fullscreen',
    render: (s) => <SecurityDialog store={s} />,
    handleKey: (k, s) => securityKey(k, s),
  })

  tui.commands.register({
    name: 'security',
    hint: 'protect a directory from the model (browse / add / remove)',
    run: (arg) => {
      const text = (arg ?? '').trim()
      const status = (msg: string): void => {
        // The command can run before (or without) a mounted surface.
        try { store?.append?.('status', msg, true) } catch { /* no surface to write to */ }
      }
      if (text === '') {
        if (store !== undefined) { openSecurity(store); return }
        const entries = readProtectedPaths()
        status(entries.length === 0 ? 'security: no protected directories' : `security: ${entries.map(display).join(', ')}`)
        return
      }
      // `/security rm <path>` — the bare `rm` is a usage error, not a path.
      const rm = /^rm(?:\s+([\s\S]+))?$/.exec(text)
      if (rm !== null) {
        const target = rm[1]?.trim() ?? ''
        if (target === '') { status('security: /security rm <path>'); return }
        const result = removeProtected(target)
        status(`security: ${result.text}`)
        return
      }
      const result = addProtected(text, store?.workspace)
      status(`security: ${result.text}`)
    },
  })
}
