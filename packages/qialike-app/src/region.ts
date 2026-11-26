/**
 * Which model providers this machine may offer, from its REGION.
 *
 * WHY THIS EXISTS. qialike ships 46 provider templates and every one of them is
 * reachable from `/models` and "Add provider". In mainland China most of the
 * international gateways are unreachable or unbillable, so listing them is noise at
 * best and a dead end at worst: the user picks OpenAI, pastes a key, and every
 * request fails on the network. The mainland endpoints have the mirror-image problem
 * — most of the world cannot pay for them. So the directory is scoped to the
 * machine's region: a mainland machine sees mainland providers only, anywhere else
 * sees everything.
 *
 * HOW "REGION" IS DECIDED — and what it deliberately is NOT.
 * The signal is the SYSTEM LANGUAGE, reused verbatim from `site-url.ts`
 * (`systemLanguageIsSimplifiedChinese`): Simplified Chinese means mainland. This is a
 * user call (2026-11-23), and it is a choice between two imperfect signals:
 *   * language is what the person actually picked, and it needs no I/O — the same
 *     argument that made `site-url.ts` withdraw time-zone detection;
 *   * it is NOT location. An English-language system in Shanghai therefore gets the
 *     full list. That is accepted: such a user asked for English, and the escape
 *     hatch below is one environment variable away.
 * An IP geolocation lookup would be the accurate answer and is ruled out by this
 * repository's standing constraint that startup performs no network I/O
 * (`tests/startup-does-not-probe.test.ts` owns that property).
 *
 * WHAT COUNTS AS MAINLAND — ENDPOINT, NOT COMPANY. A user call, and the stricter of
 * the two readings: `alibaba` (dashscope-intl) and `alibaba-cn` (dashscope) are the
 * same company, but only the second one is served from inside the mainland, so only
 * the second one is offered there.
 *
 * THE TABLE IS EXPLICIT BECAUSE NO HOSTNAME RULE WORKS. Not merely because several
 * hosts carry no marker (`*.aliyuncs.com`, `api.stepfun.com`), but because a `.com`
 * heuristic gets the most important case BACKWARDS: Kimi Code's mainland endpoint is
 * `api.kimi.com` and its overseas one is `api.kimi.ai`. A rule keyed on the TLD would
 * have hidden the mainland endpoint from mainland users — the exact opposite of the
 * feature. Each entry therefore names its host and what was verified about it, and the
 * test pins the count so a re-classification cannot happen unnoticed.
 *
 * UNKNOWN ROUTES STAY VISIBLE. The table only ever HIDES rows that are known
 * templates. A user's own gateway (`qialike.json` → `llm.providers`, or a plugin's
 * row) has no entry and is therefore always offered, in either region — qialike
 * cannot know where it is served from, and guessing would break a working setup.
 *
 * @module @qialike/qialike-app/region
 */

import { runtimeLocale, systemLanguageIsSimplifiedChinese } from './site-url.ts'

/** A machine's provider region. `cn` means mainland China, `global` everything else. */
export type Region = 'cn' | 'global'

/** Environment override, mirroring `QIALIKE_SITE` / `QIALIKE_BEE`: one run, not
 *  persisted. Accepts `cn` / `china` / `mainland`, or `global` / `intl` / `world`. */
export const REGION_ENV = 'QIALIKE_REGION'

/**
 * Template routes whose ENDPOINT is served from mainland China.
 *
 * Each entry names the host it is keyed on, so a reviewer can check the claim without
 * reading the JSON. The international counterparts of the same companies
 * (`alibaba`, `moonshotai`, `zai`, `minimax`, `stepfun-ai`, `xiaomi`,
 * `xiaomi-token-plan-ams`, `xiaomi-token-plan-sgp`, `qwen-token-plan`,
 * `qwen-token-plan-individual`, `alibaba-coding-plan`, `minimax-coding-plan`,
 * `zai-paas`, `stepfun-ai-step-plan`, `qialike-bee`) are deliberately absent: same
 * supplier, endpoint outside the mainland.
 */
export const MAINLAND_ROUTES: ReadonlySet<string> = new Set([
  'alibaba-cn',                 // dashscope.aliyuncs.com
  'alibaba-coding-plan-cn',     // coding.dashscope.aliyuncs.com
  'minimax-cn',                 // api.minimaxi.com
  'minimax-cn-coding-plan',     // api.minimaxi.com
  'moonshotai-cn',              // api.moonshot.cn
  'qiniu-ai',                   // api.qnaigc.com (plugin: tui-china-gateways)
  'qwen-token-plan-cn',         // token-plan.cn-beijing.maas.aliyuncs.com
  'qialike-bee-cn',             // qialike.cn
  'siliconflow-cn',             // api.siliconflow.cn (plugin: tui-china-gateways)
  'stepfun',                    // api.stepfun.com
  'stepfun-step-plan',          // api.stepfun.com
  'volcengine',                 // ark.cn-beijing.volces.com
  'volcengine-coding-plan',     // ark.cn-beijing.volces.com
  'xiaomi-token-plan-cn',       // token-plan-cn.xiaomimimo.com
  'zai-coding-cn',              // open.bigmodel.cn
  'zai-paas-cn',                // open.bigmodel.cn

  // NOT marked by a `.cn` host, which is exactly why each needs its own line and a
  // source. Verified 2026-11-26 against the providers' own documentation.
  'ant-ling',                   // api.ant-ling.com — ONE endpoint, no intl twin; Ant
                                // Group, Alipay-bound, zh+en docs
  'kimi-coding',                // api.kimi.com — the MAINLAND Kimi Code endpoint. The
                                // split is kimi.com (China) vs kimi.ai (overseas), the
                                // opposite of what the `.com` heuristic assumed
  'xiaomi',                     // api.xiaomimimo.com — ONE pay-as-you-go host shared by
                                // both regions (¥ domestic / $ overseas pricing); only
                                // the Token Plan clusters are region-specific
])

/**
 * Decide this machine's region.
 *
 * Precedence: explicit override → system language → `global`.
 * @param env - environment to read (`QIALIKE_REGION`, then the locale variables).
 * @param intlLocale - the runtime's locale; defaults to {@link runtimeLocale}.
 * @returns `'cn'` for a mainland machine, `'global'` otherwise.
 */
export function resolveRegion(
  env: NodeJS.ProcessEnv = process.env,
  intlLocale: string | undefined = runtimeLocale(),
): Region {
  const explicit = (env[REGION_ENV] ?? '').trim().toLowerCase()
  if (explicit === 'cn' || explicit === 'china' || explicit === 'mainland') return 'cn'
  if (explicit === 'global' || explicit === 'intl' || explicit === 'world') return 'global'
  // Unrecognised values fall through to detection rather than pinning a region — the
  // same rule `site-url.ts` applies to an unparsable `QIALIKE_SITE`, and the safer
  // half: a typo must not silently scope the directory down to 14 rows.
  return systemLanguageIsSimplifiedChinese(env, intlLocale) ? 'cn' : 'global'
}

/** Memoised {@link resolveRegion}: the answer cannot change during a run, and the
 *  composition asks once per registration pass. */
let resolved: Region | undefined
export function region(): Region {
  resolved ??= resolveRegion()
  return resolved
}

/** The shipped template catalogue, as a set — the only routes that can be scoped. */
let catalogue: ReadonlySet<string> | undefined

/**
 * Record the routes this build ships as templates.
 *
 * Called once, from the composition, before {@link hiddenProviderRoutes}. Splitting it
 * out is what keeps the "unknown stays visible" rule honest: a route the catalogue
 * does not contain can never be hidden, however it got into the composition (a
 * plugin's row, a user's own gateway).
 * @param routes - every shipped template route.
 */
export function setTemplateCatalogue(routes: readonly string[]): void {
  catalogue = new Set(routes)
}

/**
 * Whether one template route may be offered in a region.
 *
 * Only meaningful for a route this build ships as a template; anything else is always
 * offered, because qialike cannot know where a third-party endpoint is served from
 * and hiding a working one would be worse than listing an unreachable one.
 * @param route - the provider route key.
 * @param current - the machine's region.
 * @returns `false` only for a sub-scoped catalogue row; unknown routes are `true`.
 */
export function providerOffered(route: string, current: Region): boolean {
  if (current === 'global') return true
  if (catalogue !== undefined && !catalogue.has(route)) return true
  return MAINLAND_ROUTES.has(route)
}

/**
 * The template routes to hide on this machine.
 *
 * Only rows from the shipped catalogue can be hidden; everything else is left alone.
 * The caller unions this into the composition's hidden set, which is what removes a
 * route from the adapter, the configurable directory, and `/models` at once.
 * @param templates - the shipped templates (never a merged list that includes plugin
 *   or user rows, or those would be scoped away too).
 * @param current - the machine's region; defaults to {@link region}.
 * @returns the routes to hide; empty on a non-mainland machine.
 */
export function hiddenProviderRoutes(
  templates: readonly { route: string }[],
  current: Region = region(),
): readonly string[] {
  if (current === 'global') return []
  setTemplateCatalogue(templates.map((template) => template.route))
  return templates
    .map((template) => template.route)
    .filter((route) => !providerOffered(route, current))
}

/**
 * The same question for ONE shipped route, without seeding the catalogue first.
 *
 * Used by the composition's dynamic path, where the template list grows as plugins
 * mount (the foreign aggregation gateways, OpenCode, the China gateways, Azure). Those
 * rows are shipped templates, not user configuration, so they are scoped like any
 * other — a mainland machine must not be offered OpenRouter or Groq merely because
 * they arrive through a plugin instead of the built-in JSON.
 * @param route - the provider route key.
 * @param current - the machine's region.
 * @returns whether the row may be offered.
 */
export function isMainlandRoute(route: string): boolean {
  return MAINLAND_ROUTES.has(route)
}
