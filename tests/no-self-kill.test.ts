/**
 * The host self-kill guard (`apps/tui-bin/harness-patches/no-self-kill.mjs`).
 *
 * WHY THIS TEST EXISTS. On 2026-11-29 a qialike session ran
 * `Get-Process | Where-Object { $_.ProcessName -match 'qialike' } | Stop-Process
 * -Force` to release the file lock `package:win` reports as `EPERM: unlink …`.
 * `-match` is an unanchored regex, so it matched the `qialike.exe` running the
 * command; `Stop-Process -Force` is `TerminateProcess`, which runs no exit hook,
 * so the TUI vanished with no `qialike exited` line and never left the alternate
 * screen. The command was then replayed by every `--resume` of that session.
 *
 * The guard is a build-time patch, so the layers here are the same three the other
 * patch tests use:
 *
 *  ① the DECISION, as a pure function over a table of commands that must be
 *     refused and commands that must still work — including the documented
 *     desktop-app cleanup, which must NOT be refused;
 *  ② the EDIT, driven through `applyNoSelfKill` on the real harness text (both
 *     emitted shapes: tabs + inline `dshEnv`, spaces + bound `dshEnv`), so the
 *     anchors are checked against the file a build would edit;
 *  ③ the WIRING, as source guards — that `build.mjs` imports and calls the patch
 *     before the bundle step.
 *
 * Run with `bun test tests/no-self-kill.test.ts`.
 *
 * @module qialike/no-self-kill-test
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOST_IMAGE_ENV,
  HOST_PID_ENV,
  NO_SELF_KILL_MARKER,
  applyNoSelfKill,
  hostSelfKillGuardSource,
  hostSelfKillTarget,
  patchNoSelfKill,
} from '../apps/tui-bin/harness-patches/no-self-kill.mjs'

const REPO = join(import.meta.dir, '..')
const BUILD = readFileSync(join(REPO, 'apps', 'tui-bin', 'build.mjs'), 'utf8')
const FARM = join(REPO, 'apps', 'tui-bin', 'x')

/** The host this guard protects in these tests: image `qialike`, pids 4242 / 4000. */
const IMAGE = 'qialike'
const PIDS = [4242, 4000]

/** The exact command that killed two sessions on 2026-11-29. */
const FIELD_COMMAND = "cd 'E:\\qialike\\qialike-desktop'\n"
  + "Get-Process | Where-Object { $_.ProcessName -match 'qialike' } | Stop-Process -Force -ErrorAction SilentlyContinue\n"
  + "& corepack pnpm@11.28.5 run gates"

describe('the decision', () => {
  test('refuses the command that killed the host in the field', () => {
    expect(hostSelfKillTarget(FIELD_COMMAND, IMAGE, PIDS)).toBe('qialike')
  })

  test('refuses every way of naming the host by image', () => {
    const refused = [
      'taskkill /IM qialike.exe /F',
      'taskkill /IM qialike',
      'taskkill /PID 4242 /F',
      'taskkill /F /T /PID 4000',
      'Get-Process qialike | Stop-Process -Force',
      'Get-Process -Name qialike | Stop-Process',
      'Stop-Process -Name qialike -Force',
      "Get-Process | Where-Object { $_.Path -match 'qialike' } | Stop-Process",
      "Get-Process | Where-Object { $_.ProcessName -like '*qialike*' } | Stop-Process",
      'kill -9 4242',
      'kill 4242',
      'pkill qialike',
      'killall qialike',
    ]
    for (const command of refused) {
      expect([command, hostSelfKillTarget(command, IMAGE, PIDS) !== undefined]).toStrictEqual([command, true])
    }
  })

  test('still allows the documented desktop-app cleanup', () => {
    // These are the two commands the docs teach. They target the Electron desktop
    // app, whose image name is LONGER than the pattern — it cannot match `qialike`,
    // and refusing them would recreate the `EPERM` dead end the docs exist to solve.
    const allowed = [
      'Get-Process qialike-desktop | Stop-Process -Force',
      "Get-Process qialike-desktop -ErrorAction SilentlyContinue | Stop-Process -Force",
      'Get-Process qialike-desktop.exe | Stop-Process -Force',
      "Stop-Process -Name 'qialike-desktop' -Force",
      'taskkill /IM qialike-desktop.exe /F',
    ]
    for (const command of allowed) {
      expect([command, hostSelfKillTarget(command, IMAGE, PIDS)]).toStrictEqual([command, undefined])
    }
  })

  test('allows commands with no kill verb, even when they name the host', () => {
    const allowed = [
      "Get-Process | Where-Object { $_.ProcessName -match 'qialike' } | Select-Object Id,ProcessName",
      'Get-Process qialike',
      "cd 'E:\\qialike\\qialike-desktop'",
      'pnpm run gates',
      "rg 'qialike' docs",
      'git commit -m "kill the qialike bug in the guard"',
      'Write-Output "Stop-Process would kill qialike if pointed at it"',
    ]
    for (const command of allowed) {
      expect([command, hostSelfKillTarget(command, IMAGE, PIDS)]).toStrictEqual([command, undefined])
    }
  })

  test('is inert when the host image is empty or unknown', () => {
    expect(hostSelfKillTarget('Stop-Process -Name qialike', '', PIDS)).toBeUndefined()
    // A developer checkout runs as node/bun, which `qialike` cannot name — the
    // guard must not refuse a command that could not possibly hit the host.
    expect(hostSelfKillTarget("Get-Process | Where-Object { $_.ProcessName -match 'qialike' } | Stop-Process", 'node', [9])).toBeUndefined()
  })

  test('ignores a PID that is not the host', () => {
    expect(hostSelfKillTarget('taskkill /PID 14608 /F', IMAGE, PIDS)).toBeUndefined()
  })
})

describe('the injected source', () => {
  test('carries the marker, the decision and the env keys', () => {
    const source = hostSelfKillGuardSource()
    expect(source).toContain(NO_SELF_KILL_MARKER)
    expect(source).toContain('function qialikeHostSelfKillTarget(')
    expect(source).toContain('function qialikeRefuseHostSelfKill(')
    expect(source).toContain(HOST_PID_ENV)
    expect(source).toContain(HOST_IMAGE_ENV)
    expect(source).toContain('ToolArgsError')
  })

  test('inlines the SAME decision the tests above exercise', () => {
    // The shipped text comes from `hostSelfKillTarget.toString()`, so a change to
    // the decision cannot silently skip the table above.
    const inlined = hostSelfKillGuardSource()
      .split('function qialikeHostSelfKillTarget(')[1]
      .split('\n}\n')[0]
    for (const probe of ['-processname', '/im', 'killall', 'namesHost', 'wildcard']) {
      expect(inlined.toLowerCase()).toContain(probe.toLowerCase())
    }
  })

  test('the injected text still decides correctly once evaluated', () => {
    // Strongest guard available without a built binary: evaluate the exact source a
    // patched harness module receives, and drive the field command through it. This
    // is what would catch a runtime (Bun/esbuild) rewriting the inlined function.
    const factory = new Function(`${hostSelfKillGuardSource()}\nreturn { target: qialikeHostSelfKillTarget, env: qialikeHostIdentityEnv };`)
    const guard = factory() as {
      target: (command: string, image: string, pids: number[]) => string | undefined
      env: () => Record<string, string>
    }
    expect(guard.target(FIELD_COMMAND, IMAGE, PIDS)).toBe('qialike')
    expect(guard.target('Get-Process qialike-desktop | Stop-Process -Force', IMAGE, PIDS)).toBeUndefined()
    expect(guard.target('Get-Process qialike | Stop-Process -Force', IMAGE, PIDS)).toBe('qialike')
    // The host identity rides the same channel the executor spreads into the child.
    const env = guard.env()
    expect(Object.keys(env).sort()).toStrictEqual([HOST_IMAGE_ENV, HOST_PID_ENV].sort())
    expect(env[HOST_PID_ENV]).toBe(String(process.pid))
  })
})

/** Build a stand-in for one emitted harness module. */
function syntheticModule(shape) {
  const tab = shape === 'tabs'
  const unit = tab ? '\t' : '    '
  const lines = [
    'import { TOOL_ABORTED, ToolArgsError } from "@deepseek-ai/dsh-tools";',
    'function validatePwshArgs(args) {',
    `${unit}if (args.command.trim().length === 0) throw new ToolArgsError(["invalid command"]);`,
    '}',
    'const tool = {',
    `${unit}async execute(args, exec) {`,
    `${unit}${unit}validatePwshArgs(args);`,
  ]
  if (tab) {
    lines.push(`${unit}${unit}${unit}dshEnv: ctx.shellEnv.collect(exec),`)
  } else {
    lines.push(`${unit}${unit}const dshEnv = ctx.shellEnv.collect(exec);`)
  }
  lines.push(`${unit}${unit}return run(dshEnv);`, `${unit}}`, '};', 'export { tool };', '')
  return lines.join('\n')
}

describe('the edit', () => {
  for (const shape of ['tabs', 'spaces']) {
    test(`inserts the call after the validator and publishes the host identity (${shape})`, () => {
      const patched = applyNoSelfKill(syntheticModule(shape), 'Pwsh')
      // The guard must run BEFORE the command reaches the executor.
      const callAt = patched.indexOf('qialikeRefuseHostSelfKill(args.command);')
      const executorAt = patched.indexOf('return run(dshEnv);')
      expect(callAt).toBeGreaterThan(-1)
      expect(callAt).toBeLessThan(executorAt)
      // The call sits on the line after the validator, never inside the validator.
      expect(patched).toMatch(/validatePwshArgs\(args\);\n[\t ]+qialikeRefuseHostSelfKill\(args\.command\);/)
      // And the env channel now carries the host facts.
      expect(patched).toContain('...qialikeHostIdentityEnv()')
      expect(patched).toContain(NO_SELF_KILL_MARKER)
    })
  }

  test('a multi-line validator call keeps the guard outside its argument literal', () => {
    const source = syntheticModule('tabs').replace(
      `${'\t'}${'\t'}validatePwshArgs(args);`,
      `${'\t'}${'\t'}validatePwshArgs(args, {\n${'\t'}${'\t'}${'\t'}escalation: true,\n${'\t'}${'\t'}});`,
    )
    const patched = applyNoSelfKill(source, 'Pwsh')
    expect(patched).toMatch(/validatePwshArgs\(args, \{\n[\s\S]*?\}\);\n[\t ]+qialikeRefuseHostSelfKill\(args\.command\);/)
  })

  test('is idempotent', () => {
    const once = applyNoSelfKill(syntheticModule('tabs'), 'Pwsh')
    const twice = applyNoSelfKill(once, 'Pwsh')
    expect(twice).toBe(once)
    expect(once.split(NO_SELF_KILL_MARKER).length - 1).toBe(1)
  })

  test('keeps the export list last', () => {
    const patched = applyNoSelfKill(syntheticModule('tabs'), 'Pwsh')
    const lastCode = patched.trimEnd().split('\n').at(-1)
    expect(lastCode).toBe('export { tool };')
  })

  test('fails loudly when the execute anchor moved', () => {
    const source = syntheticModule('tabs').replace('async execute(args, exec) {', 'async run(args, exec) {')
    expect(() => applyNoSelfKill(source, 'Pwsh')).toThrow(/no `async execute\(args, exec\) \{` anchor/)
  })

  test('fails loudly when the validator call moved', () => {
    const source = syntheticModule('tabs').replace('validatePwshArgs(args);', 'checkArgs(args);')
    expect(() => applyNoSelfKill(source, 'Pwsh')).toThrow(/no `validatePwshArgs\(` call inside execute/)
  })

  test('fails loudly when the dshEnv channel moved', () => {
    const source = syntheticModule('tabs').replace('dshEnv: ctx.shellEnv.collect(exec),', 'dshEnv: {},')
    expect(() => applyNoSelfKill(source, 'Pwsh')).toThrow(/no `ctx\.shellEnv\.collect\(exec\)` anchor/)
  })
})

describe('the pristine harness shell modules', () => {
  const HARNESS = process.env.DSH_HARNESS ?? join(REPO, '..', 'deepseek-harness')
  const targets = [
    { file: join(HARNESS, 'packages', 'shell', 'tool-pwsh', 'lib', 'index.js'), tool: 'Pwsh' },
    { file: join(HARNESS, 'packages', 'shell', 'tool-pwsh', 'lib', 'types', 'index.js'), tool: 'Pwsh' },
    { file: join(HARNESS, 'packages', 'shell', 'tool-bash', 'lib', 'index.js'), tool: 'Bash' },
    { file: join(HARNESS, 'packages', 'shell', 'tool-bash', 'lib', 'types', 'index.js'), tool: 'Bash' },
  ]

  for (const { file, tool } of targets) {
    test(`the guard applies to the pristine ${file.replace(REPO, '.')}`, () => {
      if (!existsSync(file)) return // a clone without the sibling harness built: nothing to assert against
      const source = readFileSync(file, 'utf8')
      const patched = applyNoSelfKill(source, tool)
      expect(patched).toContain('qialikeRefuseHostSelfKill(args.command);')
      expect(patched).toContain(`${tool === 'Pwsh' ? 'validatePwshArgs' : 'validateBashArgs'}(args`)
      expect(patched).toContain(NO_SELF_KILL_MARKER)
      // 0.3.0-rc.5 made `description` optional at execution/replay; the guard
      // depends only on `command`, so it must still be inserted after the
      // multi-line validator call in the newly compiled shape.
      expect(patched).toMatch(/validate(?:Bash|Pwsh)Args\(args[\s\S]*?\);\n[\t ]+qialikeRefuseHostSelfKill\(args\.command\);/)
    })
  }
})

describe('the real harness modules', () => {
  // The farm is a build artifact: absent in a clone that never built, in which case
  // these guards skip rather than fail (they exist to catch an anchor moving).
  const targets = [
    { file: join(FARM, '-deepseek-ai-dsh-tool-pwsh', 'lib', 'index.js'), tool: 'Pwsh' },
    { file: join(FARM, '-deepseek-ai-dsh-tool-pwsh', 'lib', 'types', 'index.js'), tool: 'Pwsh' },
    { file: join(FARM, '-deepseek-ai-dsh-tool-bash', 'lib', 'index.js'), tool: 'Bash' },
    { file: join(FARM, '-deepseek-ai-dsh-tool-bash', 'lib', 'types', 'index.js'), tool: 'Bash' },
  ]

  for (const { file, tool } of targets) {
    test(`the anchors still exist in ${file.replace(REPO, '.')}`, () => {
      if (!existsSync(file)) return // no farm yet: nothing to assert against
      const source = readFileSync(file, 'utf8')
      const patched = applyNoSelfKill(source, tool)
      expect(patched).toContain('qialikeRefuseHostSelfKill(args.command);')
      expect(patched).toContain(`${tool === 'Pwsh' ? 'validatePwshArgs' : 'validateBashArgs'}(args`)
      expect(patched).toContain(NO_SELF_KILL_MARKER)
    })
  }

  test('patchNoSelfKill writes only the files it changed', () => {
    if (!existsSync(join(FARM, '-deepseek-ai-dsh-tool-pwsh', 'lib', 'index.js'))) return
    const root = mkdtempSync(join(tmpdir(), 'qialike-noselfkill-'))
    try {
      // Copy one package into a temp farm so the real one is never touched here.
      //
      // The baseline must be UNPATCHED: the real farm is a build artifact, so after
      // a build it already carries the marker and `applyNoSelfKill` would report no
      // change — which would make this assertion pass or fail on build state rather
      // than on the patch. `syntheticModule` is the same unpatched shape §② drives,
      // and the real farm's anchors are pinned by the four tests above.
      const relative = ['-deepseek-ai-dsh-tool-pwsh', 'lib', 'index.js']
      const destination = join(root, ...relative)
      mkdirSync(join(root, '-deepseek-ai-dsh-tool-pwsh', 'lib'), { recursive: true })
      writeFileSync(destination, syntheticModule('tabs'))
      const changed = patchNoSelfKill({ root, log: () => {} })
      expect(changed).toHaveLength(1)
      expect(changed[0].endsWith('-deepseek-ai-dsh-tool-pwsh/lib/index.js')).toBe(true)
      // A second run is a no-op.
      expect(patchNoSelfKill({ root, log: () => {} })).toStrictEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the build wiring', () => {
  test('build.mjs imports the patch', () => {
    expect(BUILD).toContain("import { patchNoSelfKill } from './harness-patches/no-self-kill.mjs'")
  })

  test('build.mjs applies it to the farm before the bundle step', () => {
    const call = BUILD.indexOf('patchNoSelfKill({ root:')
    // `bundle()` is the last thing the build does; the farm edits are all above it.
    const bundleAt = BUILD.lastIndexOf('bundle()')
    expect(call).toBeGreaterThan(-1)
    expect(bundleAt).toBeGreaterThan(-1)
    expect(call).toBeLessThan(bundleAt)
    expect(BUILD).toContain("patchNoSelfKill({ root: join(ROOT, 'apps/tui-bin/x'), log: console.log })")
  })
})
