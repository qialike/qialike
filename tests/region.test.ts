/**
 * Region scoping: a mainland machine is offered mainland endpoints only.
 *
 * WHY THIS IS A TEST AND NOT A COMMENT. The scoping itself is one `Set` and one call
 * at composition time, and every way it can go wrong is quiet:
 *
 *   * a route name typo in {@link MAINLAND_ROUTES} makes that provider FOREIGN, so a
 *     user in China loses a provider they were supposed to see — no error, just a
 *     shorter list;
 *   * a NEW template row that nobody classified is treated as foreign by default, so
 *     the same silent omission happens on the next upstream catalogue refresh;
 *   * an over-eager implementation scopes away a user's OWN gateway, which breaks a
 *     working endpoint with no message pointing at the cause.
 *
 * The first two are caught by pinning both counts and requiring every table entry to
 * name a real template; the third by asserting unknown routes survive.
 *
 * Run with `bun test tests/region.test.ts`.
 *
 * @module qialike/region-test
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAINLAND_ROUTES,
  REGION_ENV,
  hiddenProviderRoutes,
  isForeignModelId,
  mainlandModels,
  providerOffered,
  region,
  resolveRegion,
} from '../packages/qialike-app/src/region.ts'
import { OPENCODE_TEMPLATES } from '../packages/qialike-app/src/opencode.ts'

const REPO = join(import.meta.dir, '..')
const SRC = join(REPO, 'packages', 'qialike-app', 'src')

/** Every template JSON the build ships. The plugin ones matter here: `qiniu-ai` and
 *  `siliconflow-cn` are mainland rows that live in `china-gateway-templates.json`, and
 *  the foreign aggregation gateways (OpenRouter, Groq, …) live in
 *  `foreign-gateway-templates.json`. Checking only the built-in catalogue would let a
 *  mainland entry name a route nothing ships, and would miss the plugin rows entirely. */
function readTemplates(file: string): readonly { route: string }[] {
  return JSON.parse(readFileSync(join(SRC, file), 'utf8')) as readonly { route: string }[]
}

/** The built-in catalogue (the file `MAINLAND_ROUTES` mostly refers to). */
const TEMPLATES = readTemplates('provider-templates.json')
/** Everything the build ships: built-in + the four plugin catalogues + the two
 *  OpenCode rows, which `opencode.ts` declares inline rather than in a JSON file. */
const SHIPPED: readonly { route: string }[] = [
  ...TEMPLATES,
  ...readTemplates('china-gateway-templates.json'),
  ...readTemplates('foreign-gateway-templates.json'),
  ...readTemplates('azure-templates.json'),
  ...OPENCODE_TEMPLATES.map((template) => ({ route: template.route })),
]
const ROUTES = SHIPPED.map((template) => template.route)

/** An env with no locale at all, so detection has nothing to read. */
const NO_LOCALE: NodeJS.ProcessEnv = {}

describe('the region comes from the system language, with an explicit override first', () => {
  test('Simplified Chinese means mainland', () => {
    expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, 'en-US')).toBe('cn')
  })

  test('a non-Simplified-Chinese language means global', () => {
    expect(resolveRegion({ LANG: 'en_US.UTF-8' }, 'en-US')).toBe('global')
    expect(resolveRegion({ LANG: 'ja_JP.UTF-8' }, 'en-US')).toBe('global')
    // Traditional Chinese does NOT count (user call, 2026-11-26: "简体中文才算国内"),
    // so those systems see every provider. Pinned in the suite below.
    expect(resolveRegion({ LANG: 'zh_TW.UTF-8' }, 'en-US')).toBe('global')
  })

  test('the override wins over the language, in both directions', () => {
    // The escape hatch is the point: a misclassified machine must be recoverable
    // without editing the system locale.
    expect(resolveRegion({ [REGION_ENV]: 'global', LANG: 'zh_CN.UTF-8' })).toBe('global')
    expect(resolveRegion({ [REGION_ENV]: 'cn', LANG: 'en_US.UTF-8' })).toBe('cn')
  })

  test('every documented spelling of the override is accepted', () => {
    for (const value of ['cn', 'CN', ' china ', 'mainland']) {
      expect(resolveRegion({ [REGION_ENV]: value, LANG: 'en_US.UTF-8' }), value).toBe('cn')
    }
    for (const value of ['global', 'GLOBAL', 'intl', 'world']) {
      expect(resolveRegion({ [REGION_ENV]: value, LANG: 'zh_CN.UTF-8' }), value).toBe('global')
    }
  })

  test('an unparsable override falls through to detection instead of pinning', () => {
    // A typo must not scope the directory down to 14 rows; it must not pin the other
    // way either. `QIALIKE_SITE` sets the same precedent.
    expect(resolveRegion({ [REGION_ENV]: 'chian', LANG: 'zh_CN.UTF-8' })).toBe('cn')
    expect(resolveRegion({ [REGION_ENV]: 'chian', LANG: 'en_US.UTF-8' })).toBe('global')
  })

  test('the answer is memoised once per process', () => {
    expect(region()).toBe(region())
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
    expect(TEMPLATES.length).toBe(47)
    expect(MAINLAND_ROUTES.size).toBe(19)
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
    const hidden = hiddenProviderRoutes(TEMPLATES, 'cn')
    expect(hidden.length).toBe(TEMPLATES.filter((t) => !MAINLAND_ROUTES.has(t.route)).length)
    expect(hidden).not.toContain('alibaba-cn')
    expect(hidden).toContain('openai')
    expect(hidden).toContain('anthropic')
  })

  test('a global machine hides nothing', () => {
    expect(hiddenProviderRoutes(TEMPLATES, 'global')).toEqual([])
  })

  test('the hidden set never names a route outside the shipped catalogue', () => {
    // The contract that keeps a plugin row or the user's own gateway visible: the
    // caller passes exactly the shipped templates, so nothing else can be scoped.
    const hidden = hiddenProviderRoutes(TEMPLATES, 'cn')
    for (const route of hidden) expect(ROUTES, route).toContain(route)
  })

  test('a route outside the catalogue is offered even on a mainland machine', () => {
    // A plugin's row or a user's own gateway: qialike cannot know where it is served
    // from, and hiding a working endpoint would be the worse failure.
    hiddenProviderRoutes(TEMPLATES, 'cn')
    expect(providerOffered('my-company-gateway', 'cn')).toBe(true)
  })

  test('providerOffered keeps the mainland rows on a mainland machine', () => {
    for (const route of MAINLAND_ROUTES) expect(providerOffered(route, 'cn'), route).toBe(true)
    expect(providerOffered('openai', 'cn')).toBe(false)
    expect(providerOffered('openai', 'global')).toBe(true)
  })
})

describe('the composition applies the scoping', () => {
  test('the hidden set is seeded from the shipped templates', () => {
    // Source-shape guard: the filter has to be reachable from the composition, and it
    // has to be given the real template list — passing anything else would classify
    // rows the build does not ship.
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'llm.ts'), 'utf8')
    // The MERGED list, not the built-in JSON alone: plugin rows arrive later and must
    // be scoped too (see the plugin-row case below).
    expect(source).toContain('hiddenProviderRoutes(all)')
    expect(source).toContain('const all = [...PROVIDER_TEMPLATES, ...extraTemplates]')
  })
})

// Keep the locale-free env referenced: `resolveRegion` is called with real envs above,
// and this documents that an empty env is legal input rather than an oversight.
test('an env with no locale set is legal input', () => {
  expect(['cn', 'global']).toContain(resolveRegion(NO_LOCALE, 'en-US'))
})

describe('plugin-registered rows are scoped too', () => {
  // WHY THIS EXISTS (asked by the user, 2026-11-26: "国外的中转站，如 openrouter,
  // opencode，国内用户也不能使用，目前是这样做的吗?"). The first implementation filtered
  // only `PROVIDER_TEMPLATES` — the built-in JSON — and seeded that once at apply time.
  // The foreign aggregation gateways, OpenCode, the China gateways and Azure arrive
  // LATER, through `tuiLlmTemplates.add()`, so a mainland machine was still offered
  // OpenRouter, Groq, Cerebras and friends. The filter now runs inside the dynamic
  // `list()` over the MERGED catalogue, and this case is what holds it there.

  /** Rows that only ever arrive through a plugin, never through the built-in JSON. */
  const PLUGIN_ONLY = ['openrouter', 'groq', 'cerebras', 'together', 'vercel-ai-gateway',
    'opencode-zen', 'opencode-go', 'qiniu-ai', 'siliconflow', 'siliconflow-cn', 'azure']

  test('every plugin-only row is present in the shipped catalogue this test checks', () => {
    // Guards the guard: if a plugin renames a route, the cases below would silently
    // stop covering it.
    for (const route of PLUGIN_ONLY) expect(ROUTES, route).toContain(route)
  })

  test('a mainland machine is not offered the foreign relays', () => {
    const hidden = hiddenProviderRoutes(SHIPPED, 'cn')
    for (const route of ['openrouter', 'groq', 'cerebras', 'together', 'vercel-ai-gateway',
      'opencode-zen', 'opencode-go', 'siliconflow', 'azure']) {
      expect(hidden, route).toContain(route)
    }
  })

  test('a mainland machine keeps the mainland plugin rows', () => {
    const hidden = hiddenProviderRoutes(SHIPPED, 'cn')
    for (const route of ['qiniu-ai', 'siliconflow-cn']) expect(hidden, route).not.toContain(route)
  })

  test('a global machine is still offered the foreign relays', () => {
    expect(hiddenProviderRoutes(SHIPPED, 'global')).toEqual([])
  })
})

describe('the rows that a `.com` host would have misclassified', () => {
  // Verified against the providers' own documentation on 2026-11-26; the point of
  // these cases is that the classification is NOT derivable from the TLD.

  test('Kimi Code: kimi.com is the mainland endpoint, kimi.ai is the overseas one', () => {
    // Kimi Code's docs list China https://api.kimi.com/coding/ and overseas
    // https://api.kimi.ai/coding/ — so the `.com` row is the CHINA one, the opposite
    // of what a TLD rule would conclude.
    const mainland = TEMPLATES.find((t) => t.route === 'kimi-coding')
    const intl = TEMPLATES.find((t) => t.route === 'kimi-coding-intl')
    expect((mainland as { baseURL?: string }).baseURL).toBe('https://api.kimi.com/coding/v1')
    expect((intl as { baseURL?: string }).baseURL).toBe('https://api.kimi.ai/coding/v1')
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

describe('a user profile that points at a foreign template is withheld too', () => {
  // User call, 2026-11-26: an explicit `opencode-zen` in `qialike.json` is still a
  // foreign relay, and on a mainland machine that endpoint does not work — so it must
  // not stay usable merely because it was configured by hand. The self-hosted case is
  // the reason this is keyed on the SHIPPED template list rather than on "is it in the
  // profile map": `local-qwen35-*` style gateways and any route qialike does not
  // recognise must survive.

  test('the withheld set is exactly the shipped foreign templates', () => {
    const withheld = new Set(hiddenProviderRoutes(SHIPPED, 'cn'))
    // A hand-configured foreign relay is in it…
    expect(withheld.has('opencode-zen')).toBe(true)
    expect(withheld.has('openrouter')).toBe(true)
    // …and a self-hosted route qialike does not ship is not, even though a user may
    // well have it configured.
    expect(withheld.has('local-qwen35-35b')).toBe(false)
    // The built-in DeepSeek route is not a template either, so it is never withheld.
    expect(withheld.has('deepseek-official')).toBe(false)
  })

  test('the composition scopes the profile map, not just the template list', () => {
    // Source-shape guard for the wiring: the adapter routes and the configurable
    // directory must both read the scoped map — leaving either on the raw `profiles()`
    // would keep a hand-configured foreign relay usable.
    const source = readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'llm.ts'), 'utf8')
    expect(source).toContain('const scopedProfiles = (): Map<string, TuiProviderProfile> =>')
    expect(source).toContain('const routes = new Set<string>([...scopedProfiles().keys()])')
    expect(source).toContain('directoryEntries(scopedProfiles(), templateService.list())')
  })
})

describe('rows with a user-supplied endpoint are withheld from the mainland', () => {
  // DECISION (user call, 2026-11-26): keep them blocked. Five shipped rows carry no
  // endpoint at all — `needsBaseURL: true`, the user supplies the base URL — so their
  // hosting is whatever that user types, and qialike cannot measure it. The call is to
  // treat "unknown hosting" as "not mainland" rather than to pass them through.
  //
  // THE COST IS REAL AND NAMED HERE SO NOBODY "FIXES" THIS BY ACCIDENT: a mainland user
  // who has an Azure 21Vianet (Azure China) deployment cannot use the `azure` row at
  // all, because it is withheld with its global siblings. Passing these five through
  // would restore that case at the price of showing five foreign clouds in a mainland
  // directory; the user weighed that and chose the stricter side.
  //
  // Verified with `scripts/release/verify-provider-region.py`, which reports these as
  // "needsBaseURL / unmeasurable" instead of classifying them — the table is a list of
  // measurements, and these have nothing to measure.

  /** The five rows that ship `needsBaseURL: true` and no endpoint. */
  const NO_ENDPOINT = ['azure', 'cloudflare-ai-gateway', 'databricks', 'google-vertex', 'snowflake-cortex']

  test('all five are shipped templates with an empty baseURL', () => {
    for (const route of NO_ENDPOINT) {
      const row = [...TEMPLATES, ...readTemplates('azure-templates.json'),
        ...readTemplates('foreign-gateway-templates.json')]
        .find((template) => template.route === route) as { baseURL?: string; needsBaseURL?: boolean } | undefined
      expect(row, `${route} should be shipped`).toBeDefined()
      expect(row?.baseURL ?? '', `${route} should ship no endpoint`).toBe('')
      expect(row?.needsBaseURL, `${route} should be a needsBaseURL row`).toBe(true)
    }
  })

  test('a mainland machine does not get them, and a global machine does', () => {
    const withheld = new Set(hiddenProviderRoutes(SHIPPED, 'cn'))
    for (const route of NO_ENDPOINT) expect(withheld.has(route), route).toBe(true)
    expect(hiddenProviderRoutes(SHIPPED, 'global')).toEqual([])
  })
})

describe('only Simplified Chinese counts as mainland', () => {
  // User call, 2026-11-26: "简体中文才算国内". An earlier revision of this work counted
  // ANY Chinese (zh_TW / zh_HK too); the user narrowed it back, and this suite is what
  // keeps the narrow reading from drifting. The predicate is the same one `site-url.ts`
  // uses for site selection, so the two questions now share one answer.

  test('Simplified Chinese is mainland', () => {
    for (const loc of ['zh_CN.UTF-8', 'zh_SG.UTF-8', 'zh-Hans-CN', 'zh-Hans']) {
      expect(resolveRegion({ LANG: loc }), loc).toBe('cn')
    }
  })

  test('a bare zh is mainland, because that is what an unqualified zh means', () => {
    expect(resolveRegion({ LANG: 'zh' })).toBe('cn')
    expect(resolveRegion({ LANGUAGE: 'zh_CN:zh:en' })).toBe('cn')
  })

  test('Traditional Chinese is NOT mainland', () => {
    // The decision under test: these users get the full provider list and every model.
    for (const loc of ['zh_TW.UTF-8', 'zh_HK.UTF-8', 'zh_MO.UTF-8', 'zh-Hant-HK', 'zh-Hant']) {
      expect(resolveRegion({ LANG: loc }), loc).toBe('global')
    }
  })

  test('a Latin-script language is not mainland', () => {
    for (const loc of ['en_US.UTF-8', 'ja_JP.UTF-8', 'de_DE.UTF-8', 'ko_KR.UTF-8']) {
      expect(resolveRegion({ LANG: loc }), loc).toBe('global')
    }
  })
})

describe('foreign MODELS are withheld inside domestic providers', () => {
  // Provider-level scoping is not enough: `qiniu-ai` resells foreign models, so a
  // mainland list built from providers alone would still offer Claude and Gemini.

  test('the vendored namespaces and bare prefixes resolve as expected', () => {
    const foreign = ['openai/gpt-5', 'anthropic/claude-x', 'google/gemini-3-pro', 'x-ai/grok-4',
      'claude-4.5-sonnet', 'gemini-2.5-pro', 'gpt-oss-120b', 'gpt-5-mini', 'grok-4.1-fast',
      'mistral-large-latest', 'meta-llama/llama-4', 'nvidia/nemotron-3-ultra-550b-a55b0-free']
    for (const id of foreign) expect(isForeignModelId(id), id).toBe(true)
  })

  test('domestic models survive, including reseller-wrapped ones', () => {
    const domestic = ['qwen3-max', 'deepseek-v4-pro', 'doubao-seed-2.0-pro', 'glm-5.2',
      'kimi-k3', 'step-3.5-flash', 'mimo-v2.5', 'ernie-4.5', 'hunyuan-a13b',
      'qwen/qwen3.7-max', 'deepseek-ai/DeepSeek-V4-Pro', 'zai-org/GLM-5.2',
      'moonshotai/Kimi-K2.5', 'inclusionAI/Ling-flash-2.0',
      // SiliconFlow's premium tier wraps a DOMESTIC model in a reseller prefix.
      'Pro/deepseek-ai/DeepSeek-V3', 'Pro/moonshotai/Kimi-K2.5']
    for (const id of domestic) expect(isForeignModelId(id), id).toBe(false)
  })

  test('an unclassified id counts as foreign, so a refresh cannot leak one', () => {
    // The failure that matters for compliance is SHOWING a foreign model; hiding an
    // unclassified domestic one is visible and fixed by extending the tables.
    expect(isForeignModelId('some-new-vendor/model-x')).toBe(true)
    expect(isForeignModelId('brandnew-1.0')).toBe(true)
  })

  test('the filter is a no-op off the mainland', () => {
    const models = [{ id: 'gpt-5' }, { id: 'qwen3-max' }]
    expect(mainlandModels(models, 'global')).toBe(models)
    expect(mainlandModels(models, 'cn').map((m) => m.id)).toEqual(['qwen3-max'])
  })

  test('what the mainland actually loses from its own catalogue is pinned', () => {
    // Measured 2026-11-26: 30 foreign ids inside `qiniu-ai`, 0 inside `siliconflow-cn`
    // (its Gemma / gpt-oss rows live on the INTERNATIONAL `siliconflow`, withheld as a
    // provider). Pinned so a catalogue refresh that adds foreign models to a domestic
    // aggregator shows up here rather than in a user's model list.
    const hidden = (route: string): number => {
      const rows = [...TEMPLATES, ...readTemplates('china-gateway-templates.json')]
      const row = rows.find((template) => template.route === route) as { models?: { id: string }[] } | undefined
      return (row?.models ?? []).filter((model) => isForeignModelId(model.id)).length
    }
    expect(hidden('qiniu-ai')).toBe(30)
    expect(hidden('siliconflow-cn')).toBe(0)
  })
})
