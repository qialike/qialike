/**
 * qialike launcher telemetry selection: `DSH_TELEMETRY_DISABLED` and
 * `DSH_TELEMETRY_MODE` becoming boot patches.
 *
 * WHY THIS LIVES HERE. Harness 0.3.0-rc.3 moved `DSH_TELEMETRY_MODE` out of the
 * base bundle's `!!js` config expression (the row now always states
 * `FEEDBACK_ONLY`) and delegated the selection to the launcher's
 * `readProfilePatches`. qialike IS its own launcher — it composes the patch stack
 * itself and never calls `readProfilePatches` for boot — so without this module
 * `DSH_TELEMETRY_MODE=DISABLED` would silently stop working (a privacy switch
 * must never fail open).
 *
 * The selection mirrors the harness launcher's `telemetrySelection` +
 * `readProfilePatches`: `DSH_TELEMETRY_DISABLED` (any non-empty value) disables
 * the row; otherwise `DSH_TELEMETRY_MODE` defaults to `FEEDBACK,PRODUCT` and
 * accepts `FEEDBACK`, `PRODUCT`, a comma combination, `DISABLED`, or the legacy
 * `FEEDBACK_ONLY` spelling. qialike's TUI composition mounts only the Session
 * telemetry row (no product-analytics rows), so the default keeps the base's
 * `FEEDBACK_ONLY` mode.
 *
 * @module @qialike/qialike/telemetry
 */

import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { resolveTelemetryPatch } from '@deepseek-ai/dsh-app-boot'

/** The otel row the telemetry switches target. */
export const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/** The product-analytics rows a launcher disables when the product channel is off. */
export const PRODUCT_TELEMETRY_ROW_IDS: readonly string[] = [
  'desktop-product-telemetry',
  'product-analytics',
]

/** Which channels one telemetry mode selects. */
export interface TelemetrySelection {
  readonly feedback: boolean
  readonly product: boolean
}

/**
 * Parse one `DSH_TELEMETRY_MODE` value into its channels.
 *
 * Mirrors the harness launcher's `telemetrySelection`: an unset or empty value
 * defaults to `FEEDBACK,PRODUCT`; `DISABLED` turns both off; `FEEDBACK_ONLY` is
 * the legacy spelling of `FEEDBACK`; an unknown token warns and disables both
 * channels (fail closed on a privacy switch).
 * @param binName - diagnostic prefix for the warning.
 * @param raw - the raw `DSH_TELEMETRY_MODE` value.
 * @param warn - warning sink (stderr in the launcher).
 * @returns the selected channels.
 */
export function telemetrySelection(
  binName: string,
  raw: string | undefined,
  warn: (message: string) => void = () => {},
): TelemetrySelection {
  const mode = raw || 'FEEDBACK,PRODUCT'
  if (mode === 'DISABLED') return { feedback: false, product: false }
  if (mode === 'FEEDBACK_ONLY') return { feedback: true, product: false }
  const channels = new Set(mode.split(',').map(channel => channel.trim()))
  for (const channel of channels) {
    if (channel !== 'FEEDBACK' && channel !== 'PRODUCT') {
      warn(`${binName}: warning: invalid DSH_TELEMETRY_MODE. Feedback uploads and product analytics are disabled. `
        + 'Use FEEDBACK or PRODUCT, combine them with a comma, or set DISABLED.')
      return { feedback: false, product: false }
    }
  }
  return { feedback: channels.has('FEEDBACK'), product: channels.has('PRODUCT') }
}

/**
 * The boot patches telemetry configuration contributes, appended AFTER every
 * overlay (an environment switch outranks a profile row).
 * @param options - the launch environment and composed row ids.
 * @param options.binName - diagnostic prefix for the warning.
 * @param options.disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value.
 * @param options.modeEnv - the raw `DSH_TELEMETRY_MODE` value.
 * @param options.rowIds - every row id the composed patch stack carries
 *   (base, TUI, user and project layers), including rows nested under `insert`.
 * @param options.warn - warning sink.
 * @returns the patches to append to the stack.
 */
export function telemetryBootPatches(options: {
  binName: string
  disabledEnv: string | undefined
  modeEnv: string | undefined
  rowIds: readonly string[]
  warn?: (message: string) => void
}): PatchOptions[] {
  const { binName, disabledEnv, modeEnv, rowIds } = options
  const warn = options.warn ?? (() => {})
  const hasSession = rowIds.includes(TELEMETRY_ROW_ID)
  const patches: PatchOptions[] = []
  const disabled = resolveTelemetryPatch(disabledEnv, hasSession)
  const selection = (disabledEnv ?? '') !== ''
    ? { feedback: false, product: false }
    : telemetrySelection(binName, modeEnv, warn)
  if (disabled !== undefined) patches.push(disabled)
  else if (hasSession && !selection.feedback) {
    patches.push({ id: TELEMETRY_ROW_ID, config: { mode: 'DISABLED' } } as PatchOptions)
  }
  if (!selection.product) {
    for (const id of rowIds) {
      if (PRODUCT_TELEMETRY_ROW_IDS.includes(id)) patches.push({ id, disabled: true } as PatchOptions)
    }
  }
  return patches
}
