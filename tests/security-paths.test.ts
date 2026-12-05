/**
 * The protected-directory guard: `/security` puts a directory the model must not
 * read or write, and this is the tool-layer half of that promise.
 *
 * Why it exists: the OS sandbox grants the whole host root read-only on every
 * backend (`--ro-bind / /`, Landlock `--ro /`, Seatbelt `allow default`), so
 * until now a user could not say "this directory is off limits" at all. The
 * kernel mask added by `apps/tui-bin/harness-patches/protected-roots.mjs` covers
 * spawned processes; this module covers the file tools, which never go through
 * the kernel at all (`ctx.fs` is in-process).
 *
 * What is pinned here, and why each one can regress silently:
 *  - the SEPARATOR boundary (`~/test-notes` is not inside `~/test`) — a prefix
 *    comparison makes the promise wider than the user asked for, and it looks
 *    like a working guard;
 *  - `..` and `~` resolution against the SESSION's cwd, so `cd`-ing next to a
 *    protected directory does not turn a refusal into a hit;
 *  - the ANCESTOR rule for recursive tools: a grep rooted above a protected
 *    directory returns its contents without ever naming it (ripgrep descends);
 *  - the mode-independent reason text: the harness's escalation hint would
 *    otherwise invite a `sandbox_permissions` request that cannot help.
 *
 * Run with `bun test tests/security-paths.test.ts`.
 *
 * @module qialike/security-paths-test
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalize,
  checkProtectedPath,
  comparisonKey,
  covers,
  expandHome,
  globBase,
  protectedPathDecision,
  protectedRootOf,
  protectedShellDecision,
  readProtectedPaths,
  writeProtectedPaths,
} from '../packages/qialike-app/src/security-paths.ts'

/** An identity canonicalizer: these cases are about matching, not symlinks. */
const identity = (path: string): string => path

/** One decision against a fixed root list. */
const decide = (name: string, args: unknown, roots: string[], cwd = '/work/ws') =>
  protectedPathDecision({ name, arguments: args }, { roots, cwd, canonicalize: identity })

describe('expandHome', () => {
  test('expands the leading home reference only', () => {
    expect(expandHome('~', '/home/u')).toBe('/home/u')
    expect(expandHome('~/test', '/home/u')).toBe(join('/home/u', 'test'))
    expect(expandHome('~\\test', '/home/u')).toBe(join('/home/u', 'test'))
  })

  test('leaves every other spelling alone', () => {
    // `~user` is another account's home, not this one; a `~` inside a name is
    // just a character. Expanding either would silently widen the guard.
    expect(expandHome('~root/x', '/home/u')).toBe('~root/x')
    expect(expandHome('/work/ws/a~b', '/home/u')).toBe('/work/ws/a~b')
    expect(expandHome('a/b', '/home/u')).toBe('a/b')
  })
})

describe('covers', () => {
  test('the boundary is a separator, not a string prefix', () => {
    expect(covers('/home/u/test', '/home/u/test')).toBe(true)
    expect(covers('/home/u/test', '/home/u/test/x/y.txt')).toBe(true)
    expect(covers('/home/u/test', '/home/u/test-notes')).toBe(false)
    expect(covers('/home/u/test', '/home/u/tes')).toBe(false)
  })

  test('a trailing separator on the root is harmless', () => {
    expect(covers('/home/u/test/', '/home/u/test/x')).toBe(true)
  })

  test('the filesystem root covers everything', () => {
    expect(covers('/', '/anything')).toBe(true)
  })
})

describe('comparisonKey', () => {
  test.skipIf(process.platform === 'win32')('is the plain path on POSIX', () => {
    expect(comparisonKey('/Home/U/Test/')).toBe('/Home/U/Test')
    expect(comparisonKey('/')).toBe('/')
  })
})

describe('globBase', () => {
  test('cuts a pattern at the deepest literal directory', () => {
    // `glob`'s pattern is a GLOB: compared literally, `~/test/**` names no
    // directory at all and the guard would let ripgrep descend into it.
    expect(globBase('/home/u/test/**')).toBe('/home/u/test')
    expect(globBase('/home/u/test/*.txt')).toBe('/home/u/test')
    expect(globBase('**/*.ts')).toBe('.')
    expect(globBase('/work/ws')).toBe('/work/ws')
  })

  test('a wildcard that can match a protected NAME degrades to the parent', () => {
    // `~/test*` can match `~/test`; the base must therefore be the parent (which
    // the ancestor rule refuses) rather than the literal `/home/u/test*`.
    expect(globBase('/home/u/test*')).toBe('/home/u')
    expect(globBase('/home/u/tes?')).toBe('/home/u')
  })
})

describe('protectedPathDecision', () => {
  const roots = ['/home/u/test']

  test('read and write inside a protected directory are denied', () => {
    for (const name of ['read', 'read_image', 'write', 'edit']) {
      const decision = decide(name, { file_path: '/home/u/test/secret.txt' }, roots)
      expect(decision?.kind).toBe('deny')
      expect(decision?.reason).toContain('/home/u/test')
    }
  })

  test('a sibling with the root as a name prefix is untouched', () => {
    expect(decide('read', { file_path: '/home/u/test-notes/a.txt' }, roots)).toBeUndefined()
    expect(decide('read', { file_path: '/home/u/other/a.txt' }, roots)).toBeUndefined()
  })

  test('an empty list costs nothing', () => {
    expect(decide('read', { file_path: '/home/u/test/secret.txt' }, [])).toBeUndefined()
  })

  test('tools with no path argument are not judged', () => {
    // `bash` is deliberately NOT text-scanned: inferring paths from shell source
    // is unsound (`$(…)`, variables, redirection) — the same conclusion
    // read-policy.ts documents for its own shell gap. The kernel mask covers it.
    expect(decide('bash', { command: 'cat /home/u/test/secret.txt' }, roots)).toBeUndefined()
    expect(decide('write', { content: 'x' }, roots)).toBeUndefined()
  })

  test('relative paths resolve against the session cwd, and .. cannot climb in', () => {
    expect(decide('read', { file_path: '../test/a.txt' }, roots, '/home/u/ws')?.kind).toBe('deny')
    expect(decide('read', { file_path: './a.txt' }, roots, '/home/u/ws')).toBeUndefined()
  })

  test('the ancestor rule refuses a recursive search rooted above the root', () => {
    // `grep` with no `path` searches the cwd: launched at ~, a bare grep would
    // walk straight into ~/test and return its contents.
    const decision = decide('grep', { pattern: 'secret' }, roots, '/home/u')
    expect(decision?.kind).toBe('deny')
    expect(decision?.reason).toContain('descend')
  })

  test('the ancestor rule does NOT apply to single-target tools', () => {
    // Reading a directory that merely CONTAINS the protected one is not a leak;
    // refusing it would make every parent directory unreadable.
    expect(decide('read', { file_path: '/home/u' }, roots)).toBeUndefined()
  })

  test('glob patterns are judged by the tree they would walk', () => {
    expect(decide('glob', { pattern: '/home/u/test/**' }, roots)?.kind).toBe('deny')
    expect(decide('glob', { pattern: '**/*.ts' }, roots, '/work/ws')).toBeUndefined()
    expect(decide('glob', { pattern: '/home/u/test*' }, roots, '/work/ws')?.kind).toBe('deny')
  })

  test('delete refuses the root and its ancestors', () => {
    expect(decide('delete', { path: '/home/u/test' }, roots)?.kind).toBe('deny')
    // `delete /home/u` would take the protected child with it.
    expect(decide('delete', { path: '/home/u' }, roots)?.kind).toBe('deny')
  })

  test('move is fenced at BOTH ends', () => {
    expect(decide('move', { source: '/home/u/test/a', destination: '/work/ws/a' }, roots)?.kind).toBe('deny')
    expect(decide('move', { source: '/work/ws/a', destination: '/home/u/test/a' }, roots)?.kind).toBe('deny')
  })

  test('the deny reason forecloses the escalation the harness would suggest', () => {
    const reason = decide('read', { file_path: '/home/u/test/a' }, roots)?.reason ?? ''
    expect(reason).toContain('sandbox_permissions cannot lift it')
    expect(reason).toContain('ownership policy')
  })
})

describe('the shell fence (modes with no kernel mask)', () => {
  // WHY THIS EXISTS. A real session (`E:\work`, danger-full-access) showed the

  // model reading `E:\test\key.txt` straight through pwsh: `danger-full-access`
  // returns before `confine()`, so no mask is installed, and Windows never
  // constrained reads at all. The file tools refused; the shell did not. These
  // cases are the ACTUAL commands from that session, not inventions.
  const roots = ['E:\\test', '/home/u/test']

  const shell = (name: string, command: string) =>
    protectedShellDecision({ name, arguments: { command } }, roots, '/work', '/home/u')

  test('the exact pwsh commands from the reported session are refused', () => {
    // The listing that worked:
    expect(shell('pwsh', "Get-ChildItem -LiteralPath 'E:\\test' -Force | Select-Object Length, LastWriteTime, Name | Format-Table -AutoSize")?.kind).toBe('deny')
    // The read that returned the file's contents:
    expect(shell('pwsh', "$p = 'E:\\test\\key.txt'\n$len = (Get-Item -LiteralPath $p).Length\n$txt = Get-Content -LiteralPath $p -Raw -Encoding UTF8")?.kind).toBe('deny')
  })

  test('POSIX shell spellings are refused, including ~ and $HOME', () => {
    for (const command of [
      'cat /home/u/test/key.txt',
      'cat ~/test/key.txt',
      'ls $HOME/test',
      'cp -r ~/test ./copy',
      'grep -r secret /home/u/test',
    ]) {
      expect(shell('bash', command)?.kind, command).toBe('deny')
    }
  })

  test('Windows spellings: either separator and either case', () => {
    for (const command of [
      'type E:\\test\\key.txt',
      'type e:\\TEST\\key.txt',           // Windows paths are case-insensitive
      'Get-Content E:/test/key.txt',      // forward slashes are accepted
    ]) {
      expect(shell('pwsh', command)?.kind, command).toBe('deny')
    }
  })

  test('home-relative spellings are derived only when the root IS under home', () => {
    // A first revision derived `$env:USERPROFILE\\test` from ANY root by taking
    // its last segment, so `E:\\test` produced a spelling for a directory that does
    // not exist — a false alarm on an unrelated path. These spellings are only
    // meaningful when home really is a prefix of the root.
    const win = (command: string) =>
      protectedShellDecision({ name: 'pwsh', arguments: { command } }, ['C:\\Users\\u\\test'], '/w', 'C:\\Users\\u')
    for (const command of [
      'Get-Content "$env:USERPROFILE\\test\\key.txt"',
      'Get-Content "%USERPROFILE%\\test\\key.txt"',
      'Get-Content C:\\Users\\u\\test\\key.txt',
    ]) {
      expect(win(command)?.kind, command).toBe('deny')
    }
    // ...and a root on another drive must NOT be spelled as a home child.
    expect(shell('pwsh', 'Get-Content "$env:USERPROFILE\\test\\x"')).toBeUndefined()
  })

  test('a sibling whose name starts with the root is NOT refused', () => {
    // `~/test-notes` is a different directory: a naive substring match would
    // refuse it, which is the kind of false positive that gets a fence disabled.
    for (const command of [
      'cat ~/test-notes/x.txt',
      'cat /home/u/test-notes/x.txt',
      'type E:\\test2\\x.txt',
      'cat ~/testing',
    ]) {
      expect(shell('bash', command), command).toBeUndefined()
    }
  })

  test('commands that name nothing protected pass', () => {
    expect(shell('bash', 'ls -la && npm test')).toBeUndefined()
    expect(shell('pwsh', 'Get-ChildItem E:\\work')).toBeUndefined()
  })

  test('the denial says it is a text check, not a sandbox', () => {
    // The honest part: a runtime-assembled path defeats this, and both the model
    // and the user must know that rather than over-trusting the refusal.
    const reason = shell('pwsh', 'Get-ChildItem E:\\test')?.reason ?? ''
    expect(reason).toContain('NOT a sandbox')
    expect(reason).toContain('builds the path at runtime')
    expect(reason).toContain('/security')
  })

  test('it takes no sandbox mode, so no mode can switch it off', () => {
    // The whole complaint: switching to danger-full-access reopened the
    // directory. The fence therefore has no `mode` parameter at all — mode is a
    // file-effect knob for WRITES, and the user's ownership statement must not be
    // something Tab can silently revoke.
    const source = readFileSync(join(process.cwd(), 'packages/qialike-app/src/security-paths.ts'), 'utf8')
    const start = source.indexOf('export function protectedShellDecision')
    const body = source.slice(start, source.indexOf('/** The command string', start))
    // `DANGER_FULL_ACCESS` / the string `danger-full-access` must not appear: with
    // it would come exactly the exemption this test forbids.
    expect(body).not.toContain('danger-full-access')
    // The signature must not accept a permission/mode argument.
    const signature = body.slice(0, body.indexOf('): PreToolDecision'))
    expect(signature).not.toMatch(/mode|permission/i)
  })

  test('non-shell tools are not judged here', () => {
    expect(protectedShellDecision({ name: 'read', arguments: { file_path: '/home/u/test/x' } }, roots, '/w', '/home/u')).toBeUndefined()
  })

  test('an empty list costs nothing', () => {
    expect(protectedShellDecision({ name: 'bash', arguments: { command: 'cat ~/test/x' } }, [], '/w', '/home/u')).toBeUndefined()
  })
})

describe('canonicalize', () => {
  test('resolves a symlink target and keeps a missing tail', () => {
    const base = mkdtempSync(join(tmpdir(), 'qialike-canon-'))
    try {
      const real = join(base, 'real')
      mkdirSync(real)
      const link = join(base, 'link')
      // Symlinked roots are the case a lexical comparison cannot see: bwrap would
      // mask the LINK and leave its target reachable.
      try {
        symlinkSync(real, link, 'dir')
      } catch {
        return // a host without symlink privileges cannot speak about this case
      }
      expect(canonicalize(join(link, 'file.txt'))).toBe(join(real, 'file.txt'))
      expect(canonicalize(join(real, 'missing', 'tail.txt'))).toBe(join(real, 'missing', 'tail.txt'))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('checkProtectedPath', () => {
  const base = () => mkdtempSync(join(tmpdir(), 'qialike-sec-'))

  test('accepts a directory outside the workspace', () => {
    const root = base()
    try {
      const ws = join(root, 'ws')
      const away = join(root, 'test')
      mkdirSync(ws)
      mkdirSync(away)
      const result = checkProtectedPath(away, { workspaceRoot: ws, home: join(root, 'home') })
      expect(result.ok).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('accepts a directory INSIDE the workspace', () => {
    // Deliberate: the kernel mask is ordered after the writable-root binds so
    // this case works, and narrowing the readable set is the user's call.
    const root = base()
    try {
      const ws = join(root, 'ws')
      mkdirSync(join(ws, 'vendor'), { recursive: true })
      expect(checkProtectedPath(join(ws, 'vendor'), { workspaceRoot: ws, home: join(root, 'home') }).ok).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses the filesystem root, the home directory, and anything covering the workspace', () => {
    const root = base()
    try {
      const ws = join(root, 'ws')
      mkdirSync(ws)
      const home = join(root, 'home')
      mkdirSync(home)
      expect(checkProtectedPath('/', { workspaceRoot: ws, home }).ok).toBe(false)
      expect(checkProtectedPath(home, { workspaceRoot: join(home, 'ws'), home }).ok).toBe(false)
      expect(checkProtectedPath(root, { workspaceRoot: ws, home }).ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses relative, missing, and non-directory paths', () => {
    const root = base()
    try {
      const file = join(root, 'file.txt')
      writeFileSync(file, 'x')
      expect(checkProtectedPath('test', { home: join(root, 'home') }).ok).toBe(false)
      expect(checkProtectedPath(join(root, 'nope'), { home: join(root, 'home') }).ok).toBe(false)
      expect(checkProtectedPath(file, { home: join(root, 'home') }).ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the persisted list', () => {
  test('round-trips through qialike.json, canonical and nested-collapsed', () => {
    const root = mkdtempSync(join(tmpdir(), 'qialike-home-'))
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = root
      mkdirSync(join(root, 'test', 'inner'), { recursive: true })
      const written = writeProtectedPaths([join(root, 'test'), join(root, 'test', 'inner')])
      expect(written).toBe(true)
      // A root inside another root adds nothing: the pair collapses to one entry.
      expect(readProtectedPaths()).toEqual([join(root, 'test')])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a nested entry added later supersedes the wider one', () => {
    const root = mkdtempSync(join(tmpdir(), 'qialike-home-'))
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = root
      mkdirSync(join(root, 'test', 'inner'), { recursive: true })
      writeProtectedPaths([join(root, 'test')])
      writeProtectedPaths([join(root, 'test', 'inner')])
      expect(readProtectedPaths()).toEqual([join(root, 'test', 'inner')])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('protectedRootOf', () => {
  test('returns the root that contains the path', () => {
    expect(protectedRootOf(['/a', '/b'], '/b/c')).toBe('/b')
    expect(protectedRootOf(['/a', '/b'], '/c')).toBeUndefined()
  })
})
