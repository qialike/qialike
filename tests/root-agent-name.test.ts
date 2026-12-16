/**
 * The root agent's model-facing name is `qialike`, not upstream's `lead`.
 *
 * WHY THIS IS A TEST. The name reaches the model through a generated runtime
 * context (`subagent:identity`), `list_agents`, and `send_message` /
 * `interrupt_agent` addressing. A harness revision that moves one of the
 * literals would build a binary that silently calls itself `lead` again, and
 * nothing user-visible would fail — only the answer to "what's your name?".
 *
 * The layers are the same three the other patch tests use:
 *  ① the anchors match the pristine harness sources exactly once;
 *  ② applying the patch renames every root-name occurrence, is idempotent, and
 *     fails loudly on a moved anchor;
 *  ③ build.mjs imports and calls the patch before the bundle step.
 *
 * Run with `bun test tests/root-agent-name.test.ts`.
 *
 * @module qialike/root-agent-name-test
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  QIALIKE_ROOT_AGENT_NAME,
  patchRootAgentName,
  rootAgentNameEdits,
} from '../apps/tui-bin/harness-patches/root-agent-name.mjs'

const REPO = join(import.meta.dir, '..')
const HARNESS = process.env.DSH_HARNESS ?? join(REPO, '..', 'deepseek-harness')
const BUILD = readFileSync(join(REPO, 'apps', 'tui-bin', 'build.mjs'), 'utf8')
const FARM = join(REPO, 'apps', 'tui-bin', 'x')

/** Vendored file path → the pristine harness file it mirrors. */
const PRISTINE_FILES: Record<string, string> = {
  '-deepseek-ai-dsh-subagent/lib/index.js': 'packages/subagent/subagent/lib/index.js',
  '-deepseek-ai-dsh-subagent/lib/types/names.js': 'packages/subagent/subagent/lib/types/names.js',
  '-deepseek-ai-dsh-tool-subagent/lib/index.js': 'packages/subagent/tool-subagent/lib/index.js',
  '-deepseek-ai-dsh-tool-subagent/lib/types/index.js': 'packages/subagent/tool-subagent/lib/types/index.js',
  '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/index.js': 'packages/experimental/tool-subagent-oar/lib/index.js',
  '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/types/index.js': 'packages/experimental/tool-subagent-oar/lib/types/index.js',
  '-deepseek-ai-dsh-session-format-v3-to-v4/lib/index.js': 'packages/session/session-format-v3-to-v4/lib/index.js',
  '-deepseek-ai-dsh-session-format-v3-to-v4/lib/types/validation.js': 'packages/session/session-format-v3-to-v4/lib/types/validation.js',
}

const PRISTINE = Object.values(PRISTINE_FILES).every((relative) => existsSync(join(HARNESS, relative)))

/** Build a temp farm holding pristine copies, then run the patch over it. */
function patchedFarm(): { root: string; changed: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'qialike-root-name-'))
  for (const [vendored, source] of Object.entries(PRISTINE_FILES)) {
    const target = join(root, vendored)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(HARNESS, source), 'utf8'))
  }
  const changed = patchRootAgentName({ root, log: () => {} })
  return { root, changed }
}

describe('the root-agent-name anchors', () => {
  test.skipIf(!PRISTINE)('every pristine-harness anchor matches exactly once', () => {
    for (const { file, edits } of rootAgentNameEdits()) {
      const source = readFileSync(join(HARNESS, PRISTINE_FILES[file]!), 'utf8')
      for (const edit of edits) {
        expect(source.split(edit.anchor).length - 1, `${file}: ${edit.name} anchor`).toBe(1)
      }
    }
  })
})

describe('applying the root-agent-name patch', () => {
  test.skipIf(!PRISTINE)('renames the constant, the guard, resolution and model-facing descriptions', () => {
    const { root, changed } = patchedFarm()
    try {
      expect(changed).toHaveLength(Object.keys(PRISTINE_FILES).length)
      const subagent = readFileSync(join(root, '-deepseek-ai-dsh-subagent/lib/index.js'), 'utf8')
      expect(subagent).toContain(`const ROOT_AGENT_NAME = "${QIALIKE_ROOT_AGENT_NAME}";`)
      expect(subagent).toContain(`value !== "${QIALIKE_ROOT_AGENT_NAME}"`)
      expect(subagent).toContain(`name === "${QIALIKE_ROOT_AGENT_NAME}"`)
      expect(subagent).not.toContain('const ROOT_AGENT_NAME = "lead";')
      expect(subagent).not.toContain('value !== "lead"')
      expect(subagent).not.toContain('name === "lead"')
      expect(subagent).toContain('return { self: ROOT_AGENT_NAME };')

      const names = readFileSync(join(root, '-deepseek-ai-dsh-subagent/lib/types/names.js'), 'utf8')
      expect(names).toContain(`export const ROOT_AGENT_NAME = '${QIALIKE_ROOT_AGENT_NAME}';`)

      for (const relative of [
        '-deepseek-ai-dsh-tool-subagent/lib/index.js',
        '-deepseek-ai-dsh-tool-subagent/lib/types/index.js',
        '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/index.js',
        '-deepseek-ai-dsh-experimental-tool-subagent-oar/lib/types/index.js',
      ]) {
        const text = readFileSync(join(root, relative), 'utf8')
        expect(text, relative).toContain(`${QIALIKE_ROOT_AGENT_NAME} is reserved for the root agent`)
        expect(text, relative).not.toContain('lead is reserved for the root agent')
      }

      const validator = readFileSync(join(root, '-deepseek-ai-dsh-session-format-v3-to-v4/lib/index.js'), 'utf8')
      expect(validator).toContain(`value["name"] === "${QIALIKE_ROOT_AGENT_NAME}"`)
      const validatorTypes = readFileSync(join(root, '-deepseek-ai-dsh-session-format-v3-to-v4/lib/types/validation.js'), 'utf8')
      expect(validatorTypes).toContain(`value['name'] === '${QIALIKE_ROOT_AGENT_NAME}'`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(!PRISTINE)('a second run is a no-op and missing anchors fail loudly', () => {
    const { root } = patchedFarm()
    try {
      expect(patchRootAgentName({ root, log: () => {} })).toEqual([])
      const file = join(root, '-deepseek-ai-dsh-subagent/lib/index.js')
      writeFileSync(file, readFileSync(file, 'utf8').replace('const ROOT_AGENT_NAME = "qialike";', 'const ROOT_AGENT_NAME = "x";'))
      expect(() => patchRootAgentName({ root, log: () => {} })).toThrow(/anchor not found exactly once/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the build wiring and staged farm', () => {
  test('build.mjs imports the patch and calls it in the staging phase', () => {
    expect(BUILD).toContain("import { patchRootAgentName } from './harness-patches/root-agent-name.mjs'")
    const call = BUILD.indexOf('patchRootAgentName({ root:')
    const bundleAt = BUILD.lastIndexOf('bundle()')
    expect(call, 'the call exists').toBeGreaterThan(-1)
    expect(bundleAt, 'the bundle step exists').toBeGreaterThan(-1)
    expect(call, 'the call sits before the bundle step').toBeLessThan(bundleAt)
    expect(BUILD).toContain("patchRootAgentName({ root: join(ROOT, 'apps/tui-bin/x'), log: console.log })")
  })

  test.skipIf(!existsSync(join(FARM, '-deepseek-ai-dsh-subagent/lib/index.js')))('the staged farm carries the renamed identity', () => {
    const subagent = readFileSync(join(FARM, '-deepseek-ai-dsh-subagent/lib/index.js'), 'utf8')
    expect(subagent).toContain(`const ROOT_AGENT_NAME = "${QIALIKE_ROOT_AGENT_NAME}";`)
    expect(subagent).not.toContain('const ROOT_AGENT_NAME = "lead";')
    const identity = readFileSync(join(FARM, '-deepseek-ai-dsh-tool-subagent-control/lib/index.js'), 'utf8')
    // The identity context itself builds its text from ROOT_AGENT_NAME, so the
    // imported constant is what makes it say qialike.
    expect(identity).toContain('You are the root agent. Your name is')
    expect(identity).toContain('ROOT_AGENT_NAME')
  })
})
