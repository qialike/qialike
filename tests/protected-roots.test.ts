/**
 * The kernel half of `/security`: the protected list reaching the OS sandbox.
 *
 * The tool layer (`security-paths.ts`) cannot stop a spawned process from
 * opening a path, so the promise "the model cannot read or write this directory"
 * is only kept if the list becomes a mount decision. This test pins the carrier
 * that does it, in the three layers `tests/windows-acl-grant.test.ts` established:
 *
 *  ① the ANCHORS against the pristine harness source, so a harness revision that
 *     moves one fails here — naming the edit — instead of at build time;
 *  ② the PATCH ITSELF, applied to that same pristine source: the generated text
 *     keeps the mask AFTER the writable-root bind, keeps the Seatbelt deny AFTER
 *     `(allow default)`, and a second run changes nothing;
 *  ③ the BUILD WIRING, as a source guard: a patch that no one calls is a comment.
 *
 * Plus one REAL bwrap run (Linux only) over the args the patched builder
 * produces, because two facts here are only true of the real thing and are easy
 * to get wrong in a way no text assertion notices:
 *  - the masks must follow the writable-root `--bind`, or a protected directory
 *    INSIDE the workspace is re-exposed by the bind that covers it;
 *  - `--tmpfs` needs an EXISTING path, and a missing one fails the whole bwrap
 *    invocation (every confined shell call would die).
 *
 * Run with `bun test tests/protected-roots.test.ts`.
 *
 * @module qialike/protected-roots-test
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bwrapEdits,
  patchProtectedRoots,
  policyEdits,
  PROTECTED_POLICY_MARKER,
  PROTECTED_SANDBOX_MARKER,
  sandboxLocalEdits,
} from '../apps/tui-bin/harness-patches/protected-roots.mjs'

const REPO = join(import.meta.dir, '..')
const BUILD = readFileSync(join(REPO, 'apps', 'tui-bin', 'build.mjs'), 'utf8')

/** The harness's compiled sources the patch edits, resolved the way `build.mjs`
 *  resolves the harness so the guards read the tree a build would. */
const HARNESS = process.env.DSH_HARNESS ?? join(REPO, '..', 'deepseek-harness')
const POLICY_LIB = join(HARNESS, 'packages', 'sandbox', 'sandbox-policy', 'lib', 'index.js')
const LOCAL_LIB = join(HARNESS, 'packages', 'sandbox', 'sandbox-local', 'lib', 'index.js')
const BWRAP_LIB = join(HARNESS, 'packages', 'util', 'bwrap', 'lib', 'index.js')
const PRISTINE = existsSync(POLICY_LIB) && existsSync(LOCAL_LIB) && existsSync(BWRAP_LIB)

/** The patched trio, from the real sources. */
function patched(): { policy: string; local: string; bwrap: string } {
  let policy = readFileSync(POLICY_LIB, 'utf8')
  let local = readFileSync(LOCAL_LIB, 'utf8')
  let bwrap = readFileSync(BWRAP_LIB, 'utf8')
  const changed = patchProtectedRoots({
    dirs: { policy: 'policy.js', sandboxLocal: 'local.js', bwrap: 'bwrap.js' },
    readFile: (file: string) => (file === 'policy.js' ? policy : file === 'bwrap.js' ? bwrap : local),
    writeFile: (file: string, text: string) => {
      if (file === 'policy.js') policy = text
      else if (file === 'bwrap.js') bwrap = text
      else local = text
    },
    log: () => {},
  })
  expect(changed.length).toBe(3)
  return { policy, local, bwrap }
}

describe('the anchors', () => {
  test.skipIf(!PRISTINE)('every pristine-harness anchor matches exactly once', () => {
    for (const [file, edits] of [
      [POLICY_LIB, policyEdits()],
      [LOCAL_LIB, sandboxLocalEdits()],
      [BWRAP_LIB, bwrapEdits()],
    ] as const) {
      const source = readFileSync(file, 'utf8')
      for (const edit of edits) {
        expect(source.split(edit.anchor).length - 1, `${file}: ${edit.name} anchor`).toBe(1)
      }
    }
  })
})

describe('applying the patch', () => {
  test.skipIf(!PRISTINE)('the policy service gains the field, the runtime setter and the sentence', () => {
    const { policy } = patched()
    expect(policy).toContain(PROTECTED_POLICY_MARKER)
    // The list has to reach every resolved policy, or no backend ever sees it.
    expect(policy).toContain('protectedRoots: this.protectedRoots.slice()')
    // The runtime entry `/security` calls. Global, not per-session: the user's
    // statement outlives the session.
    expect(policy).toContain('setProtectedRoots(paths) {')
    // The sentence names the list, so the model learns it up front instead of by
    // being denied.
    expect(policy).toContain('function protectedRootsClause(policy)')
    expect(policy).toContain('${protectedRootsClause(policy)}')
    // The wrapper must not swallow the mode sentences: every mode still renders.
    expect(policy).toContain('function renderModeContext(policy)')
    expect(policy).toContain('case "workspace-write": {')
  })

  test.skipIf(!PRISTINE)('bwrap masks ONLY after the writable-root bind, and only existing directories', () => {
    const { bwrap } = patched()
    expect(bwrap).toContain(PROTECTED_SANDBOX_MARKER)
    const bind = bwrap.indexOf('for (const root of workspaceWritableRoots(policy)) args.push("--bind", root, root);')
    const mask = bwrap.indexOf('args.push("--tmpfs", root, "--remount-ro", root)')
    expect(bind, 'the writable-root bind is in the output').toBeGreaterThan(-1)
    expect(mask, 'and so is the mask').toBeGreaterThan(-1)
    // THE hazard: bwrap applies later mounts on top, so a mask emitted before the
    // workspace bind is covered by it and the directory leaks.
    expect(mask, 'the mask follows the bind').toBeGreaterThan(bind)
    // A mask path that does not exist fails the WHOLE bwrap invocation.
    expect(bwrap).toContain('return statSync(root).isDirectory()')
  })

  test.skipIf(!PRISTINE)('Seatbelt denies read AND write after the allow rules', () => {
    const { local } = patched()
    const allow = local.indexOf('(allow default)')
    const deny = local.indexOf('(deny file-read* file-write*')
    expect(allow).toBeGreaterThan(-1)
    expect(deny, 'the deny rule is appended').toBeGreaterThan(allow)
    // Reads are the half bwrap can only mask and Landlock cannot express at all;
    // Seatbelt is the one rung where `file-read*` is enforceable.
    expect(local).toContain('file-read* file-write*')
  })

  test.skipIf(!PRISTINE)('Landlock states why it cannot be patched', () => {
    const { local } = patched()
    const body = local.slice(local.indexOf('function landlockProfileArgs'))
    expect(body).toContain('allow-list')
    // The gap must be named where the next reader looks, not only in the README.
    expect(body).toContain('cannot mask')
  })

  test.skipIf(!PRISTINE)('a second run is a no-op, so a rebuild cannot double-apply', () => {
    const once = patched()
    const changed = patchProtectedRoots({
      dirs: { policy: 'policy.js', sandboxLocal: 'local.js', bwrap: 'bwrap.js' },
      readFile: (file: string) => (file === 'policy.js' ? once.policy : file === 'bwrap.js' ? once.bwrap : once.local),
      writeFile: () => { throw new Error('a second run must not write') },
      log: () => {},
    })
    expect(changed).toEqual([])
  })

  test.skipIf(!PRISTINE)('a moved anchor throws rather than shipping a half-patched file', () => {
    // The revision this guards against: upstream changes what the profile binds,
    // so the block the mask is anchored after no longer reads the same.
    const pristine = readFileSync(BWRAP_LIB, 'utf8')
    const bwrap = pristine.replace(
      '\tif (policy.mode === "workspace-write") {\n\t\targs.push("--tmpfs", "/tmp");',
      '\tif (policy.mode === "workspace-write") {\n\t\targs.push("--tmpfs", "/tmp", "--dir", "/run");',
    )
    expect(bwrap).not.toBe(pristine)
    // Fixture paths, never the checkout: the upstream-write guard would (correctly)
    // fire first and this case would stop testing the anchors at all.
    const policyFixture = policyEdits().map((edit: { anchor: string }) => edit.anchor).join('')
    const localFixture = sandboxLocalEdits().map((edit: { anchor: string }) => edit.anchor).join('')
    expect(() => patchProtectedRoots({
      dirs: { policy: 'policy.js', sandboxLocal: 'local.js', bwrap: 'bwrap.js' },
      readFile: (file: string) => (file === 'bwrap.js' ? bwrap : file === 'local.js' ? localFixture : policyFixture),
      writeFile: () => {},
      log: () => {},
    })).toThrow(/anchor not found exactly once/)
  })
})

describe('the upstream checkout is read-only', () => {
  // THIS IS THE REGRESSION GUARD for a real incident: this test file's fixtures
  // once passed the harness path as a WRITE target while the patch ignored the
  // injected writer, and it rewrote `deepseek-harness/.../lib/index.js`. `git
  // status` could not have caught it — the harness gitignores `lib/`, the very
  // tree the patch edits. So the module now refuses such a write outright.
  const upstream = (path: string): string => join(HARNESS, path)

  test.skipIf(!PRISTINE)('refuses a policy target inside the harness checkout', () => {
    expect(() => patchProtectedRoots({
      dirs: { policy: upstream('packages/sandbox/sandbox-policy/lib/index.js') },
      readFile: () => '',
      writeFile: () => { throw new Error('must not reach the writer') },
      log: () => {},
    })).toThrow(/upstream deepseek-harness checkout/)
  })

  test.skipIf(!PRISTINE)('refuses a sandbox-local target inside the harness checkout', () => {
    expect(() => patchProtectedRoots({
      dirs: { sandboxLocal: upstream('packages/sandbox/sandbox-local/lib/index.js') },
      readFile: () => '',
      writeFile: () => { throw new Error('must not reach the writer') },
      log: () => {},
    })).toThrow(/upstream deepseek-harness checkout/)
  })

  test.skipIf(!PRISTINE)('refuses a bwrap target inside the harness checkout', () => {
    expect(() => patchProtectedRoots({
      dirs: { bwrap: upstream('packages/util/bwrap/lib/index.js') },
      readFile: () => '',
      writeFile: () => { throw new Error('must not reach the writer') },
      log: () => {},
    })).toThrow(/upstream deepseek-harness checkout/)
  })

  test('the vendored farm path is NOT mistaken for a checkout', () => {
    // The guard keys on `<checkout>/(packages|apps|vendor|native)/`; a farm path
    // is `<repo>/apps/tui-bin/x/...`, which must keep working.
    const vendored = join(REPO, 'apps', 'tui-bin', 'x', '-deepseek-ai-dsh-sandbox-policy', 'lib', 'index.js')
    expect(vendored).not.toContain(`${'deepseek-harness'}/packages`)
    const local = join(REPO, 'apps', 'tui-bin', 'x', 'local.js')
    const bwrap = join(REPO, 'apps', 'tui-bin', 'x', 'bwrap.js')
    const fixtures: Record<string, string> = {
      [vendored]: policyEdits().map((edit: { anchor: string }) => edit.anchor).join(''),
      [local]: sandboxLocalEdits().map((edit: { anchor: string }) => edit.anchor).join(''),
      [bwrap]: bwrapEdits().map((edit: { anchor: string }) => edit.anchor).join(''),
    }
    expect(() => patchProtectedRoots({
      dirs: { policy: vendored, sandboxLocal: local, bwrap },
      readFile: (file: string) => fixtures[file] ?? '',
      writeFile: () => {},
      log: () => {},
    })).not.toThrow()
  })
})

describe('which backends actually enforce the list', () => {
  // The map of what is really covered, pinned as code so a future reader cannot
  // assume a backend that was never patched. `protectedRoots` must reach exactly
  // the two profile builders that can express a mask/deny; the Windows ACL rung
  // has no read-deny primitive (it drops to a Low-integrity restricted token and
  // grants WRITE on the workspace root), so it deliberately never sees the list.
  test.skipIf(!PRISTINE)('only the bwrap and Seatbelt builders consume protectedRoots', () => {
    const { local, bwrap } = patched()
    // Two textual hits in each file: the helper's own definition plus its one
    // consumer (bwrap lives in util-bwrap, Seatbelt in sandbox-local).
    expect(bwrap.split('protectedRoots(policy)').length - 1, 'bwrap definition + one consumer').toBe(2)
    expect(local.split('protectedRoots(policy)').length - 1, 'Seatbelt definition + one consumer').toBe(2)
    const bwrapBody = bwrap.slice(bwrap.indexOf('function bwrapProfileArgs'))
    expect(bwrapBody).toContain('protectedRoots(policy)')
    const seatbelt = local.slice(local.indexOf('function seatbeltProfileArgs'))
    expect(seatbelt).toContain('protectedRoots(policy)')
    // The ACL runner's argv builder must NOT silently start reading it without a
    // real implementation behind it.
    const windows = local.slice(local.indexOf('windowsAclRunnerArgv'))
    const body = windows.slice(0, windows.indexOf('async runnerArgv'))
    expect(body, 'the Windows runner never consumes the list').not.toContain('protectedRoots')
  })

  test.skipIf(!PRISTINE)('the Landlock builder states it cannot express a subtraction', () => {
    const { local } = patched()
    const landlock = local.slice(local.indexOf('function landlockProfileArgs'), local.indexOf('function seatbeltProfileArgs'))
    expect(landlock).toContain('allow-list')
    expect(landlock).toContain('never "less READ"')
  })

  test('no platform check can silence the tool-layer fence', () => {
    // The file-tool fence is what EVERY platform actually gets, so a platform
    // check that skipped judging somewhere would be a hole in the one layer users
    // rely on universally. A count is the wrong assertion (it broke on a wording
    // change); the rule is that each check is a CORRECTNESS detail, never a gate.
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'security-paths.ts'), 'utf8')
    // The surrounding context, not just the line: the Windows wording lives in the
    // ternary's body on the NEXT line, and a line-only match said "no drive" while
    // the branch was plainly there.
    const uses = [...source.matchAll(/process\.platform/g)]
      .map((match) => source.slice(match.index, match.index + 140))
    // Exactly two, and both are named here so a third one has to be justified:
    //  1. `comparisonKey` case-folds on Windows (`C:\T` and `c:\t` are one dir);
    //  2. the drive-root rejection WORDING (POSIX root vs a Windows volume).
    expect(uses.length, uses.join(' | ')).toBe(2)
    expect(uses.some((use) => use.includes('toLowerCase')), 'the case-fold').toBe(true)
    expect(uses.some((use) => use.includes('drive')), 'the drive-root wording').toBe(true)
    // And the decision path itself must contain none: this is the part that would
    // actually stop judging a path on some platform.
    // Just the DECISION function: everything after it (the persisted-list helpers,
    // `checkProtectedPath`) is not on the judging path, and slicing to EOF pulled
    // that wording in and failed for the wrong reason.
    const start = source.indexOf('export function protectedPathDecision')
    const end = source.indexOf('export const realGuardContext', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(source.slice(start, end), 'the decision is platform-independent').not.toContain('process.platform')
  })
})

describe('the build wiring', () => {
  test('build.mjs imports the patch and calls it in the staging phase', () => {
    expect(BUILD).toContain("from './harness-patches/protected-roots.mjs'")
    const call = BUILD.indexOf('patchProtectedRoots({')
    expect(call, 'the call exists').toBeGreaterThan(-1)
    // A patch nobody calls is a comment: it must run in the same farm-staging
    // step as the other carriers, i.e. before the bundle is compiled.
    const bundle = BUILD.indexOf('embedRipgrepBinaries()', call)
    expect(bundle, 'the call sits in the staging phase').toBeGreaterThan(call)
  })
})

/** Extract one patched top-level function's source, so the REAL generated argv
 *  can be exercised without booting the provider. A renamed function throws
 *  here too, which is the same fail-loud contract as the anchors. */
function grabFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(policy) {`)
  if (start < 0) throw new Error(`protected-roots-test: the patched file has no ${name}()`)
  const end = source.indexOf('\n}', start)
  return source.slice(start, end + 2)
}

describe('a real bwrap run over the generated profile', () => {
  const linux = process.platform === 'linux'
  const bwrap = linux && spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).status === 0

  test.skipIf(!bwrap || !PRISTINE)('masks a protected directory inside AND outside the workspace', () => {
    const { bwrap: bwrapSource } = patched()
    // The two functions are pure (they take the policy and read the filesystem),
    // so they can be lifted out and called without booting the provider.
    const body = `${grabFunction(bwrapSource, 'protectedRoots')}\n${grabFunction(bwrapSource, 'bwrapProfileArgs')}\nreturn (policy) => bwrapProfileArgs(policy);`
    const profileFor = new Function('statSync', 'workspaceWritableRoots', body)(
      statSync,
      (policy: { workspaceRoot: string }) => [policy.workspaceRoot],
    ) as (policy: unknown) => string[]

    const base = mkdtempSync(join(tmpdir(), 'qialike-mask-'))
    try {
      const workspace = join(base, 'ws')
      const inside = join(workspace, 'inner')
      const outside = join(base, 'offlimits')
      for (const dir of [workspace, inside, outside]) mkdirSync(dir, { recursive: true })
      writeFileSync(join(workspace, 'ok.txt'), 'PROJECT-FILE\n')
      writeFileSync(join(inside, 's.txt'), 'INSIDE-SECRET\n')
      writeFileSync(join(outside, 's.txt'), 'OUTSIDE-SECRET\n')

      const args = profileFor({ mode: 'workspace-write', workspaceRoot: workspace, protectedRoots: [inside, outside] })
      // Ordering, in the args the backend really builds.
      expect(args.indexOf('--remount-ro'), 'a mask was emitted').toBeGreaterThan(-1)
      expect(args.indexOf('--remount-ro'), 'and after the writable bind')
        .toBeGreaterThan(args.indexOf(workspace))
      // A mask path that does not exist would fail the whole invocation.
      expect(profileFor({ mode: 'workspace-write', workspaceRoot: workspace, protectedRoots: [join(base, 'gone')] }))
        .not.toContain(join(base, 'gone'))

      const run = (command: string) => spawnSync('bwrap', [...args, '--', 'sh', '-c', command], { encoding: 'utf8' })
      expect(run(`cat ${join(workspace, 'ok.txt')}`).stdout, 'the project stays readable').toBe('PROJECT-FILE\n')
      for (const [label, path] of [['inside the workspace', inside], ['outside', outside]] as const) {
        const read = run(`cat ${join(path, 's.txt')}`)
        expect(read.status, `${label}: the directory is masked`).not.toBe(0)
        expect(read.stderr, `${label}: and carries no content`).not.toContain('SECRET')
      }
      // The bwrap denial signature the harness classifies on.
      expect(run(`echo x > ${join(outside, 'new.txt')}`).stderr).toContain('Read-only file system')
      // The host tree is untouched: a mask is not a copy.
      expect(existsSync(join(outside, 'new.txt'))).toBe(false)
      expect(run(`echo ok > ${join(workspace, 'new.txt')}`).status, 'workspace writes still land').toBe(0)
      expect(readFileSync(join(workspace, 'new.txt'), 'utf8').trim()).toBe('ok')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
