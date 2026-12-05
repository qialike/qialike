/**
 * The protected-directory guard: the user-owned list of directories the model
 * must neither read nor write, and the pure decision the tool pre-execute
 * waterfall consults before a filesystem tool names a path.
 *
 * WHY THIS EXISTS BESIDE `read-policy.ts`. That guard judges path SEGMENTS
 * (`.env`, `.git`) and knows nothing about where a path lives; this one judges
 * path ROOTS (a directory the user pointed at, usually outside the workspace).
 * The two are complementary axes, so both run, in that order, and neither
 * subsumes the other: `/security ~/test` says nothing about `.env`, and the
 * segment list says nothing about `~/test`.
 *
 * WHY IT IS MODE-INDEPENDENT. `sandbox/mode` is a file-EFFECT knob the user
 * cycles with Tab, and the secrets guard is already outside it for the same
 * reason. Protecting a directory is a statement about ownership, not about how
 * wide this session's writes may be — if `danger-full-access` lifted it, the Tab
 * key would silently undo the promise the user just made. So the denial is final
 * and says so, exactly like `blockedReadReason`: the harness's escalation hint
 * would otherwise invite the model to ask for a wider mode that cannot help.
 *
 * WHAT THIS LAYER CANNOT DO. It fences the harness's file tools. A shell command
 * that names the same path is covered by the OS sandbox mask the harness patch
 * installs (`apps/tui-bin/harness-patches/protected-roots.mjs`), which is the
 * real read/write boundary on Linux (bwrap) and macOS (Seatbelt) — but not under
 * `danger-full-access` (the shell runs unconfined there by definition), not on
 * Windows reads, and not for arbitrary code execution. `README.zh.md`'s security
 * section states each of those gaps; do not let a comment here claim more.
 *
 * @module @qialike/qialike-app/security-paths
 */

import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { configPath, readSection, writeSection } from './config.ts'
import { isShellTool } from './bash-policy.ts'

/** One entry of `security.protected_paths` as the user typed it. */
export interface ProtectedPathEntry {
  /** Absolute path after `~` expansion and canonicalization. */
  readonly path: string
}

/** The tools whose path arguments this guard judges, and whether the tool walks
 *  a DIRECTORY TREE (which turns "the named path contains a protected root" from
 *  harmless into a leak).
 *
 *  `glob`/`grep` are recursive because they hand a base path to ripgrep, which
 *  descends: a search rooted above a protected directory returns that
 *  directory's contents without ever naming it. `delete` is recursive because
 *  removing a parent takes the protected child with it. `read`/`write`/`edit`/
 *  `read_image`/`move` name exactly one file or directory, so only the
 *  inside-the-root case applies to them. */
const TOOL_PATHS: Record<string, { readonly keys: readonly string[]; readonly recursive: boolean }> = {
  read: { keys: ['file_path'], recursive: false },
  read_image: { keys: ['file_path'], recursive: false },
  write: { keys: ['file_path'], recursive: false },
  edit: { keys: ['file_path'], recursive: false },
  glob: { keys: ['pattern', 'path'], recursive: true },
  grep: { keys: ['path'], recursive: true },
  delete: { keys: ['path'], recursive: true },
  move: { keys: ['source', 'destination'], recursive: true },
}

/** Expand a leading `~` (bare or `~/…`). Only the leading form is a home
 *  reference; `~user` and a `~` inside a path stay literal, so this cannot turn
 *  an ordinary filename into the user's home. */
export function expandHome(path: string, home = homedir()): string {
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2))
  return path
}

/** Lexical comparison key: normalized, absolute, trailing separator dropped and
 *  case-folded on Windows (where `C:\T` and `c:\t` are one directory). */
export function comparisonKey(path: string): string {
  let key = normalize(path)
  if (key.length > 1 && (key.endsWith(sep) || key.endsWith('/'))) key = key.slice(0, -1)
  return process.platform === 'win32' ? key.toLowerCase() : key
}

/**
 * Canonicalize one path for comparison: the nearest EXISTING ancestor through
 * `realpath`, with the not-yet-existing tail re-appended.
 *
 * A plain lexical normalization is not enough here — `~/link/x` where `~/link`
 * is a symlink into a protected directory must be refused, and no string
 * comparison can see that. Walking up keeps the answer useful for paths that do
 * not exist yet (`write ~/test/new.txt`), which is exactly the case a writer
 * hits before the first byte lands.
 * @param path - any path; relative paths resolve against the process cwd.
 * @returns the canonical absolute path.
 */
export function canonicalize(path: string): string {
  const absolute = resolve(path)
  const tail: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      // `dirname('/') === '/'`: no existing ancestor is reachable, so the
      // lexical answer is the most truthful one available.
      if (parent === current) return absolute
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * Whether `root` is `target` or an ancestor of it.
 *
 * The boundary is a SEPARATOR, not a string prefix: `/home/u/test-notes` must
 * not be treated as living inside `/home/u/test`.
 * @param root - the candidate containing directory.
 * @param target - the path to test.
 * @returns true when target lives inside root.
 */
export function covers(root: string, target: string): boolean {
  const r = comparisonKey(root)
  const t = comparisonKey(target)
  if (t === r) return true
  const prefix = r.endsWith(sep) || r.endsWith('/') ? r : r + sep
  return t.startsWith(prefix)
}

/** The first protected root that contains `target`, if any. */
export function protectedRootOf(roots: readonly string[], target: string): string | undefined {
  return roots.find((root) => covers(root, target))
}

/**
 * The base directory a `glob` pattern actually searches from.
 *
 * `glob`'s `pattern` is a GLOB, not a path (`read-policy.ts` draws the same
 * distinction for its own reasons). Comparing a raw pattern would compare
 * `~/test/**` as a literal filename and miss the directory it names, so the
 * literal prefix is cut at its last separator. A prefix that stops mid-segment
 * (`~/test*`, `~/tes?/**`) deliberately degrades to the PARENT directory, which
 * makes the ancestor rule refuse it: a wildcard that can match the protected
 * name is a wildcard that will search it.
 * @param pattern - the tool's pattern, `~`-expanded already.
 * @returns the literal base directory of the pattern.
 */
export function globBase(pattern: string): string {
  const meta = pattern.search(/[*?[\]{}]/)
  if (meta < 0) return pattern
  const prefix = pattern.slice(0, meta)
  const cut = Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\'))
  if (cut < 0) return '.'
  return prefix.slice(0, cut) === '' ? '/' : prefix.slice(0, cut)
}

/** Every string in this call that could name a path, for the given tool. */
function pathCandidates(name: string, args: unknown, cwd: string): { paths: string[]; recursive: boolean } | undefined {
  const spec = TOOL_PATHS[name]
  if (spec === undefined) return undefined
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const paths: string[] = []
  for (const key of spec.keys) {
    const value = typeof args === 'string' ? args : record[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    const expanded = expandHome(value)
    // `glob`'s pattern is the only argument here that may be a glob.
    paths.push(key === 'pattern' ? globBase(expanded) : expanded)
  }
  // A recursive tool with no path argument searches its cwd (`grep` without
  // `path` is the common case). Substituting it is what makes the ancestor rule
  // fire for a session launched at `~`, where the protected directory is one
  // level down and a bare `grep` would otherwise walk straight into it.
  if (spec.recursive && paths.length === 0) paths.push(cwd)
  return { paths, recursive: spec.recursive }
}

/** The reason a protected path is refused. Names the path, the root and the
 *  policy, and forecloses the escalation the harness would otherwise suggest. */
function insideReason(path: string, root: string): string {
  return `refusing to access ${JSON.stringify(path)}: it is inside ${JSON.stringify(root)}, a directory the user placed off limits with /security. This is a user ownership policy, not a sandbox mode — sandbox_permissions cannot lift it, and retrying the same path will fail again.`
}

/** The reason a recursive operation rooted above a protected directory is
 *  refused: the path itself is allowed, what it would WALK is not. */
function ancestorReason(path: string, root: string, tool: string): string {
  return `refusing ${JSON.stringify(path)} for ${tool}: it contains ${JSON.stringify(root)}, which the user placed off limits with /security, and this operation would descend into it. Name a path that does not cover that directory. This is a user ownership policy — sandbox_permissions cannot lift it.`
}

/**
 * Judge one candidate path against the protected list.
 * @param candidate - the path as the tool named it (`~` already expanded).
 * @param context - the protected roots, the resolution cwd, and the canonicalizer.
 * @param recursive - whether the tool walks the directory tree.
 * @param tool - the tool name, for the message.
 * @returns the deny decision, or undefined when this candidate passes.
 */
function judge(
  candidate: string,
  context: GuardContext,
  recursive: boolean,
  tool: string,
): PreToolDecision | undefined {
  if (context.roots.length === 0) return undefined
  const absolute = isAbsolute(candidate) ? candidate : resolve(context.cwd, candidate)
  const canonical = context.canonicalize(absolute)
  const inside = protectedRootOf(context.roots, canonical)
  if (inside !== undefined) return { kind: 'deny', reason: insideReason(candidate, inside) }
  if (!recursive) return undefined
  // A root under the cwd is covered by the ANCESTOR case, not this one — the
  // direction matters: `covers(candidate, root)` asks "would walking the
  // candidate reach the root", which is the leak.
  const covered = context.roots.find((root) => covers(canonical, root))
  if (covered !== undefined) return { kind: 'deny', reason: ancestorReason(candidate, covered, tool) }
  return undefined
}

/** Everything the decision needs; `canonicalize` is injectable so tests can
 *  pin the matching rules without a filesystem. */
export interface GuardContext {
  readonly roots: readonly string[]
  readonly cwd: string
  canonicalize(path: string): string
}

/**
 * Decide one tool execution against the protected-directory guard.
 * @param exec - the tool execution under decision (`name` + `arguments`).
 * @param context - the protected roots and resolution context.
 * @returns the deny decision, or `undefined` to delegate down the chain.
 */
export function protectedPathDecision(
  exec: { readonly name?: unknown; readonly arguments?: unknown },
  context: GuardContext,
): PreToolDecision | undefined {
  const name = exec.name
  if (typeof name !== 'string') return undefined
  const candidates = pathCandidates(name, exec.arguments, context.cwd)
  if (candidates === undefined) return undefined
  for (const candidate of candidates.paths) {
    const decision = judge(candidate, context, candidates.recursive, name)
    if (decision !== undefined) return decision
  }
  return undefined
}

/** The default context: real canonicalization, no injected roots. */
export const realGuardContext = (roots: readonly string[], cwd: string): GuardContext => ({ roots, cwd, canonicalize })

// ── the shell fence ─────────────────────────────────────────────────────────

/**
 * Shell spellings of one protected root.
 *
 * A command names a path the way a PERSON would, not the way `path.resolve`
 * would: `~` may be unexpanded, Windows accepts `/` as a separator, the drive
 * letter may be either case, and `%USERPROFILE%` stands in for the home
 * directory in PowerShell. All of those resolve to the same directory, so all of
 * them are searched for. Backslash doubling (`"E:\\test"` inside a JSON-quoted
 * argument) is handled by the caller's normalisation.
 */
function shellSpellings(root: string, home: string): string[] {
  const out = new Set<string>([root])
  const withForward = root.split('\\').join('/')
  out.add(withForward)
  // The separator is the ROOT's, not the host's: `sep` is `/` on Linux, and using
  // it here made every Windows root look like it was not under a Windows home —
  // `$env:USERPROFILE\\test` was never derived on CI, and the case silently
  // passed only because no test asked for it.
  const boundary = root.includes('\\') ? '\\' : '/'
  if (home !== '' && (root === home || root.startsWith(home + boundary))) {
    const tail = root.slice(home.length)
    out.add(`~${tail}`)
    out.add(`$HOME${tail}`)
    out.add(`$env:USERPROFILE${tail}`)
    out.add(`%USERPROFILE%${tail}`)
    out.add(`$env:HOME${tail}`)
  }
  return [...out].filter((form) => form.trim().length > 1)
}

/** Boundarise a spelling, so `~/test` cannot match inside `~/test-notes`. */
function spellingPattern(form: string): RegExp {
  const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // The character AFTER the path decides membership: a separator, a quote, a
  // whitespace, end-of-input, or a token that ends it. Letters/digits/`-`/`_`
  // mean the command named a DIFFERENT path that merely starts with this one.
  return new RegExp(`${escaped}(?![A-Za-z0-9_-])`, 'i')
}

/**
 * Decide one SHELL execution against the protected-directory guard.
 *
 * WHY THIS EXISTS AT ALL. `danger-full-access` is defined as "no boundary": the
 * bash/pwsh executor returns before `confine()`, so no kernel mask is installed
 * and a spawned process reaches every path the user can. On Windows that is true
 * in EVERY mode — the ACL runner constrains writes and leaves reads open, which
 * the harness documents itself. The protected list would then be a promise kept
 * only by the file tools, which is not what the user asked for.
 *
 * WHAT IT IS NOT. This is a TEXT heuristic, and it is reported as one. A command
 * that assembles the path at runtime (`$p = 'E:\test'; Get-ChildItem $p`),
 * reads it from a file, or reaches it through a variable defeats it completely.
 * It is worth having because it is cheap, it fails CLOSED for the ordinary
 * spellings (`Get-ChildItem E:\test`, `cat ~/test/key.txt`, `cp -r ~/test .`),
 * and its denial names the limitation so neither the model nor the user mistakes
 * it for a sandbox. The kernel mask remains the real boundary where one exists.
 *
 * `danger-full-access` is NOT exempt. The whole point of the user's report was
 * that switching mode silently reopened the directory; the list is an ownership
 * statement, and the mode is a file-effect knob for writes.
 * @param exec - the tool execution under decision.
 * @param roots - the protected roots, canonical.
 * @param cwd - unused today (a relative path cannot name an absolute root), kept
 *   so the signature matches `protectedPathDecision`'s context.
 * @param home - the home directory, for the `~` / `$HOME` spellings.
 * @returns the deny decision, or `undefined` when no protected spelling appears.
 */
export function protectedShellDecision(
  exec: { readonly name?: unknown; readonly arguments?: unknown },
  roots: readonly string[],
  cwd: string,
  home: string = homedir(),
): PreToolDecision | undefined {
  if (roots.length === 0) return undefined
  if (!isShellTool(exec.name)) return undefined
  const command = shellCommandOf(exec)
  if (command === '') return undefined
  // JSON-quoted arguments double every backslash (`"E:\\test"`); collapsing the
  // doubling makes one set of spellings suffice for both shells.
  const normalised = command.replace(/\\\\/g, '\\')
  for (const root of roots) {
    for (const form of shellSpellings(root, home)) {
      if (!spellingPattern(form).test(normalised)) continue
      return {
        kind: 'deny',
        reason: `refusing this ${String(exec.name)} command: it names ${JSON.stringify(form)}, which is inside ${JSON.stringify(root)} — a directory the user placed off limits with /security. This is a user ownership policy and no sandbox mode lifts it. NOTE: this is a text check on the command, NOT a sandbox — a command that builds the path at runtime (a variable, a loop, a file it reads) can still reach it, so do not try to route around it; ask the user to move the file somewhere allowed.`,
      }
    }
  }
  return undefined
}

/** The command string of a shell execution (`arguments.command`, or a bare string). */
function shellCommandOf(exec: { readonly name?: unknown; readonly arguments?: unknown }): string {
  const args = exec.arguments
  if (typeof args === 'string') return args
  if (typeof args === 'object' && args !== null) {
    const command = (args as Record<string, unknown>).command
    if (typeof command === 'string') return command
    // `pwsh` accepts `script` in some presentations; both name the same text.
    const script = (args as Record<string, unknown>).script
    if (typeof script === 'string') return script
  }
  return ''
}

// ── the persisted list ──────────────────────────────────────────────────────

/** Cached read of `security.protected_paths`, keyed by the config file's stat.
 *  The list is consulted before EVERY filesystem tool call, so re-reading and
 *  re-parsing the document per call would put a file read on the hot path
 *  (`read-policy.ts` refuses to do I/O per decision for the same reason). A
 *  `statSync` is the cheap freshness check that still honours an edit made in
 *  another process; `epoch` covers our own writes inside one mtime tick. */
let cached: { key: string; paths: readonly string[] } | undefined
let epoch = 0

/** The effective protected roots: `~`-expanded, absolute, canonical, deduped,
 *  and with any root already covered by another dropped (it adds nothing). */
export function readProtectedPaths(): readonly string[] {
  let key: string
  try {
    const stat = statSync(configPath())
    key = `${epoch}:${stat.mtimeMs}:${stat.size}`
  } catch {
    key = `${epoch}:absent`
  }
  if (cached !== undefined && cached.key === key) return cached.paths
  const raw = readSection('security')?.protected_paths
  const listed = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []
  const paths: string[] = []
  for (const entry of listed) {
    if (entry.trim() === '') continue
    const absolute = canonicalize(expandHome(entry))
    if (paths.some((existing) => covers(existing, absolute))) continue
    // A NEW root that covers an existing one supersedes it.
    for (let i = paths.length - 1; i >= 0; i--) if (covers(absolute, paths[i]!)) paths.splice(i, 1)
    paths.push(absolute)
  }
  cached = { key, paths }
  return paths
}

/** Persist the list (canonicalized); returns whether the write landed. */
export function writeProtectedPaths(paths: readonly string[]): boolean {
  const unique: string[] = []
  for (const path of paths) {
    const absolute = canonicalize(expandHome(path))
    if (!unique.includes(absolute)) unique.push(absolute)
  }
  epoch += 1
  cached = undefined
  return writeSection('security', { protected_paths: unique })
}

/** Why a candidate cannot be protected, in the user's terms. */
export interface PathRejection {
  readonly reason: string
}

/** Whether a candidate may be added; `ok` carries the canonical path.
 *
 *  The refusals are the cases where the feature would silently do the wrong
 *  thing rather than protect anything:
 *   - the filesystem root or the user's home: protecting either denies the
 *     whole tree the tool layer can reach, including the workspace;
 *   - the workspace root or any ANCESTOR of it: every file the model needs
 *     lives there, so the protection would present as a broken agent;
 *   - a path that is not an existing directory: there is nothing to mask, and a
 *     typo would otherwise look like a working protection.
 *  A directory INSIDE the workspace is allowed: the kernel mask is ordered after
 *  the writable-root binds precisely so this case works, and `read-policy.ts`
 *  already treats "user narrowed the readable set" as legitimate. */
export function checkProtectedPath(
  input: string,
  options: { readonly workspaceRoot?: string; readonly home?: string },
): { ok: true; path: string } | { ok: false; rejection: PathRejection } {
  const home = options.home ?? homedir()
  const text = input.trim()
  if (text === '') return { ok: false, rejection: { reason: 'an empty path names nothing' } }
  const expanded = expandHome(text, home)
  if (!isAbsolute(expanded)) {
    return { ok: false, rejection: { reason: `${JSON.stringify(text)} is relative; name an absolute path or start with ~` } }
  }
  const canonical = canonicalize(expanded)
  if (comparisonKey(canonical) === comparisonKey(dirname(canonical))) {
    // A Windows drive is a root too, but "qialike itself could no longer run" is
    // the wrong reason there: `E:\` has nothing to do with where qialike lives.
    // The refusal is the same (a whole volume is not a target), the sentence is not.
    return {
      ok: false,
      rejection: {
        reason: process.platform === 'win32'
          ? `${JSON.stringify(canonical)} is the root of a drive; pick a directory on it instead of the whole volume`
          : 'the filesystem root cannot be protected — qialike itself could no longer run',
      },
    }
  }
  if (comparisonKey(canonical) === comparisonKey(home)) {
    // The path is NAMED, not just described: a user who meant `~/test` and reads
    // "your home directory" cannot tell whether they picked the wrong row or the
    // panel passed the wrong path. Echoing the judged path answers that at once.
    return {
      ok: false,
      rejection: { reason: `${JSON.stringify(canonical)} is your home directory, and the workspace usually lives inside it` },
    }
  }
  const workspaceRoot = options.workspaceRoot
  if (workspaceRoot !== undefined && workspaceRoot !== '') {
    const root = canonicalize(workspaceRoot)
    if (covers(canonical, root)) {
      return {
        ok: false,
        rejection: { reason: `${JSON.stringify(canonical)} covers the workspace (${root}); the model could no longer read the project it is working on` },
      }
    }
  }
  try {
    if (!statSync(canonical).isDirectory()) {
      return { ok: false, rejection: { reason: `${JSON.stringify(canonical)} is not a directory` } }
    }
  } catch {
    return { ok: false, rejection: { reason: `${JSON.stringify(canonical)} does not exist` } }
  }
  return { ok: true, path: canonical }
}
