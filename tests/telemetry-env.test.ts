/**
 * `DSH_TELEMETRY_MODE` / `DSH_TELEMETRY_DISABLED` stay effective in qialike's launcher.
 *
 * WHY THIS IS A TEST. Harness 0.3.0-rc.3 moved telemetry mode selection from the
 * base patch's `!!js` config expression into the launcher's `readProfilePatches`.
 * qialike composes its own patch stack and never calls that function for boot,
 * so the selection has to live here too — and a stale top-level `row.id` check
 * (the base layer is one `- insert:` group) silently made the switches inert.
 * These cases pin every documented mode and the legacy spelling against the
 * harness helper's own disable patch.
 *
 * Run with `bun test tests/telemetry-env.test.ts`.
 *
 * @module qialike/telemetry-env-test
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PRODUCT_TELEMETRY_ROW_IDS,
  TELEMETRY_ROW_ID,
  telemetryBootPatches,
  telemetrySelection,
} from '../apps/tui-bin/src/telemetry.ts'

const REPO = join(import.meta.dir, '..')
const BIN = readFileSync(join(REPO, 'apps', 'tui-bin', 'src', 'bin.ts'), 'utf8')
const HARNESS = process.env.DSH_HARNESS ?? join(REPO, '..', 'deepseek-harness')
const BASE_PATCH = join(HARNESS, 'packages', 'bundle', 'base', 'cordis.patch.yml')

const BASE_ROWS = [TELEMETRY_ROW_ID, 'system-prompt', 'agent-loop']

function patches(disabledEnv: string | undefined, modeEnv: string | undefined, rowIds: readonly string[] = BASE_ROWS, warns: string[] = []) {
  return telemetryBootPatches({
    binName: 'qialike',
    disabledEnv,
    modeEnv,
    rowIds,
    warn: (message) => { warns.push(message) },
  })
}

describe('telemetrySelection mirrors the harness launcher', () => {
  test('unset defaults to FEEDBACK,PRODUCT', () => {
    expect(telemetrySelection('qialike', undefined)).toEqual({ feedback: true, product: true })
    expect(telemetrySelection('qialike', '')).toEqual({ feedback: true, product: true })
  })

  test('DISABLED turns both channels off', () => {
    expect(telemetrySelection('qialike', 'DISABLED')).toEqual({ feedback: false, product: false })
  })

  test('FEEDBACK_ONLY is the legacy spelling of FEEDBACK', () => {
    expect(telemetrySelection('qialike', 'FEEDBACK_ONLY')).toEqual({ feedback: true, product: false })
    expect(telemetrySelection('qialike', 'FEEDBACK')).toEqual({ feedback: true, product: false })
    expect(telemetrySelection('qialike', 'PRODUCT')).toEqual({ feedback: false, product: true })
    expect(telemetrySelection('qialike', 'FEEDBACK,PRODUCT')).toEqual({ feedback: true, product: true })
    expect(telemetrySelection('qialike', ' PRODUCT , FEEDBACK ')).toEqual({ feedback: true, product: true })
  })

  test('an invalid mode warns and disables both channels', () => {
    const warns: string[] = []
    expect(telemetrySelection('qialike', 'FULL', (message) => { warns.push(message) }))
      .toEqual({ feedback: false, product: false })
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('invalid DSH_TELEMETRY_MODE')
  })
})

describe('telemetryBootPatches', () => {
  test('default leaves the base FEEDBACK_ONLY row alone (TUI mounts no product rows)', () => {
    expect(patches(undefined, undefined)).toEqual([])
  })

  test('DSH_TELEMETRY_DISABLED disables the session telemetry row and product rows', () => {
    const out = patches('1', undefined, [...BASE_ROWS, ...PRODUCT_TELEMETRY_ROW_IDS])
    expect(out).toContainEqual({ id: TELEMETRY_ROW_ID, disabled: true })
    expect(out).toContainEqual({ id: 'desktop-product-telemetry', disabled: true })
    expect(out).toContainEqual({ id: 'product-analytics', disabled: true })
    // Any non-empty value including '0' and 'false' opts out.
    expect(patches('0', undefined)).toEqual([{ id: TELEMETRY_ROW_ID, disabled: true }])
    expect(patches('false', undefined)).toEqual([{ id: TELEMETRY_ROW_ID, disabled: true }])
  })

  test('DSH_TELEMETRY_MODE=DISABLED sets the row mode to DISABLED', () => {
    expect(patches('', 'DISABLED')).toEqual([{ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } }])
    expect(patches(undefined, 'DISABLED')).toEqual([{ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } }])
  })

  test('PRODUCT disables feedback; FEEDBACK keeps session telemetry and disables product rows', () => {
    expect(patches(undefined, 'PRODUCT', [...BASE_ROWS, 'product-analytics']))
      .toEqual([{ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } }])
    expect(patches(undefined, 'FEEDBACK', [...BASE_ROWS, 'product-analytics']))
      .toEqual([{ id: 'product-analytics', disabled: true }])
    expect(patches(undefined, 'FEEDBACK_ONLY', [...BASE_ROWS, 'desktop-product-telemetry']))
      .toEqual([{ id: 'desktop-product-telemetry', disabled: true }])
  })

  test.skipIf(!existsSync(BASE_PATCH))('the session telemetry row is found even when nested in a base insert group', () => {
    // The real bug: `patches.some(row => row.id === …)` never saw rows nested
    // under `insert`, which made DSH_TELEMETRY_DISABLED inert.
    const nestedOnly = ['system-prompt']
    expect(patches('1', undefined, nestedOnly)).toEqual([])
    // bin.ts must derive row ids from the whole stack (layerRowIds walks insert).
    expect(BIN).toContain('rowIds: [...layerRowIds([patches])]')
    expect(BIN).toContain('telemetryBootPatches({')
    expect(BIN).toContain('modeEnv: process.env.DSH_TELEMETRY_MODE')
    expect(BIN).toContain('telemetryModeEnv: process.env.DSH_TELEMETRY_MODE')
    // The harness's own base patch carries the row the check targets.
    const base = readFileSync(BASE_PATCH, 'utf8')
    expect(base).toContain(`id: ${TELEMETRY_ROW_ID}`)
  })

  test('invalid DSH_TELEMETRY_MODE warns and fails closed', () => {
    const warns: string[] = []
    const out = patches('', 'BOGUS', [...BASE_ROWS, 'product-analytics'], warns)
    expect(out).toContainEqual({ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } })
    expect(out).toContainEqual({ id: 'product-analytics', disabled: true })
    expect(warns[0]).toContain('invalid DSH_TELEMETRY_MODE')
  })
})
