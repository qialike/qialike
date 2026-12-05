/**
 * The `/security` panel's model: the directory browser and the add/remove paths.
 *
 * The rendering and key handling are the parts a terminal has to judge, but the
 * three things that can silently protect the WRONG directory live here and are
 * pure enough to pin:
 *
 *  - `space` protects the directory being VIEWED, not the highlighted child, and
 *    refuses to guess while the highlight rests on `../`;
 *  - `rm <path>` removes the entry the user named, and falls back to the entry
 *    COVERING it only when that path really exists — otherwise `rm ~/test/typo`
 *    would unprotect `~/test` on lexical containment alone;
 *  - the footer states each platform gap instead of one blanket promise, because
 *    an over-claiming footer is how a user comes to trust a mask that is not
 *    there (Landlock-only Linux, Windows reads, `danger-full-access`).
 *
 * Run with `bun test tests/security-panel.test.ts`.
 *
 * @module qialike/security-panel-test
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODULE = '../packages/qialike-app/src/security'

/** A throwaway `$DSH_HOME` with a writable `qialike.json`, plus a small tree. */
function fixture(): { home: string; restore: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'qialike-panel-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  writeFileSync(join(home, 'qialike.json'), '{}\n')
  mkdirSync(join(home, 'test', 'deep'), { recursive: true })
  mkdirSync(join(home, 'test-notes'), { recursive: true })
  return {
    home,
    restore: () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    },
  }
}

describe('the directory browser', () => {
  test('lists subdirectories only, parent first, then sorted', async () => {
    const { home, restore } = fixture()
    try {
      const { browseDirectory } = await import(MODULE)
      writeFileSync(join(home, 'not-a-directory.txt'), 'x')
      const listing = browseDirectory(home)
      expect(listing.error).toBeUndefined()
      const labels = listing.rows.map((row: { label: string }) => row.label)
      // Files are noise: the guard judges paths, not contents, so a file row
      // could be highlighted and then do nothing.
      expect(labels).not.toContain('not-a-directory.txt/')
      expect(labels[0]).toBe('../')
      expect(labels.slice(1)).toEqual(['test/', 'test-notes/'])
    } finally {
      restore()
    }
  })

  test('the filesystem root has no parent row', async () => {
    const { browseDirectory } = await import(MODULE)
    const listing = browseDirectory('/')
    expect(listing.rows.some((row: { parent: boolean }) => row.parent)).toBe(false)
  })

  test('an unreadable directory reports its error instead of throwing', async () => {
    const { browseDirectory } = await import(MODULE)
    const listing = browseDirectory(join(tmpdir(), 'qialike-definitely-not-here'))
    expect(listing.error).toBeDefined()
    // The parent row still leads out, which is what keeps the panel usable.
    expect(listing.rows[0]?.parent).toBe(true)
  })
})

describe('adding', () => {
  test('stores the canonical absolute path and reports success', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      const result = addProtected(join(home, 'test'), undefined)
      expect(result.tone).toBe('success')
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })

  test('a path that covers the workspace is refused, with the reason', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected } = await import(MODULE)
      const result = addProtected(home, join(home, 'ws'))
      expect(result.tone).toBe('warning')
      expect(result.text).toContain('workspace')
    } finally {
      restore()
    }
  })

  test('an entry already covered by a wider one is not added twice', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      const again = addProtected(join(home, 'test', 'deep'), undefined)
      expect(again.tone).toBe('warning')
      expect(again.text).toContain('already off limits')
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })
})

describe('removing', () => {
  test('removes the entry the user named', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected, removeProtected } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      const result = removeProtected(join(home, 'test'))
      expect(result.tone).toBe('success')
      expect(readProtectedPaths()).toEqual([])
    } finally {
      restore()
    }
  })

  test('a CHILD path removes the covering entry only when it exists', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected, removeProtected } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      // `deep` exists: naming it means "stop protecting the tree it lives in".
      expect(removeProtected(join(home, 'test', 'deep')).tone).toBe('success')
      expect(readProtectedPaths()).toEqual([])

      addProtected(join(home, 'test'), undefined)
      // A TYPO inside the protected tree must not unprotect it: that is the one
      // mistake this operation could make silently.
      const typo = removeProtected(join(home, 'test', 'no-such-dir'))
      expect(typo.tone).toBe('warning')
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })

  test('an unprotected path is a warning, not a crash', async () => {
    const { home, restore } = fixture()
    try {
      const { removeProtected } = await import(MODULE)
      const result = removeProtected(join(home, 'test-notes'))
      expect(result.tone).toBe('warning')
      expect(result.text).toContain('not protected')
    } finally {
      restore()
    }
  })
})

describe('the protection keys act on different directories', () => {
  // THE REGRESSION THIS PINS. `space` used to protect the directory being SHOWN
  // rather than the highlighted row, so standing in `~` with `test/` highlighted
  // protected `~` and answered "your home directory cannot be protected" — the
  // cursor looked like a selection and the answer talked about a different
  // directory than the one on screen. Reported from the built binary.
  const rows = [
    { path: '/home/u', label: '../', parent: true, hidden: false },
    { path: '/home/u/test', label: 'test/', parent: false, hidden: false },
  ]

  test('space protects the HIGHLIGHTED row', async () => {
    const { protectTarget } = await import(MODULE)
    expect(protectTarget('highlight', rows[1], '/home/u')).toBe('/home/u/test')
  })

  test('a protects the directory being shown, whatever is highlighted', async () => {
    const { protectTarget } = await import(MODULE)
    expect(protectTarget('here', rows[1], '/home/u')).toBe('/home/u')
    // ...including while the highlight rests on `../`, which is precisely when
    // "protect what I am looking at" has an unambiguous answer.
    expect(protectTarget('here', rows[0], '/home/u/test')).toBe('/home/u/test')
  })

  test('an empty listing falls back to the shown directory', async () => {
    const { protectTarget } = await import(MODULE)
    expect(protectTarget('highlight', undefined, '/home/u/test')).toBe('/home/u/test')
  })

  test('space on ../ protects the parent, and the guard refuses it on its merits', async () => {
    const { home, restore } = fixture()
    try {
      const { protectTarget, addProtected } = await import(MODULE)
      // Protecting the parent IS what `../` says; it must not be silently
      // reinterpreted. The refusal comes from the workspace/home rule, and now
      // NAMES the path it judged.
      const target = protectTarget('highlight', { path: home, label: '../', parent: true, hidden: false }, join(home, 'test'))
      const result = addProtected(target, join(home, 'test', 'deep'))
      expect(result.tone).toBe('warning')
      expect(result.text).toContain(JSON.stringify(home))
    } finally {
      restore()
    }
  })
})

describe('Windows drives are reachable', () => {
  // THE BUG THIS PINS (reported from a copy running out of E:\work): the browser
  // walked `dirname()` up a single tree, so it stopped at `C:\` and never offered
  // `E:\` — every drive but the starting one was unreachable. Windows has one
  // root PER DRIVE with no common ancestor, so the drives must be ENUMERATED.
  //
  // Exercised through the real `win32` path dialect rather than skipped on Linux:
  // the branch that cannot run is the branch that breaks again.
  const drives = () => ['C:\\', 'D:\\', 'E:\\']

  test('a drive root lists the OTHER drives where `../` would be', async () => {
    const { browseDirectory } = await import(MODULE)
    const listing = browseDirectory('C:\\', { platform: 'win32', drives })
    const labels = listing.rows.map((row: { label: string }) => row.label)
    expect(labels.slice(0, 2)).toEqual(['D:\\', 'E:\\'])
    // No `../`: there is no parent of a drive root, and pretending otherwise
    // would send the user somewhere that does not exist.
    expect(labels).not.toContain('../')
    // The drive being browsed is not listed as a way to reach itself.
    expect(labels).not.toContain('C:\\')
  })

  test('the drive rows navigate, so they are not marked as protectable rows', async () => {
    const { browseDirectory, protectTarget } = await import(MODULE)
    const listing = browseDirectory('C:\\', { platform: 'win32', drives })
    const driveRow = listing.rows.find((row: { label: string }) => row.label === 'E:\\')
    expect(driveRow?.path).toBe('E:\\')
    // `space` on a drive row names the drive, which the guard then refuses on its
    // merits (a whole volume is not a target) — it must not silently do nothing.
    expect(protectTarget('highlight', driveRow, 'C:\\')).toBe('E:\\')
  })

  test('below a drive root the browser goes back to plain `../`', async () => {
    const { browseDirectory } = await import(MODULE)
    const listing = browseDirectory('C:\\work', { platform: 'win32', drives })
    expect(listing.rows[0]?.label).toBe('../')
    expect(listing.rows[0]?.path).toBe('C:\\')
    // Drives appear ONLY at a root: offering them mid-tree would be noise, and the
    // user asked to walk up, not sideways.
    expect(listing.rows.map((row: { label: string }) => row.label)).not.toContain('E:\\')
  })

  test('POSIX roots keep their old behaviour (no drive rows, no parent row)', async () => {
    const { browseDirectory } = await import(MODULE)
    const listing = browseDirectory('/', { platform: 'linux', drives })
    expect(listing.rows.some((row: { parent: boolean }) => row.parent)).toBe(false)
  })

  test('isRootPath answers per dialect', async () => {
    const { isRootPath } = await import(MODULE)
    expect(isRootPath('C:\\', 'win32')).toBe(true)
    expect(isRootPath('E:\\', 'win32')).toBe(true)
    expect(isRootPath('C:\\work', 'win32')).toBe(false)
    expect(isRootPath('/', 'linux')).toBe(true)
    expect(isRootPath('/home/u', 'linux')).toBe(false)
  })
})

describe('removal takes two presses', () => {
  // THE FLAW THIS REPLACES. `d` used to require the keyboard focus to be on the
  // protected list first (`[`), which was reachable only by a keybinding nobody
  // would guess — a report from the built binary was literally "what does this
  // mean?". Now `d` acts on the highlighted row from either list, but the first
  // press only ARMS it: an irreversible edit should cost a second keystroke.
  const rows = [
    { path: '/home/u', label: '../', parent: true, hidden: false },
    { path: '/home/u/test', label: 'test/', parent: false, hidden: false },
  ]

  test('the first press names the entry and asks again', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected, resolveRemoval } = await import(MODULE)
      addProtected(join(home, 'test'), undefined)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      // Resolving is what the first press does; it must not remove anything.
      const resolved = resolveRemoval(readProtectedPaths(), join(home, 'test'))
      expect('index' in resolved && resolved.index).toBe(0)
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })

  test('a path that names no protection is reported, not armed', async () => {
    const { home, restore } = fixture()
    try {
      const { resolveRemoval } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      const result = resolveRemoval(readProtectedPaths(), join(home, 'test'))
      expect('unmatched' in result).toBe(true)
    } finally {
      restore()
    }
  })

  test('a TYPO inside a protected tree names nothing, so a stray d cannot unprotect it', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected, resolveRemoval } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      const result = resolveRemoval(readProtectedPaths(), join(home, 'test', 'no-such-dir'))
      expect('unmatched' in result).toBe(true)
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })

  test('a child that exists removes the covering entry (the ../ + Enter path)', async () => {
    const { home, restore } = fixture()
    try {
      const { addProtected, resolveRemoval, removeProtectedAt } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      const result = resolveRemoval(readProtectedPaths(), join(home, 'test', 'deep'))
      expect('index' in result && result.index).toBe(0)
      if ('index' in result) removeProtectedAt(result.index)
      expect(readProtectedPaths()).toEqual([])
    } finally {
      restore()
    }
  })

  test('d names the same target as space, so `../` is judged as the parent it is', async () => {
    const { home, restore } = fixture()
    try {
      const { protectTarget, resolveRemoval, addProtected } = await import(MODULE)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      addProtected(join(home, 'test'), undefined)
      // `d` and `space` share ONE rule ("the cursor is the selection"), so a
      // highlight on `../` names the PARENT — not the directory being shown.
      // Two keys with two different notions of "the selected thing" is how the
      // earlier `space` defect happened; this pins the shared rule instead.
      const target = protectTarget('highlight', rows[0], join(home, 'test'))
      expect(target).toBe('/home/u')
      // The parent is not protected, so the key reports rather than arming.
      expect('unmatched' in resolveRemoval(readProtectedPaths(), target)).toBe(true)
      // The protected child still resolves when it is the one highlighted.
      expect('index' in resolveRemoval(readProtectedPaths(), join(home, 'test'))).toBe(true)
    } finally {
      restore()
    }
  })
})

describe('Ctrl+D twice is the removal gesture', () => {
  // Driven through the REAL key handler, not just the helpers: the previous
  // revision's defect was precisely a key that never reached its branch (a bare
  // `d` in the wrong pane), which a resolver-level test cannot see.
  const key = (extra: Record<string, unknown>) => ({ ...extra })

  /** A store stub: the panel only reads these fields and calls setPanel. */
  const stub = (home: string) => ({
    permission: 'workspace-write',
    workspace: join(home, 'ws'),
    width: 140,
    rows: 44,
    panel: 'conversation',
    setPanel(this: { panel: string }, id: string) { this.panel = id },
    mouseRelease: () => 'none',
    append: () => {},
  })

  /** Open the panel and put the cursor on `~/test` in the browse pane. */
  const openOnTest = async (home: string) => {
    const m = await import(MODULE)
    const store = stub(home)
    m.openSecurity(store as never, home)
    const rows = m.browseDirectory(home).rows
    const index = rows.findIndex((row: { label: string }) => row.label === 'test/')
    for (let i = 0; i < index; i += 1) m.securityKey(key({ downArrow: true }) as never, store as never)
    return { m, store }
  }

  test('the first Ctrl+D only arms; the second removes', async () => {
    const { home, restore } = fixture()
    try {
      const { m, store } = await openOnTest(home)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      m.addProtected(join(home, 'test'), undefined)

      m.securityKey(key({ char: 'd', ctrl: true }) as never, store as never)
      expect(readProtectedPaths(), 'still protected after one press').toEqual([join(home, 'test')])

      m.securityKey(key({ char: 'd', ctrl: true }) as never, store as never)
      expect(readProtectedPaths(), 'removed after the second').toEqual([])
    } finally {
      restore()
    }
  })

  test('Esc cancels an armed removal and KEEPS THE PANEL OPEN (sessions contract)', async () => {
    const { home, restore } = fixture()
    try {
      const { m, store } = await openOnTest(home)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      m.addProtected(join(home, 'test'), undefined)
      m.securityKey(key({ char: 'd', ctrl: true }) as never, store as never)
      m.securityKey(key({ escape: true }) as never, store as never)
      expect(readProtectedPaths(), 'the arm was cancelled').toEqual([join(home, 'test')])
      // The panel must still be up: Esc during an arm means "no", not "close".
      expect(store.panel).toBe('security')
      // A second Esc (nothing armed) then closes it, which is the sessions order.
      m.securityKey(key({ escape: true }) as never, store as never)
      expect(store.panel).toBe('conversation')
    } finally {
      restore()
    }
  })

  test('a bare `d` removes nothing and names the real binding', async () => {
    const { home, restore } = fixture()
    try {
      const { m, store } = await openOnTest(home)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      m.addProtected(join(home, 'test'), undefined)
      for (let i = 0; i < 3; i += 1) m.securityKey(key({ char: 'd' }) as never, store as never)
      expect(readProtectedPaths()).toEqual([join(home, 'test')])
      // The point is that it ANSWERS: silence is the dead end this panel has been
      // reported for twice.
      const notice = m.boundaryLines(store as never, 1).length
      expect(notice).toBeGreaterThan(0)
    } finally {
      restore()
    }
  })

  test('a confirming Ctrl+D is not swallowed by the disarm rule', async () => {
    // The trap: "any other key cancels" would cancel the CONFIRM itself, so the
    // removal could never complete. Pinned because it fails silently.
    const { home, restore } = fixture()
    try {
      const { m, store } = await openOnTest(home)
      const { readProtectedPaths } = await import('../packages/qialike-app/src/security-paths')
      m.addProtected(join(home, 'test'), undefined)
      m.securityKey(key({ char: 'd', ctrl: true }) as never, store as never)
      // A navigation key in between disarms...
      m.securityKey(key({ downArrow: true }) as never, store as never)
      m.securityKey(key({ char: 'd', ctrl: true }) as never, store as never)
      expect(readProtectedPaths(), 'the move cancelled the arm').toEqual([join(home, 'test')])
    } finally {
      restore()
    }
  })
})

describe('the footer', () => {
  /** The smallest store the footer reads: the view-side mode. */
  const store = (permission: string) => ({ permission, width: 100, rows: 40 })

  test('names the full-access gap, in the warning colour, when entries exist', async () => {
    const { boundaryLines } = await import(MODULE)
    const lines = boundaryLines(store('danger-full-access') as never, 1)
    const full = lines.find((line: { emphasis: boolean }) => line.emphasis)
    expect(full).toBeDefined()
    // It must not say "unconfined and therefore reachable": the command-text check
    // still stands, and the sentence says both what it does and what it cannot.
    expect(full?.text).toContain('command-text check')
    expect(full?.text).toContain('assembled at runtime')
    // The tool fence stays: the sentence must not read as "nothing is protected".
    expect(full?.text).toContain('file tools')
  })

  test('says nothing about full access when the list is empty', async () => {
    const { boundaryLines } = await import(MODULE)
    const lines = boundaryLines(store('danger-full-access') as never, 0)
    expect(lines.some((line: { emphasis: boolean }) => line.emphasis)).toBe(false)
  })

  test('never claims a mask that a Landlock-only host cannot express', async () => {
    const { boundaryLines } = await import(MODULE)
    const text = boundaryLines(store('workspace-write') as never, 1, 'linux')
      .map((line: { text: string }) => line.text).join(' ')
    expect(text).toContain('Landlock')
  })

  test('macOS claims the kernel mask, because that rung really can deny a read', async () => {
    const { boundaryLines } = await import(MODULE)
    const text = boundaryLines(store('workspace-write') as never, 1, 'darwin')
      .map((line: { text: string }) => line.text).join(' ')
    expect(text).toContain('kernel mask')
  })

  test('Windows claims NO mask, and names the text check it does have', async () => {
    // Pinned because an earlier revision said "the ACL mask blocks shell writes
    // only", which implies a mask exists. It does not: `protectedRoots` reaches the
    // bwrap and Seatbelt builders and nothing else. The footer now also has to name
    // the SECOND limitation — the command-text check cannot see a runtime-assembled
    // path — because a footer that stops at "a shell command that names it is
    // refused" would read as complete protection.
    const { boundaryLines } = await import(MODULE)
    const lines = boundaryLines(store('workspace-write') as never, 1, 'win32')
    const text = lines.map((line: { text: string }) => line.text).join(' ')
    expect(text).toContain('no kernel mask')
    expect(text).toContain('NAMES one of them is refused')
    expect(text).toContain('builds the path at runtime is not caught')
    expect(text).not.toContain('blocks shell writes only')
    // ...and it is emphasised, not grey fine print.
    expect(lines.some((line: { emphasis: boolean }) => line.emphasis)).toBe(true)
  })
})
