/**
 * The user-facing docs must not name a real machine path.
 *
 * WHY THIS EXISTS. These files ship to every reader and get pasted into release
 * bodies and issue threads, so a path from the author's machine leaks more than a
 * cosmetic detail: it tells a stranger the account name, the layout of a
 * developer's home directory, and — for a checkout path — where a maintainer
 * keeps their trees. It also ages into a lie: `/home/someone/...` in an example
 * reads like an instruction once the directory it named stops existing.
 *
 * The rule is about REAL paths, not about every path. Placeholders are the whole
 * point of an example — an uninstall transcript has to show what the tool really
 * prints — so a small allowlist of user segments (`you`, `user`, `<name>`, …) is
 * accepted, and `~`-relative paths are always fine. What is refused is a path
 * whose account segment looks like an actual person, plus any temp or checkout
 * path, which is never illustrative.
 *
 * This is a guard, not a formatter: when it fails, rewrite the example with a
 * placeholder rather than adding an entry to the allowlist.
 *
 * Run with `bun test tests/docs-no-local-paths.test.ts`.
 *
 * @module qialike/docs-no-local-paths-test
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '..')

/** Every file a reader is expected to read as documentation. */
const DOCS = [
  'README.md',
  'README.zh.md',
  'CHANGELOG.md',
  'CHANGELOG.zh.md',
  'CONTRIBUTING.md',
  'CONTRIBUTING.zh.md',
  'SECURITY.md',
  'SECURITY.zh.md',
] as const

/**
 * Account names that are obviously not a real person's.
 *
 * Kept deliberately TINY and generic: an entry here is a promise that the path is
 * an illustration. `you` is the convention already used by the uninstall
 * transcript, where the exact absolute path is what the tool really prints.
 */
const PLACEHOLDER_USERS = new Set(['you', 'user', 'me', 'name', 'username', 'your-user'])

/** A path under a home directory, or a temp/checkout root — both must be generic. */
const PATH_PATTERNS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  // POSIX homes: `/home/<segment>` and `/Users/<segment>` (macOS).
  { name: 'POSIX home', pattern: /(?:^|[\s`"(（'[])\/(?:home|Users)\/([A-Za-z0-9_.<>-]+)/g },
  // Windows profiles. The double backslash is spelled both ways in prose.
  { name: 'Windows profile', pattern: /[A-Za-z]:\\{1,2}Users\\{1,2}([A-Za-z0-9_.<> -]+)/g },
  // Temp trees are NEVER illustrative: a real one names a run, not a concept.
  { name: 'temp directory', pattern: /(?:^|[\s`"(（'[])\/(?:tmp|var\/tmp)\/[A-Za-z0-9_.-]+/g },
  // A harness checkout is a maintainer's private layout.
  { name: 'checkout path', pattern: /(?:^|[\s`"(（'[])\/[A-Za-z0-9_.\/-]*deepseek-harness\/[A-Za-z0-9_.\/-]+/g },
]

/** Every match in one document, with its line number for a usable failure. */
function offenders(file: string): string[] {
  const text = readFileSync(join(REPO, file), 'utf8')
  const found: string[] = []
  for (const { name, pattern } of PATH_PATTERNS) {
    // A fresh lastIndex per file: a shared global regex would resume mid-string.
    const scanner = new RegExp(pattern.source, pattern.flags)
    for (const match of text.matchAll(scanner)) {
      const segment = match[1]
      // A placeholder account is allowed; so is an angle-bracket template.
      if (segment !== undefined && (PLACEHOLDER_USERS.has(segment.toLowerCase()) || segment.startsWith('<'))) continue
      const line = text.slice(0, match.index).split('\n').length
      found.push(`${file}:${line} ${name} → ${match[0].trim()}`)
    }
  }
  return found
}

describe('the docs name no real machine path', () => {
  test.each(DOCS)('%s', (file) => {
    // A failure here means: rewrite the example with `~`, `/home/you`, `<name>`,
    // or a relative path. Do NOT add the offending segment to PLACEHOLDER_USERS —
    // that turns a real path into a permanently blessed one.
    expect(offenders(file)).toEqual([])
  })

  test('this machine\'s own paths appear nowhere', () => {
    // The account name, the checkout, and the maintainer's private tree are what
    // copy-paste from a terminal leaks. The last one was REAL: the CHANGELOG
    // preamble pointed at a release log under a directory that exists on this
    // machine and nowhere else, which is useless to every reader AND names a
    // private layout. Named explicitly so a failure is unmistakable.
    const leaks = DOCS.flatMap((file) => {
      const text = readFileSync(join(REPO, file), 'utf8')
      return text.split('\n')
        .map((line, index) => ({ line, index: index + 1 }))
        .filter(({ line }) => /\bpipo\b/.test(line) || /deepseek\/qialike/.test(line) || /~\/deepseek\b/.test(line))
        .map(({ line, index }) => `${file}:${index} ${line.trim().slice(0, 80)}`)
    })
    expect(leaks).toEqual([])
  })
})
