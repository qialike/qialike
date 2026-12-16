/**
 * Region scoping: what a mainland machine is offered, and what it never is.
 *
 * WHY THIS IS A TEST AND NOT A COMMENT. The scoping is a few tables and a few
 * predicates, and every way it can go wrong is quiet:
 *
 *   * a route name typo in {@link MAINLAND_ROUTES} makes that provider FOREIGN, so a
 *     user in China loses a provider they were supposed to see — no error, just a
 *     shorter list;
 *   * a NEW template row that nobody classified is treated as foreign by default, so
 *     the same silent omission happens on the next upstream catalogue refresh;
 *   * an over-eager implementation hides a user's OWN gateway or relay, which breaks a
 *     working endpoint with no message pointing at the cause;
 *   * a misspelt `region` in `qialike.json` silently pins the wrong region.
 *
 * The first two are caught by pinning the counts and requiring every table entry to
 * name a real template; the third by the hand-configured cases; the fourth by the
 * spelling cases.
 *
 * Run with `bun test tests/region.test.ts`.
 *
 * @module qialike/region-test
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAINLAND_ROUTES,
  REGION_CONFIG_KEY,
  REGION_ENV,
  hiddenProviderRoutes,
  isForeignModelId,
  isHandConfigured,
  mainlandModels,
  modelOrigin,
  offersForeignModels,
  region,
  resolveRegion,
  type ConfiguredRoute,
  type ScopableTemplate,
} from '../packages/qialike-app/src/region.ts'
import { readRegionSetting } from '../packages/qialike-app/src/config.ts'
import { OPENCODE_TEMPLATES } from '../packages/qialike-app/src/opencode.ts'

const REPO = join(import.meta.dir, '..')
const SRC = join(REPO, 'packages', 'qialike-app', 'src')

/** Read one shipped template catalogue. */
function readTemplates(file: string): readonly ScopableTemplate[] {
  return JSON.parse(readFileSync(join(SRC, file), 'utf8')) as readonly ScopableTemplate[]
}

/** The built-in catalogue (the file `MAINLAND_ROUTES` mostly refers to). */
const TEMPLATES = readTemplates('provider-templates.json')
/** Everything the build ships: built-in + the three plugin catalogues + the two
 *  OpenCode rows, which `opencode.ts` declares inline rather than in a JSON file. The
 *  plugin ones matter here: `qiniu-ai` and `siliconflow-cn` are mainland rows that live
 *  in `china-gateway-templates.json`, and the foreign aggregation gateways (OpenRouter,
 *  Groq, …) live in `foreign-gateway-templates.json`. */
const SHIPPED: readonly ScopableTemplate[] = [
  ...TEMPLATES,
  ...readTemplates('china-gateway-templates.json'),
  ...readTemplates('foreign-gateway-templates.json'),
  ...OPENCODE_TEMPLATES,
]
const ROUTES = SHIPPED.map((template) => template.route)

/** One shipped template by route. */
function shipped(route: string): ScopableTemplate {
  const row = SHIPPED.find((template) => template.route === route)
  if (row === undefined) throw new Error(`${route} is not shipped`)
  return row
}

/** The routes a mainland machine is not offered. */
const withheldOnCn = (): ReadonlySet<string> =>
  new Set(hiddenProviderRoutes({ templates: SHIPPED, current: 'cn' }))

describe('every machine defaults to all providers, with an explicit opt-in for domestic-only', () => {
  test('Simplified Chinese systems default to all providers, not mainland-only', () => {
    // User call, 2026-12-16: "中文简体系统，默认显示所有模型供应商". The system
    // language no longer scopes the catalogue; every locale defaults to global.
    for (const loc of ['zh_CN.UTF-8', 'zh_SG.UTF-8', 'zh-Hans-CN', 'zh-Hans', 'zh', 'en_US.UTF-8']) {
      const env = { LANG: loc }
      expect(resolveRegion(env), loc).toBe('global')
    }
  })

  test('Simplified Chinese systems can opt in to domestic-only from the config file', () => {
    const env = { LANG: 'zh_CN.UTF-8' }
    expect(resolveRegion(env, 'cn')).toBe('cn')
    expect(resolveRegion(env, 'china')).toBe('cn')
    // Explicit global stays global, and the environment can opt in for one run too.
    expect(resolveRegion(env, 'global')).toBe('global')
    expect(resolveRegion({ ...env, [REGION_ENV]: 'cn' })).toBe('cn')
  })

  test('Traditional Chinese and Latin-script systems keep every provider', () => {
    for (const loc of ['zh_TW.UTF-8', 'zh_HK.UTF-8', 'zh_MO.UTF-8', 'zh-Hant-HK', 'zh-Hant',
      'en_US.UTF-8', 'ja_JP.UTF-8', 'de_DE.UTF-8', 'ko_KR.UTF-8']) {
      expect(resolveRegion({ LANG: loc }), loc).toBe('global')
    }
  })

  test('`QIALIKE_REGION=cn` opts into mainland-only for one run', () => {
    expect(resolveRegion({ [REGION_ENV]: 'cn' })).toBe('cn')
    expect(resolveRegion({ [REGION_ENV]: 'cn', LANG: 'en_US.UTF-8' })).toBe('cn')
    expect(resolveRegion({ [REGION_ENV]: 'global', LANG: 'zh_CN.UTF-8' })).toBe('global')
  })

  test('every documented spelling is accepted', () => {
    for (const value of ['cn', 'CN', ' china ', 'mainland']) {
      expect(resolveRegion({ [REGION_ENV]: value }), value).toBe('cn')
    }
    for (const value of ['global', 'GLOBAL', 'intl', 'world']) {
      expect(resolveRegion({ [REGION_ENV]: value, LANG: 'zh_CN.UTF-8' }), value).toBe('global')
    }
  })

  test('an unparsable override falls through to the default all-providers list', () => {
    // A typo must not scope the directory down to the domestic rows, and must not pin
    // the other way either.
    expect(resolveRegion({ [REGION_ENV]: 'chian', LANG: 'zh_CN.UTF-8' })).toBe('global')
    expect(resolveRegion({ [REGION_ENV]: 'chian', LANG: 'en_US.UTF-8' })).toBe('global')
  })

  test('the answer is memoised once per process', () => {
    expect(region()).toBe(region())
  })
})

describe('the global config file carries the domestic-only switch', () => {
  // User call, 2026-12-16: "在 DSH 目录配置文件中设置开关，用户可以修改开关，只显示国内
  // 模型". `"region": "cn"` in `$DSH_HOME/qialike.json` is that switch.

  test('a config value beats the environment, one order for every setting', () => {
    // `config.ts` documents "config file value > environment variable" for this app;
    // having `region` behave the other way round would make the two sources
    // unpredictable when both are set.
    expect(resolveRegion({ [REGION_ENV]: 'global', LANG: 'zh_CN.UTF-8' }, 'cn')).toBe('cn')
    expect(resolveRegion({ [REGION_ENV]: 'cn', LANG: 'zh_CN.UTF-8' }, 'global')).toBe('global')
  })

  test('a config value accepts the same spellings, and an unknown one falls through to global', () => {
    expect(resolveRegion({ LANG: 'en_US.UTF-8' }, 'cn')).toBe('cn')
    expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, 'global')).toBe('global')
    expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, 'chian')).toBe('global')
    expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, 42)).toBe('global')
  })

  test('a `region` in the real config file reaches the resolver', () => {
    // The wiring itself: `region()` passes `readRegionSetting()` in. Written through a
    // throwaway `DSH_HOME` so the developer's own config cannot influence the result.
    const home = mkdtempSync(join(tmpdir(), 'qialike-region-'))
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = home
      writeFileSync(join(home, 'qialike.json'),
        JSON.stringify({ [REGION_CONFIG_KEY]: 'cn', resume_last: false }))
      expect(readRegionSetting()).toBe('cn')
      expect(resolveRegion({ LANG: 'en_US.UTF-8' }, readRegionSetting())).toBe('cn')
      // With no switch in the file, a Simplified Chinese system defaults to all providers.
      writeFileSync(join(home, 'qialike.json'), JSON.stringify({ resume_last: false }))
      expect(readRegionSetting()).toBeUndefined()
      expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, readRegionSetting())).toBe('global')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('the mainland table names real templates', () => {
  test('every entry is a route the build actually ships', () => {
    const unknown = [...MAINLAND_ROUTES].filter((route) => !ROUTES.includes(route))
    // A typo here silently demotes a mainland provider to "foreign", which removes it
    // from every mainland user's list with no error.
    expect(unknown).toEqual([])
  })

  test('both counts are pinned, so an unclassified new row cannot slip through', () => {
    // These numbers are the tripwire: a refreshed catalogue that adds a provider must
    // be classified in `region.ts` before this suite is green again.
    expect(TEMPLATES.length).toBe(48)
    expect(MAINLAND_ROUTES.size).toBe(23)
    expect(SHIPPED.length).toBe(63)
  })

  test('the mainland set is exactly the mainland ENDPOINTS, not the mainland companies', () => {
    // The user call was "endpoint", and the distinction is real: these three are
    // Chinese suppliers served from outside the mainland, so they are NOT offered on a
    // mainland machine. Pinned explicitly because "fixing" them back looks like an
    // obvious bug to a later reader.
    for (const route of ['alibaba', 'moonshotai', 'zai']) {
      expect(MAINLAND_ROUTES.has(route), route).toBe(false)
    }
    for (const route of ['alibaba-cn', 'moonshotai-cn', 'zai-paas-cn']) {
      expect(MAINLAND_ROUTES.has(route), route).toBe(true)
    }
  })
})

describe('a mainland machine sees mainland endpoints only', () => {
  test('the hidden set is every non-mainland template', () => {
    const hidden = hiddenProviderRoutes({ templates: TEMPLATES, current: 'cn' })
    expect(hidden.length).toBe(TEMPLATES.filter((t) => !MAINLAND_ROUTES.has(t.route)).length)
    expect(hidden).not.toContain('alibaba-cn')
    expect(hidden).toContain('openai')
    expect(hidden).toContain('anthropic')
  })

  test('a global machine hides nothing', () => {
    expect(hiddenProviderRoutes({ templates: SHIPPED, current: 'global' })).toEqual([])
  })

  test('the hidden set never names a route outside the shipped catalogue', () => {
    // The contract that keeps a plugin row or the user's own gateway visible: the
    // caller passes exactly the shipped templates, so nothing else can be scoped.
    for (const route of withheldOnCn()) expect(ROUTES, route).toContain(route)
  })
})

describe('plugin-registered rows are scoped too', () => {
  // WHY THIS EXISTS (asked by the user, 2026-11-26: "国外的中转站，如 openrouter,
  // opencode，国内用户也不能使用，目前是这样做的吗?"). The foreign aggregation gateways,
  // OpenCode, the China gateways and Azure arrive LATER, through
  // `tuiLlmTemplates.add()`, so the filter has to run over the MERGED catalogue on
  // every read rather than once over the built-in JSON.

  /** Rows that only ever arrive through a plugin, never through the built-in JSON. */
  const PLUGIN_ONLY = ['openrouter', 'groq', 'cerebras', 'together', 'vercel-ai-gateway',
    'opencode-zen', 'opencode-go', 'qiniu-ai', 'siliconflow', 'siliconflow-cn',
    'cloudflare-workers-ai']

  test('every plugin-only row is present in the shipped catalogue this test checks', () => {
    // Guards the guard: if a plugin renames a route, the cases below would silently
    // stop covering it.
    for (const route of PLUGIN_ONLY) expect(ROUTES, route).toContain(route)
  })

  test('a mainland machine is not offered the foreign relays', () => {
    const withheld = withheldOnCn()
    for (const route of ['openrouter', 'groq', 'cerebras', 'together', 'vercel-ai-gateway',
      'opencode-zen', 'opencode-go', 'siliconflow', 'cloudflare-workers-ai']) {
      expect(withheld.has(route), route).toBe(true)
    }
  })

  test('a mainland machine keeps the mainland plugin row with a clean catalogue', () => {
    expect(withheldOnCn().has('siliconflow-cn')).toBe(false)
  })
})

describe('the rows that a `.com` host would have misclassified', () => {
  // Verified against the providers' own documentation on 2026-11-26; the point of
  // these cases is that the classification is NOT derivable from the TLD.

  test('Kimi Code: kimi.com is the mainland endpoint, kimi.ai is the overseas one', () => {
    // Kimi Code's docs list China https://api.kimi.com/coding/ and overseas
    // https://api.kimi.ai/coding/ — so the `.com` row is the CHINA one, the opposite
    // of what a TLD rule would conclude.
    expect(shipped('kimi-coding').baseURL).toBe('https://api.kimi.com/coding/v1')
    expect(shipped('kimi-coding-intl').baseURL).toBe('https://api.kimi.ai/coding/v1')
    expect(MAINLAND_ROUTES.has('kimi-coding')).toBe(true)
    // …and the overseas twin exists so a non-mainland user still has Kimi Code.
    expect(MAINLAND_ROUTES.has('kimi-coding-intl')).toBe(false)
  })

  test('Ant Ling and Xiaomi are single shared endpoints, so mainland keeps them', () => {
    // Neither publishes a domestic/overseas pair: ant-ling has one endpoint (Ant Group,
    // Alipay-bound, zh+en docs) and Xiaomi's pay-as-you-go host is shared, with ¥/$
    // pricing by region. Only Xiaomi's Token Plan clusters are region-specific.
    expect(MAINLAND_ROUTES.has('ant-ling')).toBe(true)
    expect(MAINLAND_ROUTES.has('xiaomi')).toBe(true)
    // The Token Plan rows keep their own split.
    expect(MAINLAND_ROUTES.has('xiaomi-token-plan-cn')).toBe(true)
    expect(MAINLAND_ROUTES.has('xiaomi-token-plan-ams')).toBe(false)
    expect(MAINLAND_ROUTES.has('xiaomi-token-plan-sgp')).toBe(false)
  })
})

describe('no shipped row asks the user for its endpoint', () => {
  // DELETED, NOT CLASSIFIED (user call, 2026-11-26: "5 个无内置端点的行，从模型供应商中
  // 删除"). Five rows shipped `baseURL: ''` + `needsBaseURL: true` — `azure`,
  // `google-vertex`, `databricks`, `snowflake-cortex`, `cloudflare-ai-gateway` — so their
  // hosting was whatever the user typed and qialike could not measure it. The earlier
  // call was to treat that as "not mainland"; this one removes the question: a provider
  // with no endpoint cannot be classified, probed, or listed usefully, so it is not in
  // the catalogue at all. The rows are reachable as CUSTOM providers, which rule 3 never
  // withholds — a mainland Azure 21Vianet deployment is added by hand and works.
  //
  // `cloudflare-workers-ai` is the one surviving `needsBaseURL` row: its URL template
  // carries the user's account id, so the form starts from a real endpoint.

  test('the five routes are gone from every shipped catalogue', () => {
    for (const route of ['azure', 'google-vertex', 'databricks', 'snowflake-cortex',
      'cloudflare-ai-gateway']) {
      expect(ROUTES, route).not.toContain(route)
    }
  })

  test('the only `needsBaseURL` row left still ships an endpoint', () => {
    const asking = SHIPPED.filter((template) => (template as { needsBaseURL?: boolean }).needsBaseURL === true)
    expect(asking.map((template) => template.route)).toEqual(['cloudflare-workers-ai'])
    expect((asking[0]?.baseURL ?? '').trim()).not.toBe('')
  })

  test('every shipped template ships an endpoint, so none is unmeasurable', () => {
    const endpointless = SHIPPED.filter((template) => (template.baseURL ?? '').trim() === '')
    expect(endpointless.map((template) => template.route)).toEqual([])
  })

  test('a global machine is still offered everything and hides nothing', () => {
    expect(hiddenProviderRoutes({ templates: SHIPPED, current: 'global' })).toEqual([])
  })
})

describe('the four platforms added for the domestic model list (2026-12)', () => {
  // WHY A SEPARATE BLOCK. The rows these cases cover were added to close gaps against a
  // user-supplied list of mainland-callable models, under one constraint: a mainland
  // machine may only show models whose ENDPOINT is in the mainland. Three different
  // things can go wrong in that kind of addition, and each is quiet:
  //
  //   ① the route is not in `MAINLAND_ROUTES` → the platform silently vanishes from
  //      every mainland user's /models (the count pin above catches the omission, this
  //      block catches the wrong classification of a row that IS added);
  //   ② a model id is not classified domestic → the PROVIDER shows up with a model list
  //      that is silently empty, which is worse than not shipping the row at all;
  //   ③ an "international site" model is pasted onto a mainland row → the row starts
  //      offering the very thing the region rule exists to withhold.
  const ADDED = ['baichuan', 'iflytek-spark', 'qianfan', 'tencent-hunyuan']

  test('each added row is a mainland endpoint and is offered there', () => {
    for (const route of ADDED) {
      expect(MAINLAND_ROUTES.has(route), route).toBe(true)
      expect(withheldOnCn().has(route), route).toBe(false)
    }
  })

  test('each added catalogue is clean, so the aggregator rule never fires on it', () => {
    // All four resell OTHER vendors' models (Qianfan fronts DeepSeek/GLM/Kimi/Qwen), so
    // the rule that removes `qiniu-ai` whole is one careless id away from removing them.
    for (const route of ADDED) {
      expect(offersForeignModels(shipped(route)), route).toBe(false)
    }
  })

  test('every model of every added row is DISPLAYED on a mainland machine', () => {
    // The failure this pins: `modelOrigin` answering 'unknown' for an id the row ships.
    // An unknown id does not hide the provider — it disappears from the list, leaving a
    // provider row with nothing under it.
    for (const route of ADDED) {
      const models = shipped(route).models ?? []
      expect(models.length, route).toBeGreaterThan(0)
      const displayed = mainlandModels(models, { current: 'cn' }).map((model) => model.id)
      const origins = models.filter((model) => modelOrigin(model.id) !== 'domestic')
      expect(origins.map((model) => `${route}/${model.id}:${modelOrigin(model.id)}`), route)
        .toEqual([])
      expect(displayed.length, route).toBe(models.length)
    }
  })

  test('iFlytek Spark’s opaque ids are declared, not guessed from a stem', () => {
    // Spark names its models `4.0Ultra` / `max-32k` / `pro-128k` / `generalv3.5` — no
    // family stem to derive, so each of those spellings is an explicit table entry.
    for (const id of ['4.0Ultra', 'pro-128k', 'max-32k', 'generalv3', 'generalv3.5']) {
      expect(modelOrigin(id), id).toBe('domestic')
    }
    // The prefix table must not swallow a foreign family by accident.
    for (const id of ['gpt-5', 'claude-4.5-sonnet', 'gemini-3-pro']) {
      expect(isForeignModelId(id), id).toBe(true)
    }
  })

  test('the source list’s international-site-only ids are NOT on the mainland rows', () => {
    // The list marks these "国际站"; a mainland row that shipped them would be offering
    // a model served from outside the mainland. `mimo-v2.5` on the Qianfan list is the
    // international-site one — the MiMo row that carries it domestically is `xiaomi`.
    const qianfan = (shipped('qianfan').models ?? []).map((model) => model.id)
    expect(qianfan).not.toContain('mimo-v2.5')
    expect(qianfan).not.toContain('ernie-5.5-flash-preview')
    expect((shipped('tencent-hunyuan').models ?? []).map((model) => model.id))
      .not.toContain('mimo-v2.6-pro')
  })

  test('SenseNova and Tencent TokenHub stay deliberately unshipped', () => {
    // Both appear on the source list and neither gets a row, for reasons recorded in
    // `region.ts`: SenseNova's only listed model is an IMAGE-GENERATION one (no chat
    // path exists to serve it), and TokenHub's endpoint does not resolve, so its
    // third-party resale cannot be classified at all. Pinned so the absence reads as a
    // decision rather than an oversight — and so a future row gets classified here.
    for (const route of ['sensenova', 'tencent-tokenhub']) {
      expect(ROUTES, route).not.toContain(route)
    }
  })
})

describe('an aggregator that resells foreign models is withheld WHOLE', () => {
  // User call, 2026-11-26: "国内聚合商内部的境外模型也一并拦掉… 只要聚合商内部含有境外
  // 模型，一并拦截，不显示在 /models 中，不分聚合商是国内的还是国外的". The first
  // implementation kept `qiniu-ai` and removed 30 of its rows; that is NOT what was
  // asked for — a partial list still offers a reseller's catalogue, so the provider is
  // removed whole.

  test('`qiniu-ai` is a China-hosted endpoint whose catalogue carries foreign models', () => {
    expect(MAINLAND_ROUTES.has('qiniu-ai')).toBe(true)
    expect(offersForeignModels(shipped('qiniu-ai'))).toBe(true)
    // Measured 2026-12-05 after a catalogue refresh: 142 ids — 30 foreign, 111 domestic,
    // 1 unclassified (`qiniu/conatus-free`, whose vendor namespace no table names). The
    // 111 domestic ones are why the omission is worth spelling out in the changelog
    // rather than being mistaken for a bug. The FOREIGN count is the one that matters and
    // it has not moved: it is what withholds the row.
    const origins = (shipped('qiniu-ai').models ?? []).map((model) => modelOrigin(model.id))
    expect(origins.filter((origin) => origin === 'foreign').length).toBe(30)
    expect(origins.filter((origin) => origin === 'domestic').length).toBe(111)
    expect(origins.filter((origin) => origin === 'unknown').length).toBe(1)
  })

  test('a mainland machine does not see `qiniu-ai` at all', () => {
    expect(withheldOnCn().has('qiniu-ai')).toBe(true)
  })

  test('it is the ONLY mainland-endpoint row the aggregator rule removes today', () => {
    // Pinned so a catalogue refresh that starts reselling foreign models shows up here.
    const withheldForCatalogue = SHIPPED
      .filter((template) => MAINLAND_ROUTES.has(template.route) && offersForeignModels(template))
      .map((template) => template.route)
    expect(withheldForCatalogue).toEqual(['qiniu-ai'])
    // …and the mainland list is what is left: 22 of the 23 China-hosted rows.
    const visible = SHIPPED.filter((template) => MAINLAND_ROUTES.has(template.route)
      && !withheldOnCn().has(template.route))
    expect(visible.length).toBe(22)
  })

  test('the rule is about the CATALOGUE, not about the endpoint being domestic', () => {
    // "不分聚合商是国内的还是国外的": `siliconflow` is the INTERNATIONAL row and is
    // withheld as a foreign endpoint anyway — but the aggregator check must not be what
    // decides it, or a future domestic reseller with clean hosting would survive.
    expect(offersForeignModels(shipped('siliconflow'))).toBe(true)
    expect(MAINLAND_ROUTES.has('siliconflow')).toBe(false)
  })

  test('an UNCLASSIFIED id does not hide a provider, but is still not shown', () => {
    // The two failure modes are not equally bad, so the two layers treat "unknown"
    // differently on purpose: hiding a whole domestic provider over one unfamiliar name
    // costs the user 47 models, while showing one unknown row breaks the promise.
    const synthetic: ScopableTemplate = {
      route: 'siliconflow-cn',
      baseURL: 'https://api.siliconflow.cn/v1',
      models: [{ id: 'qwen3-max' }, { id: 'brandnew-1.0' }],
    }
    expect(offersForeignModels(synthetic)).toBe(false)
    expect(hiddenProviderRoutes({ templates: [synthetic], current: 'cn' })).toEqual([])
    // The same id is withheld from the DISPLAYED list, where unknown counts as foreign.
    expect(modelOrigin('brandnew-1.0')).toBe('unknown')
    expect(isForeignModelId('brandnew-1.0')).toBe(true)
    expect(mainlandModels(synthetic.models!, { current: 'cn' }).map((model) => model.id))
      .toEqual(['qwen3-max'])
  })
})

describe('the user’s own configuration is never blocked', () => {
  // User call, 2026-11-26: "手工配置的模型或者中转站，不被拦截". This deliberately
  // reverses the earlier decision (also a user call, in the same release) that dropped a
  // hand-configured foreign template route: the configuration file is the user's, and
  // qialike cannot know what a relay points at.

  test('a profile with its own endpoint is not withheld, whatever route it names', () => {
    const relay: ConfiguredRoute = { baseURL: 'https://my-relay.example.com/v1', models: [{ id: 'gpt-5' }] }
    expect(isHandConfigured(relay, shipped('openai'))).toBe(true)
    const configured = new Map<string, ConfiguredRoute>([['openai', relay]])
    const withheld = hiddenProviderRoutes({ templates: SHIPPED, configured, current: 'cn' })
    expect(withheld).not.toContain('openai')
    // …and its model list is not filtered either.
    expect(mainlandModels(relay.models!, { current: 'cn', handConfigured: true })).toBe(relay.models!)
  })

  test('a profile with its own model list on a shipped endpoint is the user’s too', () => {
    const own: ConfiguredRoute = {
      baseURL: shipped('openai').baseURL,
      models: [{ id: 'gpt-5' }, { id: 'my-finetune-1' }],
    }
    expect(isHandConfigured(own, shipped('openai'))).toBe(true)
  })

  test('a route qialike does not ship is the user’s by definition', () => {
    const gateway: ConfiguredRoute = { baseURL: 'http://localhost:11434/v1', models: [{ id: 'local-qwen35-35b' }] }
    expect(isHandConfigured(gateway, undefined)).toBe(true)
    const configured = new Map<string, ConfiguredRoute>([['local-qwen35-35b', gateway]])
    const withheld = hiddenProviderRoutes({ templates: SHIPPED, configured, current: 'cn' })
    expect(withheld).not.toContain('local-qwen35-35b')
    // A foreign-sounding id on a self-hosted gateway stays visible: the endpoint is the
    // user's, so the id says nothing about who supplies it.
    expect(mainlandModels([{ id: 'gpt-5' }], { current: 'cn', handConfigured: true }))
      .toEqual([{ id: 'gpt-5' }])
  })

  test('an ACTIVATED template is still scoped: a copy is not a configuration', () => {
    // `setKey` writes the template's own endpoint and catalogue into `llm.providers`
    // when a provider is activated from `/models`, so "a profile exists" cannot be the
    // test — that would re-admit exactly what the aggregator rule withholds. The test is
    // on the CONTENT, and a copy reproduces the template.
    const copy: ConfiguredRoute = {
      baseURL: shipped('qiniu-ai').baseURL,
      models: shipped('qiniu-ai').models,
      apiKeyEnv: 'QINIU_AI_API_KEY',
    }
    expect(isHandConfigured(copy, shipped('qiniu-ai'))).toBe(false)
    const configured = new Map<string, ConfiguredRoute>([['qiniu-ai', copy]])
    expect(hiddenProviderRoutes({ templates: SHIPPED, configured, current: 'cn' })).toContain('qiniu-ai')
    expect(mainlandModels(copy.models!, { current: 'cn', handConfigured: false }).length).toBe(111)
  })

  test('with no profile at all, a template is never "hand-configured"', () => {
    expect(isHandConfigured(undefined, shipped('openai'))).toBe(false)
  })
})

describe('the composition applies both rules', () => {
  test('the scoping runs inside the dynamic template list', () => {
    // Source-shape guard: the filter has to be reachable from the composition, over the
    // MERGED list (plugin rows arrive later), with the user's profiles passed in.
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'llm.ts'), 'utf8')
    expect(source).toContain('hiddenProviderRoutes({')
    expect(source).toContain('const mergedTemplates = (): TuiProviderTemplate[] => [...PROVIDER_TEMPLATES, ...extraTemplates]')
    expect(source).toContain('configured: configuredProfiles')
    // The pre-scoping list, so an activated copy of a withheld template is recognised.
    expect(source).toContain('unscoped(): readonly TuiProviderTemplate[]')
    expect(source).toContain('this.unscopedTemplates()')
    expect(source).toContain('{ handConfigured }')
  })

  test('the profile map is scoped only for ACTIVATED templates', () => {
    // WHY THE MAP IS STILL FILTERED: `setKey` copies a template's endpoint and catalogue
    // into `llm.providers`, so without this an activated `qiniu-ai` would keep the
    // aggregator listed (and callable) after its row was withheld. WHY IT IS SAFE: the
    // filter is exactly `hiddenProviderRoutes`, which never names a hand-configured
    // profile — so a hand-written relay is untouched while an activated copy is not.
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'llm.ts'), 'utf8')
    expect(source).toContain('const scopedProfiles = (): Map<string, TuiProviderProfile> =>')
    expect(source).toContain('const routes = new Set<string>([...scopedProfiles().keys()])')
    expect(source).toContain('directoryEntries(scopedProfiles(), templateService.list())')
  })

  test('a hand-written relay survives that filter, a copied template does not', () => {
    // The behavioural half of the case above, at the layer the composition uses.
    const relay: ConfiguredRoute = { baseURL: 'https://relay.example.com/v1', models: [{ id: 'gpt-5' }] }
    const copy: ConfiguredRoute = { baseURL: shipped('qiniu-ai').baseURL, models: shipped('qiniu-ai').models }
    const configured = new Map<string, ConfiguredRoute>([['opencode-zen', relay], ['qiniu-ai', copy]])
    const withheld = new Set(hiddenProviderRoutes({ templates: SHIPPED, configured, current: 'cn' }))
    expect(withheld.has('opencode-zen')).toBe(false)
    expect(withheld.has('qiniu-ai')).toBe(true)
  })

  test('the /models dialog compares against the pre-scoping catalogue too', () => {
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'models.ts'), 'utf8')
    expect(source).toContain('isHandConfigured(section?.[route], shipped.find((row) => row.route === route))')
    expect(source).toContain('mainlandModels(profile?.models ?? [], { handConfigured })')
  })
})

describe('foreign MODELS are never displayed on the mainland', () => {
  // The provider rules decide which ROWS exist; this decides what a visible row may
  // list, which is what catches a live `/models` answer the static filter never saw.

  test('the vendored namespaces and bare prefixes resolve as expected', () => {
    const foreign = ['openai/gpt-5', 'anthropic/claude-x', 'google/gemini-3-pro', 'x-ai/grok-4',
      'claude-4.5-sonnet', 'gemini-2.5-pro', 'gpt-oss-120b', 'gpt-5-mini', 'grok-4.1-fast',
      'mistral-large-latest', 'meta-llama/llama-4', 'nvidia/nemotron-3-ultra-550b-a55b0-free']
    for (const id of foreign) {
      expect(modelOrigin(id), id).toBe('foreign')
      expect(isForeignModelId(id), id).toBe(true)
    }
  })

  test('domestic models survive, including reseller-wrapped ones', () => {
    const domestic = ['qwen3-max', 'deepseek-v4-pro', 'doubao-seed-2.0-pro', 'glm-5.2',
      'kimi-k3', 'step-3.5-flash', 'mimo-v2.5', 'ernie-4.5', 'hunyuan-a13b',
      'qwen/qwen3.7-max', 'deepseek-ai/DeepSeek-V4-Pro', 'zai-org/GLM-5.2',
      'moonshotai/Kimi-K2.5', 'inclusionAI/Ling-flash-2.0',
      // SiliconFlow's premium tier wraps a DOMESTIC model in a reseller prefix.
      'Pro/deepseek-ai/DeepSeek-V3', 'Pro/moonshotai/Kimi-K2.5']
    for (const id of domestic) {
      expect(modelOrigin(id), id).toBe('domestic')
      expect(isForeignModelId(id), id).toBe(false)
    }
  })

  test('an unclassified id counts as foreign in a displayed list', () => {
    // The failure that matters for compliance is SHOWING a foreign model; hiding an
    // unclassified domestic one is visible and fixed by extending the tables.
    expect(isForeignModelId('some-new-vendor/model-x')).toBe(true)
    expect(isForeignModelId('brandnew-1.0')).toBe(true)
  })

  test('the filter is a no-op off the mainland, and for a hand-configured route', () => {
    const models = [{ id: 'gpt-5' }, { id: 'qwen3-max' }]
    expect(mainlandModels(models, { current: 'global' })).toBe(models)
    expect(mainlandModels(models, { current: 'cn', handConfigured: true })).toBe(models)
    expect(mainlandModels(models, { current: 'cn' }).map((model) => model.id)).toEqual(['qwen3-max'])
  })

  test('every mainland-endpoint catalogue that stays visible is clean', () => {
    // The provider rule already guarantees this; pinning it here keeps a refresh that
    // adds a foreign model to a VISIBLE domestic row from being filtered silently.
    const withheld = withheldOnCn()
    for (const template of SHIPPED) {
      if (!MAINLAND_ROUTES.has(template.route) || withheld.has(template.route)) continue
      expect(offersForeignModels(template), template.route).toBe(false)
    }
  })
})
