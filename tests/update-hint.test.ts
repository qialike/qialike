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
  test('an automatic patch says it is updating, and names the version', () => {
    // The four wordings were specified by the user (2026-10-20). This is the case a
    // patch on a layout the updater owns produces: it installs itself, so the hint
    // reports progress rather than asking for anything.
    const hint = updateHintText({ installed: '0.11.3', version: '0.11.4', urls: [], phase: 'installing' })
    expect(hint).toBe('newer qialike v0.11.4 (you have 0.11.3) - updating')
    // A status line is one row in a bordered bar: the two 85-character URLs cannot be
    // in it, or the fact itself would be the part that gets truncated away. The added
    // "(you have …)" costs 20 characters and still leaves room on an 80-column bar.
    expect(hint.length).toBeLessThan(90)
    expect(hint).not.toContain('http')
  })

  test('a copy that can only be REPLACED keeps the original wording', () => {
    // Windows hand-placed, or an unmanaged layout anywhere: `qialike upgrade` runs the
    // shell installer, and Windows has no bash — so telling this copy to run the
    // command sends the user at something that cannot work. It keeps the sentence that
    // points at `/upgrade`, which is where the download LINKS are.
    expect(updateHintText({ installed: '0.11.3', version: '0.11.4', urls: [], phase: 'manual', manual: true, downloadOnly: true }))
      .toBe('Update available: 0.11.4 - /upgrade for links')
    // A minor bump on such a copy is the same situation, not a different one.
    expect(updateHintText({ installed: '0.11.3', version: '0.12.0', urls: [], phase: 'manual', manual: true, downloadOnly: true }))
      .toBe('Update available: 0.12.0 - /upgrade for links')
  })

  test('an npm copy is told the command, because npm can run it', () => {
    // Same `manual` flag, different capability: `downloadOnly` is what separates the
    // two. This is the case the flag exists for.
    const npm = { installed: '0.11.3', version: '0.12.0', urls: [], phase: 'manual' as const, manual: true }
    expect(updateHintText(npm)).toBe("newer qialike v0.12.0 (you have 0.11.3) - run 'qialike upgrade'")
    expect(updateHintText({ ...npm, downloadOnly: false })).toBe(updateHintText(npm))
  })

  test('a release this copy cannot install names the command instead', () => {
    // A minor/major bump, or a copy nobody's package manager owns.
    expect(updateHintText({ installed: '0.11.3', version: '0.12.0', urls: [], phase: 'manual', manual: true }))
      .toBe("newer qialike v0.12.0 (you have 0.11.3) - run 'qialike upgrade'")
    // `manual` alone is enough; `phase` is the same fact spelled for the other callers.
    expect(updateHintText({ installed: '0.11.3', version: '0.12.0', urls: [], manual: true }))
      .toBe("newer qialike v0.12.0 (you have 0.11.3) - run 'qialike upgrade'")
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
    // a session started while 0.16.1 was newest rendered `newer qialike v0.16.1` beside
    // a `qialike --version` of 0.16.1 — two identical numbers, no way to tell which was
    // which, and the user reasonably reporting the notice as wrong. Naming the installed
    // version makes the sentence self-evident, and `updateNoticeLines` already did it.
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

  test('a single configured source yields one line, and no source yields none', () => {
    expect(updateNoticeLines({ installed: '0.6.2', version: '0.6.3', urls: [GITHUB] }).slice(1)).toEqual([GITHUB])
    expect(updateNoticeLines({ installed: '0.6.2', version: '0.6.3', urls: [] })).toHaveLength(1)
  })
})
