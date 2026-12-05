/**
 * Unit tests for `update-hint.ts` — the launcher's report, and the two lines the TUI
 * shows for it.
 *
 * Two contracts are pinned here, neither of which needs a terminal:
 *
 *  - the JSON line `qialike upgrade --check --json` / `--auto --json` prints. The
 *    kernel's `/upgrade` path and the launcher's startup relay both branch on it, so a
 *    malformed answer must read as "no answer" rather than as a half-filled hint;
 *  - the hint text itself, which is painted in the hero's row under the card AND in
 *    the docked status bar. Both truncate, so the LEADING part has to be the fact and
 *    the URLs must NOT be in it (they go to the transcript, one per line, where a
 *    mouse selection can copy them whole).
 *
 * Run with `bun test tests/update-hint.test.ts`.
 *
 * @module qialike/update-hint-test
 */

import { describe, expect, test } from 'bun:test'
import {
  isNewerAvailable,
  parseUpdateReport,
  updateHintText,
  updateNoticeLines,
  type UpdateReport,
} from '../packages/qialike-app/src/update-hint.ts'

const GITHUB = 'https://github.com/qialike/qialike/releases/download/0.6.3/qialike-windows-x64.zip'
const GITCODE = 'https://gitcode.com/qialike/qialike/releases/download/0.6.3/qialike-windows-x64.zip'

/** What the launcher prints for a Windows copy with a newer release out. */
const REPORT: UpdateReport = {
  decision: 'check',
  installed: '0.6.2',
  newest: '0.6.3',
  relation: 'patch',
  canSelfInstall: false,
  downloads: [GITHUB, GITCODE],
}

function line(report: UpdateReport): string {
  return JSON.stringify(report)
}

describe('reading the launcher report', () => {
  test('the documented line round-trips', () => {
    expect(parseUpdateReport(line(REPORT))).toEqual(REPORT)
  })

  test('the LAST line wins, so the human notice ahead of it does not break it', () => {
    // `--auto --json` prints the notice for a person FIRST and the report last, and
    // callers merge the child's stdout and stderr into one buffer.
    const notice = `qialike 0.6.3 is available (you have 0.6.2) — download it and replace the file by hand:\n${GITHUB}`
    expect(parseUpdateReport(`${notice}\n${line({ ...REPORT, decision: 'notify' })}\n`))
      .toEqual({ ...REPORT, decision: 'notify' })
  })

  test('the policy decisions travel as decisions, not as prose', () => {
    // The startup relay branches on these: on Windows only `notify` becomes the hint;
    // everything else keeps the child's own notice (or says nothing at all).
    for (const decision of ['skip', 'up-to-date', 'unknown', 'notify', 'install', 'check'] as const) {
      expect(parseUpdateReport(line({ ...REPORT, decision }))?.decision).toBe(decision)
    }
    // `skip` carries why, and `install` carries whether it landed.
    expect(parseUpdateReport('{"decision":"skip","installed":"a","newest":null,"relation":null,"canSelfInstall":false,"downloads":[],"reason":"dev-build"}')?.reason)
      .toBe('dev-build')
    expect(parseUpdateReport('{"decision":"install","installed":"a","newest":"b","relation":"patch","canSelfInstall":true,"downloads":[],"ok":true}')?.ok)
      .toBe(true)
  })

  test('a failed check is an answer, not a parse failure', () => {
    // "I could not check" and "you are up to date" are different things to show a
    // user, so the launcher reports the failure with nulls rather than staying silent
    // and leaving the caller to guess from the exit code.
    const failed = parseUpdateReport(line({
      decision: 'unknown',
      installed: '0.6.2',
      newest: null,
      relation: null,
      canSelfInstall: false,
      downloads: ['https://github.com/qialike/qialike/releases', 'https://gitcode.com/qialike/qialike/releases'],
    }))
    expect(failed?.newest).toBeNull()
    expect(isNewerAvailable(failed as UpdateReport)).toBe(false)
  })

  test('anything malformed reads as undefined rather than a half-filled answer', () => {
    expect(parseUpdateReport('')).toBeUndefined()
    expect(parseUpdateReport('qialike: could not determine the newest version')).toBeUndefined()
    expect(parseUpdateReport('{')).toBeUndefined()
    expect(parseUpdateReport('null')).toBeUndefined()
    expect(parseUpdateReport('{"installed":"0.6.2"}')).toBeUndefined()
    // A decision or relation outside the vocabulary is a contract break, not a guess.
    expect(parseUpdateReport('{"decision":"maybe","installed":"a","newest":"b","relation":"patch","canSelfInstall":false,"downloads":[]}')).toBeUndefined()
    expect(parseUpdateReport('{"decision":"check","installed":"a","newest":"b","relation":"newer","canSelfInstall":false,"downloads":[]}')).toBeUndefined()
    // `downloads` must be all strings.
    expect(parseUpdateReport('{"decision":"check","installed":"a","newest":"b","relation":"patch","canSelfInstall":false,"downloads":[1]}')).toBeUndefined()
  })

  test('only a newer release counts as news', () => {
    expect(isNewerAvailable({ ...REPORT, relation: 'patch' })).toBe(true)
    expect(isNewerAvailable({ ...REPORT, relation: 'minor' })).toBe(true)
    expect(isNewerAvailable({ ...REPORT, relation: 'major' })).toBe(true)
    // `older` is the lagging-mirror case the launcher refuses to call an update.
    expect(isNewerAvailable({ ...REPORT, relation: 'older' })).toBe(false)
    expect(isNewerAvailable({ ...REPORT, relation: 'up-to-date' })).toBe(false)
    expect(isNewerAvailable({ ...REPORT, newest: null, relation: null })).toBe(false)
  })
})

describe('what the user is shown', () => {
  test('a patch that installs itself says it is updating', () => {
    // A patch on a layout the updater owns: it installs by itself, so the hint reports
    // progress rather than asking for anything. `0.16.3 -> 0.16.4` is exactly this
    // case — a patch is never the user's job unless the install fails.
    const hint = updateHintText({ installed: '0.16.3', version: '0.16.4', urls: [], phase: 'installing' })
    expect(hint).toBe('new v0.16.4 (now 0.16.3) - updating')
    // A status line is one row in a bordered bar: the two 85-character URLs cannot be
    // in it, or the fact itself would be the part that gets truncated away.
    expect(hint.length).toBeLessThan(90)
    expect(hint).not.toContain('http')
  })

  test('a minor/major bump is the user\'s call, in the requested shape', () => {
    // The wording the user specified (2026-12-05), which is now the ONLY sentence a
    // copy that needs the user ever sees: `new v<release> (now <installed>) - run
    // '/upgrade'`. A minor move like 0.16.3 -> 0.17.0 is precisely the manual case.
    expect(updateHintText({ installed: '0.16.3', version: '0.17.0', urls: [], phase: 'manual', manual: true }))
      .toBe("new v0.17.0 (now 0.16.3) - run '/upgrade'")
    // `manual` alone is enough; `phase` is the same fact spelled for the other callers.
    expect(updateHintText({ installed: '0.16.3', version: '0.17.0', urls: [], manual: true }))
      .toBe("new v0.17.0 (now 0.16.3) - run '/upgrade'")
    // A major bump reads the same way.
    expect(updateHintText({ installed: '0.16.3', version: '1.0.0', urls: [], manual: true }))
      .toBe("new v1.0.0 (now 0.16.3) - run '/upgrade'")
  })

  test('a copy the updater cannot replace is told the same thing', () => {
    // Windows hand-placed, or an unmanaged layout: `/upgrade` is still the right
    // instruction, because that command is where the download LINKS live. The hint no
    // longer distinguishes the two — the TUI answers "install or links" when it is run,
    // and guessing here is how the old wording ended up naming bash on Windows.
    expect(updateHintText({ installed: '0.11.3', version: '0.11.4', urls: [], phase: 'manual', manual: true }))
      .toBe("new v0.11.4 (now 0.11.3) - run '/upgrade'")
    // Same for an npm copy, which is the same capability question answered differently.
    expect(updateHintText({ installed: '0.11.3', version: '0.12.0', urls: [], phase: 'manual', manual: true }))
      .toBe("new v0.12.0 (now 0.11.3) - run '/upgrade'")
  })

  test('a finished update stays on the line until the user restarts', () => {
    // True for both routes — the silent patch install and an explicit `/upgrade`.
    for (const phase of ['installed'] as const) {
      expect(updateHintText({ installed: '0.11.3', version: '0.11.4', urls: [], phase }))
        .toBe('Updated, please restart qialike')
    }
  })

  test('BOTH versions are named, and no third one leaks in', () => {
    // This reverses an earlier rule on purpose. The line is a snapshot taken once at
    // startup and it keeps being shown after the release it announced has moved on, so
    // a line carrying only the offered version looks like it contradicts
    // `qialike --version`. Naming the installed version makes the pair self-evident,
    // and `updateNoticeLines` already did it.
    const hint = updateHintText({ installed: '0.11.3', version: '0.12.0', urls: [], manual: true })
    expect(hint).toContain('0.11.3')
    expect(hint).toContain('0.12.0')
    // Nothing else: a line that named some third version would be the same bug again.
    expect(hint.match(/\d+\.\d+\.\d+/g)).toEqual(['0.12.0', '0.11.3'])
  })

  test('the transcript lines carry ONE url per line, after the sentence', () => {
    const lines = updateNoticeLines({ installed: '0.6.2', version: '0.6.3', urls: [GITHUB, GITCODE] })
    expect(lines).toEqual([
      'qialike 0.6.3 is available (you have 0.6.2) — download it and replace the file by hand:',
      GITHUB,
      GITCODE,
    ])
    // Whole lines, so selecting or copying one never drags a neighbour in.
    for (const url of lines.slice(1)) expect(url).toMatch(/^https:\/\//)
  })

  test('a FAILED automatic install names the release, not the build still running', () => {
    // The reported line: `newer qialike v0.16.3 (you have 0.16.3) - run 'qialike upgrade'`.
    // Two identical numbers, one of them declared newer than the other, and the release
    // that actually exists never mentioned. The relay was passing the INSTALLED version
    // as the offered one for a failed `install` decision, and the wording said "newer"
    // about something that never landed.
    const hint = updateHintText({
      installed: '0.16.3', version: '0.16.4', urls: [], phase: 'failed', manual: true,
    })
    expect(hint).toBe("update to v0.16.4 failed (now 0.16.3) - run '/upgrade'")
    expect(hint).not.toContain('newer')
    // Both numbers, the release first — the same pair discipline as every other line.
    expect(hint.match(/\d+\.\d+\.\d+/g)).toEqual(['0.16.4', '0.16.3'])
  })

  test('a version that is not actually newer is not announced at all', () => {
    // The invariant behind that report: 'newer' is a claim about two versions, and it
    // is false whenever the offered one is not past the installed one. '' is how the
    // composer says "nothing to say" — the store clears the line for it.
    expect(updateHintText({ installed: '0.16.3', version: '0.16.3', urls: [], manual: true })).toBe('')
    // A release host's tag can arrive `v`-prefixed while the binary reports bare; that
    // is the same version, not a newer one.
    expect(updateHintText({ installed: '0.16.3', version: 'v0.16.3', urls: [], manual: true })).toBe('')
    // A lagging mirror is caught here too, so a stale report cannot become a downgrade
    // prompt.
    expect(updateHintText({ installed: '0.16.3', version: '0.16.2', urls: [], manual: true })).toBe('')
    // A finished install still says so: the running process IS the old build, and that
    // is the whole point of the line.
    expect(updateHintText({ installed: '0.16.3', version: '0.16.3', urls: [], phase: 'installed' }))
      .toBe('Updated, please restart qialike')
  })

  test('a v-prefixed tag is not printed with a second v', () => {
    // GitHub's tags are `v0.16.4`; every template writes its own `v`, so the raw tag
    // rendered `vv0.16.4`.
    expect(updateHintText({ installed: '0.16.3', version: 'v0.16.4', urls: [], manual: true }))
      .toBe("new v0.16.4 (now 0.16.3) - run '/upgrade'")
    expect(updateNoticeLines({ installed: '0.16.3', version: 'v0.16.4', urls: [] })[0])
      .toBe('qialike 0.16.4 is available (you have 0.16.3) — download it and replace the file by hand:')
  })

  test('a single configured source yields one line, and no source yields none', () => {
    expect(updateNoticeLines({ installed: '0.6.2', version: '0.6.3', urls: [GITHUB] }).slice(1)).toEqual([GITHUB])
    expect(updateNoticeLines({ installed: '0.6.2', version: '0.6.3', urls: [] })).toHaveLength(1)
  })
})
