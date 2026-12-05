/**
 * Tests for `upgrade-policy.ts` — the gate matrix.
 *
 * Every case here is a pure function call: no network, no filesystem, no Cordis
 * tree. The gate order is the part worth pinning, because reordering two `if`s
 * silently changes whether users are told about a release or have one installed
 * for them.
 *
 * Run with `bun test tests/upgrade-policy.test.ts`.
 *
 * @module qialike/upgrade-policy-test
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMode,
  canSelfInstall,
  decideUpdate,
  getReleaseType,
  platformKind,
  readEnvPolicy,
  readUpdateSettings,
  type PolicyInput,
} from '../packages/qialike-app/src/upgrade-policy.ts'

/** A policy input that would install, so each test changes exactly one field. */
function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    installed: '0.6.0',
    latest: '0.6.1',
    auto: true,
    buildMode: 'beta',
    method: 'curl',
    platform: 'unix',
    disabled: false,
    alwaysNotify: false,
    ...overrides,
  }
}

describe('release classification', () => {
  test('major and minor moves are classified, everything else is a patch', () => {
    expect(getReleaseType('0.6.0', '0.7.0')).toBe('minor')
    expect(getReleaseType('0.6.0', '1.0.0')).toBe('major')
    expect(getReleaseType('0.6.0', '0.6.1')).toBe('patch')
    // Same version is a patch too (opencode's semantics): the caller checks
    // equality separately, before classification.
    expect(getReleaseType('0.6.0', '0.6.0')).toBe('patch')
    // A pre-release suffix does not move the release type on its own.
    expect(getReleaseType('0.6.0', '0.6.1-beta')).toBe('patch')
  })

  test('a `v` prefix and surrounding space are tolerated', () => {
    expect(getReleaseType('v0.6.0', 'v0.7.0')).toBe('minor')
    expect(getReleaseType(' 0.6.0 ', '0.6.1')).toBe('patch')
  })

  test('an unparseable version fails towards "announce, do not install"', () => {
    // 0.0 vs a real version reads as a major move, i.e. notify-only. Failing the
    // other way would silently auto-install over a version we did not understand.
    expect(getReleaseType('local', '0.6.1')).toBe('minor')
    expect(getReleaseType('', '0.6.1')).toBe('minor')
  })
})

describe('the gate matrix', () => {
  test('a patch release on a managed install is installed silently', () => {
    expect(decideUpdate(input())).toEqual({ kind: 'install', version: '0.6.1' })
  })

  test('minor and major releases are announced, never auto-installed', () => {
    expect(decideUpdate(input({ latest: '0.7.0' }))).toEqual({ kind: 'notify', version: '0.7.0' })
    expect(decideUpdate(input({ latest: '1.0.0' }))).toEqual({ kind: 'notify', version: '1.0.0' })
  })

  test('`auto: "notify"` announces even a patch release', () => {
    expect(decideUpdate(input({ auto: 'notify' }))).toEqual({ kind: 'notify', version: '0.6.1' })
  })

  test('`auto: false` stops the check entirely', () => {
    expect(decideUpdate(input({ auto: false }))).toEqual({ kind: 'skip', reason: 'disabled' })
  })

  test('the env kill switch wins over everything', () => {
    expect(decideUpdate(input({ disabled: true, alwaysNotify: true }))).toEqual({ kind: 'skip', reason: 'disabled' })
  })

  test('a dev build is never touched and never nagged', () => {
    // The gate opencode does not have: its install-method probe covers a checkout
    // build, but qialike's installer puts the binary in ~/.dsh/bin, so a dev build
    // installed there is indistinguishable from a release by path alone.
    expect(decideUpdate(input({ buildMode: 'dev' }))).toEqual({ kind: 'skip', reason: 'dev-build' })
    expect(decideUpdate(input({ buildMode: 'dev', alwaysNotify: true }))).toEqual({ kind: 'skip', reason: 'dev-build' })
  })

  test('beta and prod builds behave identically', () => {
    expect(decideUpdate(input({ buildMode: 'beta' }))).toEqual(decideUpdate(input({ buildMode: 'prod' })))
  })

  test('an already-current version does nothing', () => {
    expect(decideUpdate(input({ latest: '0.6.0' }))).toEqual({ kind: 'up-to-date' })
  })

  test('a `v`-prefixed tag for the version already installed is CURRENT, not a patch', () => {
    // The reported notice `newer qialike v0.16.3 (you have 0.16.3)` had two causes; this
    // is the general one. A release host reports its tag verbatim and GitHub's are
    // `v0.16.3`, so string equality missed, `compareVersions` was only consulted for
    // "older", and classification called the installed version a patch — the policy
    // then announced it as an update while `--check`, which compares numerically, said
    // "up to date". Both spellings must land on the same answer.
    expect(decideUpdate(input({ installed: '0.16.3', latest: 'v0.16.3' }))).toEqual({ kind: 'up-to-date' })
    expect(decideUpdate(input({ installed: 'v0.16.3', latest: '0.16.3' }))).toEqual({ kind: 'up-to-date' })
    // …and a genuinely newer v-prefixed tag still installs, so the fix cannot silence
    // the update path.
    expect(decideUpdate(input({ installed: '0.16.3', latest: 'v0.16.4' }))).toEqual({ kind: 'install', version: 'v0.16.4' })
  })

  test('a LAGGING source that reports an older tag must never be installed', () => {
    // The realistic shape of this: the user is on 0.6.1, GitHub is unreachable, and
    // the gitcode mirror has only caught up to 0.6.0. `getReleaseType` compares just
    // major and minor, so 0.6.0 against 0.6.1 classifies as a PATCH — without the
    // guard this would have been a silent downgrade, and the next check (with GitHub
    // reachable again) would have pushed the user back up, and so on.
    expect(decideUpdate(input({ installed: '0.6.1', latest: '0.6.0' }))).toEqual({ kind: 'up-to-date' })
    expect(decideUpdate(input({ installed: '0.6.1', latest: '0.5.9' }))).toEqual({ kind: 'up-to-date' })
    expect(decideUpdate(input({ installed: '1.0.0', latest: '0.9.9' }))).toEqual({ kind: 'up-to-date' })
    // ...and an unparseable tag is not "newer" either, so it cannot be installed
    // over a version we do understand.
    expect(decideUpdate(input({ installed: '0.6.1', latest: 'nightly' }))).toEqual({ kind: 'up-to-date' })
  })

  test('`alwaysNotify` announces even an already-current version', () => {
    // It is checked before the equality short-circuit, matching opencode.
    expect(decideUpdate(input({ latest: '0.6.0', alwaysNotify: true }))).toEqual({ kind: 'notify', version: '0.6.0' })
  })

  test('an unmanaged install is skipped for patches but still told about minor releases', () => {
    // A ~/.local/bin or checkout install cannot self-update, so a patch is not
    // announced (nothing the user could do changes the outcome) — but a minor or
    // major release IS announced, because that is the news they must act on by
    // reinstalling. This mirrors opencode checking its notify branch before its
    // install-method branch.
    expect(decideUpdate(input({ method: 'unknown' }))).toEqual({ kind: 'skip', reason: 'unmanaged-install' })
    expect(decideUpdate(input({ method: 'unknown', latest: '0.7.0' }))).toEqual({ kind: 'notify', version: '0.7.0' })
  })

  test('Windows is announce-only: even a patch is news, never an install', () => {
    // The platform, not a preference: the installer's `mv` cannot replace a
    // running `.exe`, and the installer itself is bash, which Windows does not
    // ship. So for the installer's copies the "patch installs silently" rule has no
    // implementation there and every newer release must reach the notice —
    // including from a copy nobody's installer manages, because a hand-placed
    // binary is exactly the case that still has to be told where to download.
    expect(decideUpdate(input({ platform: 'windows' }))).toEqual({ kind: 'notify', version: '0.6.1' })
    expect(decideUpdate(input({ platform: 'windows', method: 'unknown' }))).toEqual({ kind: 'notify', version: '0.6.1' })
    expect(decideUpdate(input({ platform: 'windows', latest: '0.7.0' }))).toEqual({ kind: 'notify', version: '0.7.0' })
    // …with ONE exception, and it is not a preference either: an npm copy is replaced
    // by npm, which needs no bash and does its own file handling, so that layout
    // updates on Windows like any other channel. Without this, the npm channel's
    // users could never be updated automatically on the only platform it serves.
    expect(decideUpdate(input({ platform: 'windows', method: 'npm' }))).toEqual({ kind: 'install', version: '0.6.1' })
    // The rest of the policy still applies to it: a minor is news, not a silent jump.
    expect(decideUpdate(input({ platform: 'windows', method: 'npm', latest: '0.7.0' })))
      .toEqual({ kind: 'notify', version: '0.7.0' })
    expect(decideUpdate(input({ platform: 'windows', method: 'npm', auto: 'notify' })))
      .toEqual({ kind: 'notify', version: '0.6.1' })
    expect(decideUpdate(input({ platform: 'windows', method: 'npm', disabled: true })))
      .toEqual({ kind: 'skip', reason: 'disabled' })
    // The other gates still come first, Windows or not.
    expect(decideUpdate(input({ platform: 'windows', installed: '0.6.1' }))).toEqual({ kind: 'up-to-date' })
    expect(decideUpdate(input({ platform: 'windows', disabled: true }))).toEqual({ kind: 'skip', reason: 'disabled' })
    // ...and `auto: "notify"` is not where the platform gate lives: a POSIX copy
    // asked for notify-only still never installs either.
    expect(decideUpdate(input({ auto: 'notify' }))).toEqual({ kind: 'notify', version: '0.6.1' })
  })

  test('the two rules the user asked for: a patch installs itself, a minor move does not', () => {
    // Stated as the two versions that actually happened, so this cannot drift into a
    // policy nobody recognises: 0.16.3 -> 0.16.4 is a patch and must be automatic on
    // every layout that CAN replace itself — which includes the npm copy on Windows,
    // the one channel that serves that platform.
    for (const method of ['npm', 'curl'] as const) {
      expect(decideUpdate(input({ installed: '0.16.3', latest: '0.16.4', method, platform: 'unix' })))
        .toEqual({ kind: 'install', version: '0.16.4' })
    }
    expect(decideUpdate(input({ installed: '0.16.3', latest: '0.16.4', method: 'npm', platform: 'windows' })))
      .toEqual({ kind: 'install', version: '0.16.4' })
    // 0.16.3 -> 0.17.0 moves the minor, and that one is the user's call on every
    // layout — the updater never jumps it silently.
    for (const method of ['npm', 'curl'] as const) {
      for (const platform of ['unix', 'windows'] as const) {
        expect(decideUpdate(input({ installed: '0.16.3', latest: '0.17.0', method, platform })))
          .toEqual({ kind: 'notify', version: '0.17.0' })
      }
    }
    // A major move reads the same way as a minor one.
    expect(decideUpdate(input({ installed: '0.16.3', latest: '1.0.0', method: 'npm', platform: 'windows' })))
      .toEqual({ kind: 'notify', version: '1.0.0' })
  })

  test('every platform maps onto the two families the policy distinguishes', () => {
    expect(platformKind('win32')).toBe('windows')
    expect(platformKind('linux')).toBe('unix')
    expect(platformKind('darwin')).toBe('unix')
    expect(platformKind('freebsd')).toBe('unix')
  })

  test('whether the updater may replace this copy is not a platform question', () => {
    // npm is its own updater and needs no bash, so it replaces itself on Windows
    // too — this is the layout Windows updates in place. Reading the platform
    // alone is what told an npm user on Windows to fetch a `.zip`.
    expect(canSelfInstall('npm', 'win32')).toBe(true)
    expect(canSelfInstall('npm', 'linux')).toBe(true)
    expect(canSelfInstall('npm', 'darwin')).toBe(true)
    // The shell installer is bash plus `mv`, which Windows has neither of.
    expect(canSelfInstall('curl', 'win32')).toBe(false)
    expect(canSelfInstall('curl', 'linux')).toBe(true)
    expect(canSelfInstall('curl', 'darwin')).toBe(true)
    // Nobody owns a hand-placed binary, so nobody replaces it anywhere.
    expect(canSelfInstall('unknown', 'win32')).toBe(false)
    expect(canSelfInstall('unknown', 'linux')).toBe(false)
  })

  test('canSelfInstall agrees with what decideUpdate does about Windows', () => {
    // The two must not drift: the predicate decides what the UI OFFERS (install vs
    // the manual-download notice) and `decideUpdate` what the auto check DOES. A
    // Windows copy the predicate calls replaceable can never come back 'notify'.
    for (const method of ['npm', 'curl', 'unknown'] as const) {
      const decision = decideUpdate(input({ platform: 'windows', method }))
      if (canSelfInstall(method, 'win32')) {
        expect(decision, `${method} on windows`).toEqual({ kind: 'install', version: '0.6.1' })
      } else {
        expect(decision, `${method} on windows`).toEqual({ kind: 'notify', version: '0.6.1' })
      }
    }
  })
})

describe('environment overrides', () => {
  test('the documented truthy spellings are accepted', () => {
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) {
      const policy = readEnvPolicy({ QIALIKE_DISABLE_AUTOUPDATE: value } as NodeJS.ProcessEnv)
      expect(policy.disabled, `${value} should disable`).toBe(true)
    }
    expect(readEnvPolicy({ QIALIKE_DISABLE_AUTOUPDATE: '0' } as NodeJS.ProcessEnv).disabled).toBe(false)
    expect(readEnvPolicy({} as NodeJS.ProcessEnv).disabled).toBe(false)
    expect(readEnvPolicy({ QIALIKE_ALWAYS_NOTIFY_UPDATE: 'on' } as NodeJS.ProcessEnv).alwaysNotify).toBe(true)
  })

  test('the build channel comes from the baked constant, not the environment', () => {
    // The channel must not be re-labellable by the environment the binary is
    // launched in (build-mode.ts is generated at build time).
    expect(['beta', 'dev', 'prod']).toContain(buildMode())
  })
})

describe('settings access', () => {
  // The switch moved from a runtime-registered settings namespace to
  // `qialike.json` (`update.auto`) when 0.1.7 removed those namespaces, so these
  // cases write that file instead of faking the settings service.
  let home = ''
  const withSection = (section: unknown): void => {
    home = mkdtempSync(join(tmpdir(), 'qialike-update-settings-'))
    process.env.DSH_HOME = home
    writeFileSync(join(home, 'qialike.json'), JSON.stringify(section === undefined ? {} : { update: section }))
  }
  afterEach(() => {
    if (home !== '') rmSync(home, { recursive: true, force: true })
    home = ''
    delete process.env.DSH_HOME
  })

  test('auto defaults to true, and only explicit values are honoured', () => {
    withSection(undefined)
    expect(readUpdateSettings()).toBe(true)
    withSection({})
    expect(readUpdateSettings()).toBe(true)
    withSection({ auto: true })
    expect(readUpdateSettings()).toBe(true)
    withSection({ auto: false })
    expect(readUpdateSettings()).toBe(false)
    withSection({ auto: 'notify' })
    expect(readUpdateSettings()).toBe('notify')
    // A malformed value falls back to the default rather than disabling updates.
    withSection({ auto: 'bogus' })
    expect(readUpdateSettings()).toBe(true)
    withSection('nonsense')
    expect(readUpdateSettings()).toBe(true)
  })
})
