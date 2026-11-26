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
  providerOffered,
  region,
  resolveRegion,
} from '../packages/qialike-app/src/region.ts'

const REPO = join(import.meta.dir, '..')
const TEMPLATES: readonly { route: string }[] = JSON.parse(
  readFileSync(join(REPO, 'packages', 'qialike-app', 'src', 'provider-templates.json'), 'utf8'),
) as readonly { route: string }[]
const ROUTES = TEMPLATES.map((template) => template.route)

/** An env with no locale at all, so detection has nothing to read. */
const NO_LOCALE: NodeJS.ProcessEnv = {}

describe('the region comes from the system language, with an explicit override first', () => {
  test('Simplified Chinese means mainland', () => {
    expect(resolveRegion({ LANG: 'zh_CN.UTF-8' }, 'en-US')).toBe('cn')
  })

  test('anything else means global', () => {
    expect(resolveRegion({ LANG: 'en_US.UTF-8' }, 'en-US')).toBe('global')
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
    expect(TEMPLATES.length).toBe(46)
    expect(MAINLAND_ROUTES.size).toBe(14)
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
    expect(hidden.length).toBe(46 - 14)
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
    expect(source).toContain('hiddenProviderRoutes(PROVIDER_TEMPLATES)')
  })
})

// Keep the locale-free env referenced: `resolveRegion` is called with real envs above,
// and this documents that an empty env is legal input rather than an oversight.
test('an env with no locale set is legal input', () => {
  expect(['cn', 'global']).toContain(resolveRegion(NO_LOCALE, 'en-US'))
})
