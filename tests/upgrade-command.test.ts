/**
 * Tests for `upgrade-command.ts` — the launcher side of automatic update.
 *
 * Two properties matter and neither is observable from a running TUI:
 *
 *  - the automatic check actually SPAWNS `upgrade --auto` and relays what the
 *    child reports (the TUI's only channel for it is `tui.notify`);
 *  - a disabled check spawns NOTHING. That is the promise the test harnesses rely
 *    on, and "spawns a process that does nothing" would not keep it.
 *
 * The child is replaced by a script through the injectable `execPath`, so these
 * run offline and deterministically — polling `ps` for a process that exits in
 * milliseconds is a race, not a test.
 *
 * `runUpgrade`'s own argument handling is covered with an explicit version, which
 * is the form that resolves no release over the network.
 *
 * Run with `bun test tests/upgrade-command.test.ts`.
 *
 * @module qialike/upgrade-command-test
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runUpgrade, scheduleAutoCheck, updateNotice, updateOfferFrom, UPGRADE_HELP } from '../apps/tui-bin/src/upgrade-command.ts'
import { updateHintText } from '../packages/qialike-app/src/update-hint.ts'
import type { Runner } from '../packages/qialike-app/src/self-update.ts'
import {
  DEFAULT_RELEASES_URL,
  INSTALLED_VIA_ENV,
  MIRROR_RELEASES_URL,
  NPM_UPGRADE_COMMAND,
  assetFor,
  detectTarget,
} from '../packages/qialike-app/src/self-update.ts'

const temporaries: string[] = []
process.on('exit', () => {
  for (const dir of temporaries) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporaries.push(dir)
  return dir
}

/** Collects `out`/`err` lines and a version, for driving `runUpgrade` offline. */
function io(installed = '0.6.0') {
  const out: string[] = []
  const err: string[] = []
  return { out, err, sink: { installed, out: (l: string) => out.push(l), err: (l: string) => err.push(l) } }
}

describe('the automatic check spawns the launcher mode and relays its report', () => {
  test('the child is invoked as `upgrade --auto --json` and its notice becomes notifications', async () => {
    const dir = tempDir('qialike-autocheck-')
    const record = join(dir, 'args.txt')
    const script = join(dir, 'fake-qialike')
    // The report line goes LAST, exactly as the launcher prints it — the relay must
    // keep it out of the user's notices whether it is acted on or not.
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" > ${record}\necho "updated to qialike 9.9.9 — restart to use it"\necho '{"decision":"install","installed":"0.6.0","newest":"9.9.9","relation":"minor","canSelfInstall":true,"downloads":[],"ok":true}'\n`)
    chmodSync(script, 0o755)

    const notified: string[] = []
    // `env` is passed EXPLICITLY, and empty: without it the check reads the
    // ambient environment, so a shell (or the release gate) that exports
    // QIALIKE_DISABLE_AUTOUPDATE would switch the spawn off — correctly — and this
    // test would then fail for a reason that has nothing to do with the relay.
    scheduleAutoCheck({ execPath: script, notify: (m) => notified.push(m), delayMs: 10, env: {} })

    // Poll rather than sleep a fixed amount: the relay is asynchronous.
    const deadline = Date.now() + 5_000
    while (notified.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    // An install that landed is announced as text (the child already did the work),
    // and the machine-readable report is NOT shown to the user.
    expect(notified).toEqual(['updated to qialike 9.9.9 — restart to use it'])
    // The child is what applies the policy; the parent must not second-guess it.
    expect(readFileSync(record, 'utf8').trim()).toBe('upgrade --auto --json')
  })

  test('a newer release on Windows becomes the status-line hint, not a notice', async () => {
    // Windows cannot install the release itself, so the answer is the one-line hint
    // the TUI paints (hero row / docked status bar). `notify` must stay silent —
    // otherwise the same release is announced twice, once as a hint and once as a
    // transcript line the user has to act on.
    const dir = tempDir('qialike-autocheck-')
    const script = join(dir, 'fake-qialike')
    const url = 'https://github.com/qialike/qialike/releases/download/9.9.9/qialike-windows-x64.zip'
    writeFileSync(
      script,
      `#!/bin/sh\necho "qialike 9.9.9 is available (you have 0.6.0) — download it and replace the file by hand:"\necho "  ${url}"\necho '{"decision":"notify","installed":"0.6.0","newest":"9.9.9","relation":"minor","canSelfInstall":false,"downloads":["${url}"]}'\n`,
    )
    chmodSync(script, 0o755)

    const notified: string[] = []
    const hinted: { installed: string; version: string; urls: readonly string[] }[] = []
    scheduleAutoCheck({
      execPath: script,
      notify: (m) => notified.push(m),
      onUpdate: (offer) => hinted.push(offer),
      platform: 'win32',
      delayMs: 10,
      env: {},
    })

    const deadline = Date.now() + 5_000
    while (hinted.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    // `relation: minor` + `canSelfInstall: false` is the MANUAL case: the user acts on
    // it themselves, so the hint asks for `/upgrade` rather than reporting progress.
    // The offer no longer carries a `downloadOnly` flag — `/upgrade` is the right
    // instruction for a hand-placed copy too, because that is where the links are.
    expect(hinted).toEqual([{ installed: '0.6.0', version: '9.9.9', urls: [url], phase: 'manual', manual: true }])
    expect(notified).toEqual([])
  })

    test('a silent patch install reports "installed", so the hero is not left blank', async () => {
      // The other half of the requirement. `--auto` installs a patch by itself and then
      // exits; without this branch the ONLY trace was a transcript line, which the hero
      // screen does not paint — so an update could complete with the user seeing nothing.
      const dir = tempDir('qialike-autocheck-')
      const script = join(dir, 'fake-qialike')
      writeFileSync(
        script,
        `#!/bin/sh\necho "updated to qialike 9.9.9 — restart to use it"\necho '{"decision":"install","installed":"0.6.0","newest":"9.9.9","relation":"patch","canSelfInstall":true,"downloads":[],"ok":true}'\n`,
      )
      chmodSync(script, 0o755)

      const hinted: { phase?: string }[] = []
      const notified: string[] = []
      scheduleAutoCheck({
        execPath: script,
        notify: (m) => notified.push(m),
        onUpdate: (offer) => hinted.push(offer),
        platform: 'linux',
        delayMs: 10,
        env: {},
      })

      const deadline = Date.now() + 5_000
      while (hinted.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      expect(hinted[0]?.phase).toBe('installed')
      expect(notified).toEqual([])
    })

  test('the SAME answer on linux/macOS ALSO becomes the status-line hint', async () => {
    // The requirement changed (2026-10-20): `tui.notify()` writes into the TRANSCRIPT,
    // and the hero screen has no transcript — so a POSIX user sitting on the hero was
    // told nothing at all, and a user in a session saw nothing in the docked status
    // bar. Both surfaces paint `store.updateHint`, so every platform now feeds it.
    const dir = tempDir('qialike-autocheck-')
    const script = join(dir, 'fake-qialike')
    writeFileSync(
      script,
      `#!/bin/sh\necho "qialike 9.9.9 is available (you have 0.6.0) — download it and replace the file by hand:"\necho '{"decision":"notify","installed":"0.6.0","newest":"9.9.9","relation":"minor","canSelfInstall":false,"downloads":["https://x"]}'\n`,
    )
    chmodSync(script, 0o755)

    const notified: string[] = []
    const hinted: unknown[] = []
    scheduleAutoCheck({
      execPath: script,
      notify: (m) => notified.push(m),
      onUpdate: (offer) => hinted.push(offer),
      platform: 'linux',
      delayMs: 10,
      env: {},
    })

    // Wait on the HINT now: this path no longer notifies, so waiting on `notified`
    // would spin until the deadline and then assert against an empty hint.
    const deadline = Date.now() + 5_000
    while (hinted.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    expect(hinted).toHaveLength(1)
    expect(hinted[0]).toMatchObject({ installed: '0.6.0', version: '9.9.9', manual: true, phase: 'manual' })
    // `notify` stays silent: announcing the same release twice is what this avoids
    // (that was already the rule for Windows).
    expect(notified).toEqual([])
  })

  test('without a hint sink Windows still reaches the user as a notice', async () => {
    // The launcher must not go silent just because nobody wired the status line.
    const dir = tempDir('qialike-autocheck-')
    const script = join(dir, 'fake-qialike')
    writeFileSync(
      script,
      `#!/bin/sh\necho "qialike 9.9.9 is available (you have 0.6.0) — download it and replace the file by hand:"\necho '{"decision":"notify","installed":"0.6.0","newest":"9.9.9","relation":"minor","canSelfInstall":false,"downloads":["https://x"]}'\n`,
    )
    chmodSync(script, 0o755)

    const notified: string[] = []
    scheduleAutoCheck({ execPath: script, notify: (m) => notified.push(m), platform: 'win32', delayMs: 10, env: {} })

    const deadline = Date.now() + 5_000
    while (notified.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(notified).toHaveLength(1)
    expect(notified[0]).toContain('download it and replace the file by hand')
  })

  test('a FAILED automatic install is hinted as failed, and names the release', () => {
    // The reported bug: `--auto` decided to install 0.16.4, the install failed (in that
    // report, the npm payload check), and the relay rendered
    // `newer qialike v0.16.3 (you have 0.16.3) - run 'qialike upgrade'` — both numbers
    // the installed one, no mention of 0.16.4, and "newer" about a build that is not.
    // Asserted on the pure mapping rather than through a spawned child, so the
    // wording's inputs are pinned on every platform (the spawn tests below need a
    // POSIX shell script).
    const offer = updateOfferFrom({
      decision: 'install',
      installed: '0.16.3',
      newest: '0.16.4',
      relation: 'patch',
      canSelfInstall: true,
      downloads: [],
      ok: false,
    })
    expect(offer).toEqual({ installed: '0.16.3', version: '0.16.4', urls: [], phase: 'failed', manual: true })
    // …and the line the user reads off it is not self-contradictory.
    const shown = updateHintText(offer as never)
    expect(shown).toBe("update to v0.16.4 failed (now 0.16.3) - run '/upgrade'")
    expect(shown).not.toContain('newer')
  })

  test('a landed install still says restart, and never names a version it did not install', () => {
    const offer = updateOfferFrom({
      decision: 'install',
      installed: '0.16.3',
      newest: '0.16.4',
      relation: 'patch',
      canSelfInstall: true,
      downloads: [],
      ok: true,
    })
    expect(offer).toMatchObject({ phase: 'installed', version: '0.16.4' })
    expect(updateHintText(offer as never)).toBe('Updated, please restart qialike')
  })

  test('only a newer release becomes a hint at all', () => {
    // The startup relay must not paint a line for `up-to-date` / `skip` / `unknown`:
    // undefined means "relay the child's own notice instead".
    const base = { installed: '0.16.3', newest: '0.16.4', relation: 'patch' as const, canSelfInstall: true, downloads: [] }
    expect(updateOfferFrom({ ...base, decision: 'up-to-date' })).toBeUndefined()
    expect(updateOfferFrom({ ...base, decision: 'skip', reason: 'disabled' })).toBeUndefined()
    expect(updateOfferFrom({ ...base, decision: 'unknown', reason: 'no-source' })).toBeUndefined()
    expect(updateOfferFrom({ ...base, decision: 'check' })).toBeUndefined()
    expect(updateOfferFrom({ ...base, decision: 'notify', newest: null, relation: null })).toBeUndefined()
  })

  test('a disabled check spawns nothing at all', async () => {
    const dir = tempDir('qialike-autocheck-')
    const record = join(dir, 'args.txt')
    const script = join(dir, 'fake-qialike')
    writeFileSync(script, `#!/bin/sh\nprintf 'ran\\n' > ${record}\n`)
    chmodSync(script, 0o755)

    const notified: string[] = []
    scheduleAutoCheck({
      execPath: script,
      notify: (m) => notified.push(m),
      delayMs: 10,
      env: { QIALIKE_DISABLE_AUTOUPDATE: '1' } as NodeJS.ProcessEnv,
    })

    await new Promise((resolve) => setTimeout(resolve, 300))
    // No process AND no output: the check returns before the spawn, not inside it.
    expect(existsSync(record)).toBe(false)
    expect(notified).toEqual([])
  })

  test('every truthy spelling disables it', async () => {
    const dir = tempDir('qialike-autocheck-')
    for (const value of ['1', 'true', 'yes', 'on']) {
      const record = join(dir, `args-${value}.txt`)
      const script = join(dir, `fake-${value}`)
      writeFileSync(script, `#!/bin/sh\nprintf 'ran\\n' > ${record}\n`)
      chmodSync(script, 0o755)
      scheduleAutoCheck({
        execPath: script,
        notify: () => { /* nothing should arrive */ },
        delayMs: 10,
        env: { QIALIKE_DISABLE_AUTOUPDATE: value } as NodeJS.ProcessEnv,
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    for (const value of ['1', 'true', 'yes', 'on']) {
      expect(existsSync(join(dir, `args-${value}.txt`)), `${value} should not spawn`).toBe(false)
    }
  })
})

describe('runUpgrade argument handling (offline forms)', () => {
  test('--help explains itself and touches nothing', () => {
    const { out, err, sink } = io()
    expect(runUpgrade(['--help'], sink)).toBe(0)
    expect(out.join('\n')).toBe(UPGRADE_HELP)
    expect(err).toEqual([])
  })

  test('an unknown flag is refused with the hint', () => {
    const { out, err, sink } = io()
    expect(runUpgrade(['--bogus'], sink)).toBe(1)
    expect(out).toEqual([])
    expect(err.join('\n')).toContain("unknown option '--bogus'")
    expect(err.join('\n')).toContain('--help')
  })

  test('--check with an explicit version reports the relation without any network', () => {
    // `flags.version` short-circuits release resolution, so this is offline.
    const upToDate = io('0.6.0')
    expect(runUpgrade(['--check', '0.6.0'], upToDate.sink)).toBe(0)
    expect(upToDate.out.join('\n')).toContain('up to date')

    const minor = io('0.6.0')
    expect(runUpgrade(['--check', '0.7.0'], minor.sink)).toBe(0)
    expect(minor.out.join('\n')).toContain('minor update available')

    const major = io('0.6.0')
    expect(runUpgrade(['--check', '1.0.0'], major.sink)).toBe(0)
    expect(major.out.join('\n')).toContain('major update available')
  })

  test('--check names a lagging source as such, never as an available update', () => {
    // When GitHub is unreachable the newest tag comes from a mirror that can be
    // behind, so `newest` is sometimes OLDER than the install. Reporting "patch
    // update available" there would send the user to a downgrade.
    const older = io('0.6.1')
    expect(runUpgrade(['--check', '0.6.0'], older.sink)).toBe(0)
    expect(older.out.join('\n')).toContain('older than installed')
    expect(older.out.join('\n')).not.toContain('update available')
  })

  test('an extra positional is refused rather than silently ignored', () => {
    const { err, sink } = io()
    expect(runUpgrade(['0.6.0', '0.7.0'], sink)).toBe(1)
    expect(err.join('\n')).toContain("unexpected extra argument '0.7.0'")
  })

  test('--check --json answers with one renderable line', () => {
    // Offline: the explicit version short-circuits release resolution. This is the
    // TUI `/upgrade` contract — the kernel parses this line rather than the human
    // report, so its shape is pinned here. The asset name follows the HOST, because
    // the check reports the links for the platform it runs on.
    const { out, err, sink } = io('0.6.1')
    expect(runUpgrade(['--check', '0.6.2', '--json'], sink)).toBe(0)
    expect(err).toEqual([])
    expect(out).toHaveLength(1)
    const asset = assetFor(detectTarget() as string) as string
    expect(JSON.parse(out[0] as string)).toEqual({
      decision: 'check',
      installed: '0.6.1',
      newest: '0.6.2',
      relation: 'patch',
      canSelfInstall: false,
      downloads: [`${DEFAULT_RELEASES_URL}/download/0.6.2/${asset}`, `${MIRROR_RELEASES_URL}/download/0.6.2/${asset}`],
    })
  })

  test('--json without --check or --auto is refused rather than silently ignored', () => {
    // The flag exists for the read-only report and the policy run; accepting it
    // beside an install would make a typo look like it worked.
    const { err, sink } = io()
    expect(runUpgrade(['0.6.2', '--json'], sink)).toBe(1)
    expect(err.join('\n')).toContain('--json requires --check or --auto')
  })

  test('--auto --json reports a refusal as a decision, offline', () => {
    // The startup relay branches on this line, so a deliberate stand-down has to be
    // distinguishable from "no release": the kill switch costs no network at all and
    // still answers.
    const { out, sink } = io('0.6.0')
    expect(runUpgrade(['--auto', '--json'], { ...sink, env: { QIALIKE_DISABLE_AUTOUPDATE: '1' } as NodeJS.ProcessEnv })).toBe(0)
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0] as string)).toEqual({
      decision: 'skip',
      reason: 'disabled',
      installed: '0.6.0',
      newest: null,
      relation: null,
      canSelfInstall: false,
      downloads: [DEFAULT_RELEASES_URL, MIRROR_RELEASES_URL],
    })
  })
})

describe('a newer release is announced in the shape this copy can act on', () => {
  test('a copy the updater can replace is told to run the command', () => {
    // Byte-for-byte the pre-existing notice: Linux behaviour must not move.
    expect(updateNotice({ installed: '0.6.0', version: '0.6.1', canSelfInstall: true, urls: ['https://x'] }))
      .toEqual([`qialike 0.6.1 is available (you have 0.6.0) — run 'qialike upgrade'`])
  })

  test('a copy it cannot replace gets the download links instead', () => {
    // This is the Windows notice (and the hand-placed-binary notice). Naming
    // `qialike upgrade` here would be a dead end: on Windows it refuses, and an
    // unmanaged install cannot replace itself either.
    const lines = updateNotice({
      installed: '0.6.1',
      version: '0.6.2',
      canSelfInstall: false,
      urls: ['https://github.com/qialike/qialike/releases/download/0.6.2/qialike-windows-x64.zip',
        'https://gitcode.com/qialike/qialike/releases/download/0.6.2/qialike-windows-x64.zip'],
    })
    expect(lines[0]).toBe('qialike 0.6.2 is available (you have 0.6.1) — download it and replace the file by hand:')
    expect(lines.slice(1).map((line) => line.trim())).toEqual([
      'https://github.com/qialike/qialike/releases/download/0.6.2/qialike-windows-x64.zip',
      'https://gitcode.com/qialike/qialike/releases/download/0.6.2/qialike-windows-x64.zip',
    ])
    expect(lines.join('\n')).not.toContain("run 'qialike upgrade'")
  })

  test('--check on Windows names the downloads and never the self-update command', () => {
    // Offline: the explicit version short-circuits release resolution, so this is
    // the read-only report plus the links the platform needs.
    const windows = io('0.6.1')
    expect(runUpgrade(['--check', '0.6.2'], { ...windows.sink, platform: 'win32' })).toBe(0)
    const report = windows.out.join('\n')
    expect(report).toContain('patch update available')
    // The links are built from the HOST's asset table: `platform: 'win32'` decides
    // detect-versus-install, it does not make this process a Windows one, so the
    // Windows FILENAME can only be asserted by a run on Windows. What the notice
    // looks like with Windows URLs is pinned byte-for-byte by the pure `updateNotice`
    // case above; here the assertion is about which host each line names.
    const asset = assetFor(detectTarget() as string) as string
    expect(report).toContain(`download   ${DEFAULT_RELEASES_URL}/download/0.6.2/${asset}`)
    expect(report).toContain(`           ${MIRROR_RELEASES_URL}/download/0.6.2/${asset}`)
    // The whole point of the fork: a copy that cannot install is never told to run
    // the command that would refuse.
    expect(report).not.toContain("run 'qialike upgrade'")
  })

  test('an explicit upgrade on Windows refuses and points at the download', () => {
    // No network either: the version is given, and the platform is refused before
    // anything else. Exit 1 because the user asked for something impossible.
    const windows = io('0.6.1')
    expect(runUpgrade(['0.6.2'], { ...windows.sink, platform: 'win32' })).toBe(1)
    const told = windows.err.join('\n')
    expect(told).toContain('Windows has no automatic update')
    const asset = assetFor(detectTarget() as string) as string
    expect(told).toContain(`${DEFAULT_RELEASES_URL}/download/0.6.2/${asset}`)
    expect(told).toContain(MIRROR_RELEASES_URL)
    // Nothing was reported as done.
    expect(windows.out).toEqual([])
  })

  /**
   * An npm install is the one Windows layout that updates in place: npm owns this
   * copy and needs no bash, so `qialike upgrade` runs `npm install -g` instead of
   * pointing at a release `.zip` the layout has nowhere to put. A hand-unpacked copy
   * on the same platform still gets the download links — that fork is the point.
   *
   * The runner is always stubbed here. Reaching the install path with the real runner
   * would run `npm install -g @qialike/cli@…` against this machine's global prefix.
   */
  const NPM_COPY = { [INSTALLED_VIA_ENV]: 'npm' } as NodeJS.ProcessEnv

  /** A runner that records the command instead of spawning it. */
  function stubRunner(
    status = 0,
    stderr = '',
    overrides: Record<string, { status: number; stdout?: string; stderr?: string }> = {},
  ) {
    const calls: { cmd: string; args: readonly string[] }[] = []
    const run: Runner = (cmd, args) => {
      calls.push({ cmd, args })
      const answer = overrides[`${cmd} ${args.join(' ')}`]
      if (answer !== undefined) return { status: answer.status, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
      return { status, stdout: '', stderr }
    }
    return { calls, run }
  }

  /** A throwaway home, so a staging marker never lands in the real `~/.dsh`. */
  function tempHome(): string {
    return mkdtempSync(join(tmpdir(), 'qialike-upgrade-home-'))
  }

  /**
   * The two `npm root` answers a staged install needs: the staging prefix and the
   * live one. Both are synthetic — no npm tree is built.
   */
  function stagedRoots(home: string) {
    const stage = join(home, '.dsh', 'npm-stage')
    return {
      [`npm root -g --prefix ${stage}`]: { status: 0, stdout: `${join(stage, 'lib', 'node_modules')}\n` },
      'npm root -g': { status: 0, stdout: `${join(home, 'live', 'node_modules')}\n` },
    }
  }


  test('an explicit upgrade on a Windows npm install stages, and says to restart', () => {
    // Windows cannot unlink the `.exe` running this command, and npm exits 0 anyway
    // after failing to (the half-update in the field report). So the install goes to
    // a staging prefix and the launcher applies it on the next start.
    const home = tempHome()
    const npm = io('0.6.1')
    const { calls, run } = stubRunner(0, '', stagedRoots(home))
    expect(runUpgrade(['0.6.2'], { ...npm.sink, platform: 'win32', env: NPM_COPY, run, home, exists: () => true })).toBe(0)
    expect(calls[0]?.cmd).toBe('npm')
    // The exact version the policy decided on, not a tag npm would re-resolve — and
    // into the staging prefix, never over the live payload.
    expect(calls[0]?.args).toEqual(['install', '-g', '--prefix', join(home, '.dsh', 'npm-stage'), '@qialike/cli@0.6.2'])
    // And the user is told the one thing that matters afterwards.
    expect(npm.out.join('\n')).toContain('restart to use it')
    expect(npm.err.join('\n')).not.toContain('replace the file by hand')
  })

  test('--check on an npm install names the install command too', () => {
    // The read-only answer was the other dead end: it ended at "update available"
    // with two `.zip` links an npm user has nowhere to unpack.
    const npm = io('0.6.1')
    expect(runUpgrade(['--check', '0.6.2'], { ...npm.sink, platform: 'win32', env: NPM_COPY })).toBe(0)
    const report = npm.out.join('\n')
    expect(report).toContain('patch update available')
    expect(report).toContain(`update    ${NPM_UPGRADE_COMMAND}`)
    expect(report).not.toContain('download   ')
  })

  test('the probe also answers from the executable path, with no env at all', () => {
    // Running the nested binary directly leaves the launcher's variable unset, so
    // the path is the only signal left — the same fallback `uninstall` relies on.
    const npm = io('0.6.1')
    const { calls, run } = stubRunner()
    const exe = join('C:', 'Users', 'u', 'AppData', 'Roaming', 'npm', 'node_modules', '@qialike', 'cli-win32-x64', 'qialike.exe')
    const home = tempHome()
    const staged = stubRunner(0, '', stagedRoots(home))
    expect(runUpgrade(['0.6.2'], { ...npm.sink, platform: 'win32', env: {}, execPath: exe, run: staged.run, home, exists: () => true })).toBe(0)
    // Recognised as an npm copy without the launcher's variable, so it takes the npm
    // route — which on Windows means the staged prefix, never the live payload.
    expect(staged.calls[0]?.args).toEqual(['install', '-g', '--prefix', join(home, '.dsh', 'npm-stage'), '@qialike/cli@0.6.2'])
  })

  test('an npm that refuses is reported, never swallowed', () => {
    // A locked payload or a read-only prefix must not look like success.
    const npm = io('0.6.1')
    const { run } = stubRunner(1, 'npm error code EPERM\nnpm error EPEM: operation not permitted')
    expect(runUpgrade(['0.6.2'], { ...npm.sink, platform: 'win32', env: NPM_COPY, run })).toBe(1)
    const told = npm.err.join('\n')
    expect(told).toContain('EPERM')
    expect(told).not.toContain('restart to use it')
  })

  test('a hand-unpacked copy keeps the download advice', () => {
    // Control: the fork must be driven by the probe, not by the platform. A zip
    // install under %USERPROFILE%\.dsh\bin is exactly who the links are for.
    const hand = io('0.6.1')
    const exe = join('C:', 'Users', 'u', '.dsh', 'bin', 'qialike.exe')
    expect(runUpgrade(['0.6.2'], { ...hand.sink, platform: 'win32', env: {}, execPath: exe })).toBe(1)
    const told = hand.err.join('\n')
    expect(told).toContain('replace the file by hand')
    expect(told).toContain(`${DEFAULT_RELEASES_URL}/download/0.6.2/`)
    expect(told).not.toContain(NPM_UPGRADE_COMMAND)
  })
})

/**
 * Case 4 of the source policy on the CLI-startup path — the shape the automatic check
 * runs on Linux and macOS, and the one the user asked for: when neither host answers,
 * the update STOPS and the installed version stays.
 *
 * A refused port is used rather than a fixture: it fails instantly (measured: curl
 * prints `000` and exits 7 in ~0 ms), so the case costs no waiting and needs no host.
 */
describe('nobody reachable: the update stops and the installed version stays', () => {
  const DEAD = { QIALIKE_INSTALL_BASE_URL: 'http://127.0.0.1:1/releases' } as NodeJS.ProcessEnv

  test('--auto stays silent and exits 0: there is nothing for the user to do', () => {
    // The startup check runs in the background of somebody's session. Reporting a
    // network outage there would be noise on every launch, and the installed copy is
    // working — so the human channel carries nothing at all, and the machine-readable
    // line still records which case it was.
    const { out, err, sink } = io('0.6.2')
    expect(runUpgrade(['--auto', '--json'], { ...sink, env: DEAD })).toBe(0)
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0] as string)).toEqual({
      decision: 'unknown',
      reason: 'no-source',
      installed: '0.6.2',
      newest: null,
      relation: null,
      canSelfInstall: false,
      downloads: ['http://127.0.0.1:1/releases'],
    })
    expect(err).toEqual([])

    // Without `--json` the run says NOTHING: no notice, no "automatic update failed",
    // and no hint of an install that never happened.
    const quiet = io('0.6.2')
    expect(runUpgrade(['--auto'], { ...quiet.sink, env: DEAD })).toBe(0)
    expect(quiet.out).toEqual([])
    expect(quiet.err).toEqual([])
  })

  test('--check names the case instead of blaming an unnamed network', () => {
    const { out, err, sink } = io('0.6.2')
    expect(runUpgrade(['--check'], { ...sink, env: DEAD })).toBe(1)
    const told = err.join('\n')
    expect(told).toContain('no release source is reachable — keeping the installed version')
    // Still actionable: a version the user names can be checked offline.
    expect(told).toContain('qialike upgrade --check <version>')
    expect(out).toEqual([])
  })
})
