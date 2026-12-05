/**
 * Which model providers and models this machine may offer, from its REGION.
 *
 * WHY THIS EXISTS. qialike ships 44 provider templates and every one of them is
 * reachable from `/models` and "Add provider". In mainland China most of the
 * international gateways are unreachable or unbillable, so listing them is noise at
 * best and a dead end at worst: the user picks OpenAI, pastes a key, and every
 * request fails on the network. The mainland endpoints have the mirror-image problem
 * — most of the world cannot pay for them. So the directory is scoped to the
 * machine's region: a mainland machine sees mainland providers only, anywhere else
 * sees everything.
 *
 * HOW "REGION" IS DECIDED — and what it deliberately is NOT.
 * The signal is the SYSTEM LANGUAGE being SIMPLIFIED CHINESE (user call, 2026-11-26:
 * "简体中文才算国内", restated the same day: "中国内地的用户的判定为系统电脑的语言为简体
 * 中文，繁体中文不算中国内地"). This is the same predicate `site-url.ts` uses for
 * choosing a site, and it deliberately EXCLUDES `zh_TW` / `zh_HK` / `zh_MO` /
 * `zh-Hant`: a Traditional-Chinese system counts as non-mainland and keeps every
 * provider and every model.
 *
 * It is a choice between two imperfect signals:
 *   * language is what the person actually picked, and it needs no I/O — the same
 *     argument that made `site-url.ts` withdraw time-zone detection;
 *   * it is NOT location. An English-language system in Shanghai therefore gets the
 *     full list. That is accepted: such a user asked for English, and the two escape
 *     hatches below are one line away.
 * An IP geolocation lookup would be the accurate answer and is ruled out by this
 * repository's standing constraint that startup performs no network I/O
 * (`tests/startup-does-not-probe.test.ts` owns that property).
 *
 * TWO ESCAPE HATCHES, because a guess from a system locale WILL be wrong for someone.
 * The decision can be overridden by `QIALIKE_REGION` in the environment (one run) or
 * by `region` in the global config file `$DSH_HOME/qialike.json` (every run) — user
 * call, 2026-11-26: "作为补救措施，可以在全局配置文件中设置吗？当全局配置文件中有此项时，
 * /models 可显示所有的模型". The config file wins when both are present, matching the
 * precedence `config.ts` documents for every other setting; an unrecognised value in
 * either place is IGNORED rather than pinned, so a typo cannot silently scope the
 * directory down to 18 rows. The setting is read once per run: changing it takes
 * effect on the next launch, like every other boot-time decision.
 *
 * WHAT COUNTS AS OFFERABLE — THREE RULES, IN ORDER.
 *   1. THE ENDPOINT, NOT THE COMPANY. `alibaba` (dashscope-intl) and `alibaba-cn`
 *      (dashscope) are the same company, but only the second one is served from
 *      inside the mainland, so only the second one is offered there.
 *   2. NO FOREIGN MODELS INSIDE — THE AGGREGATOR RULE (user call, 2026-11-26:
 *      "只要聚合商内部含有境外模型，一并拦截，不显示在 /models 中，不分聚合商是国内的
 *      还是国外的"). On a mainland machine, a provider whose own catalogue resells a
 *      foreign model is withheld WHOLE — whether that aggregator's own endpoint is in
 *      China or abroad. `qiniu-ai` lists 30 of them (`openai/gpt-5`,
 *      `claude-4.5-sonnet`, `gemini-2.5-pro`, `gpt-oss-*`, `x-ai/grok-*`), so a
 *      mainland machine does not see `qiniu-ai` at all, not "qiniu-ai minus 30 rows".
 *      A partial list would still hand the user a catalogue built by a reseller that
 *      trades in foreign models, which is the thing the rule is about. A non-mainland
 *      machine keeps every provider and every model, so the rule never fires there.
 *   3. THE USER'S OWN CONFIGURATION WINS (user call, 2026-11-26: "手工配置的模型或者
 *      中转站，不被拦截"). A route the user declared in `qialike.json` is not qialike's
 *      to classify: {@link isHandConfigured} decides whether a configured profile is
 *      the user's own endpoint (or own model list) rather than a copy of a shipped
 *      template, and such a profile is never withheld and never filtered.
 *
 * NO ROW SHIPS WITHOUT AN ENDPOINT ANY MORE (0.16.1). Five deployment-configured rows
 * did (`azure`, `google-vertex`, `databricks`, `snowflake-cortex`,
 * `cloudflare-ai-gateway`): their `baseURL` was empty and the user had to type one, so
 * their hosting could not be measured — and rather than keep guessing, the user had
 * them DELETED from the catalogue ("5 个无内置端点的行，从模型供应商中删除"). The
 * `needsBaseURL` machinery stays for `cloudflare-workers-ai`, whose URL template carries
 * its own account id, and a custom provider of the user's own is never scoped anyway.
 *
 * THE TABLE IS EXPLICIT BECAUSE NO HOSTNAME RULE WORKS. Not merely because several
 * hosts carry no marker (`*.aliyuncs.com`, `api.stepfun.com`), but because a `.com`
 * heuristic gets the most important case BACKWARDS: Kimi Code's mainland endpoint is
 * `api.kimi.com` and its overseas one is `api.kimi.ai`. A rule keyed on the TLD would
 * have hidden the mainland endpoint from mainland users — the exact opposite of the
 * feature. Each entry therefore names its host and what was verified about it, and the
 * test pins the count so a re-classification cannot happen unnoticed.
 *
 * UNKNOWN ROUTES STAY VISIBLE. The table only ever hides rows that are known
 * templates. A route the catalogue does not contain (a user's own gateway
 * `qialike.json` → `llm.providers`, or a plugin's row) has no entry and is therefore
 * always offered, in either region — qialike cannot know where it is served from, and
 * guessing would break a working setup.
 *
 * MODEL-LEVEL FILTERING STILL EXISTS, AS THE SAFETY NET. Provider-level hiding cannot
 * catch a LIVE catalogue: a mainland provider that ships a clean list may answer
 * `/models` with a foreign row tomorrow. {@link mainlandModels} therefore still drops
 * foreign ids from what is displayed, so a resume of a reseller's catalogue cannot
 * leak one, even though the provider it belongs to is already hidden statically.
 *
 * @module @qialike/qialike-app/region
 */

import { readRegionSetting } from './config.ts'
import { runtimeLocale, systemLanguageIsSimplifiedChinese } from './site-url.ts'

/** A machine's provider region. `cn` means mainland China, `global` everything else. */
export type Region = 'cn' | 'global'

/** Environment override, mirroring `QIALIKE_SITE` / `QIALIKE_BEE`: one run, not
 *  persisted. Accepts `cn` / `china` / `mainland`, or `global` / `intl` / `world`. */
export const REGION_ENV = 'QIALIKE_REGION'

/** Top-level key the same value may take in the global config file
 *  (`$DSH_HOME/qialike.json`) — the durable form of the override. */
export const REGION_CONFIG_KEY = 'region'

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
  'qiniu-ai',                   // api.qnaigc.com (plugin: tui-china-gateways) — the
                                // endpoint is in China, but the catalogue resells
                                // foreign models, so the aggregator rule withholds it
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

  // THE FOUR SINGLE-VENDOR PLATFORMS (added 2026-12 with their template rows). Each
  // host below was resolved and answered `/chat/completions` with 401 — i.e. it is
  // live, it wants a key, and its address is in the mainland; a 404 would have meant
  // the path was wrong and the row would not have been written. What each row does
  // NOT claim is a regional TWIN: none of these four publishes an overseas endpoint
  // of the same product, so there is no international row to pair them with.
  'baichuan',                   // api.baichuan-ai.com — Baichuan's own OpenAI-compatible
                                // host (59.110.244.122, Beijing)
  'iflytek-spark',              // spark-api-open.xf-yun.com — iFlytek's OpenAI-compatible
                                // HTTP face of Spark (114.118.65.125, Beijing). Spark's
                                // native WebSocket protocol is NOT wired; only this HTTP
                                // face is, which is why the row is OpenAI-compatible
  'qianfan',                    // qianfan.baidubce.com — Baidu Qianfan, v2 OpenAI-compatible
                                // path (14.215.183.202, Guangdong)
  'tencent-hunyuan',            // api.hunyuan.cloud.tencent.com — Tencent Hunyuan
                                // (183.2.134.162, Shenzhen)

  // DELIBERATELY NOT ADDED WITH THEM, so the next reader does not "finish the job":
  //   * 商汤 SenseNova — api.sensenova.cn answers (180.184.248.239), but the only model
  //     the source list gives it is an IMAGE-GENERATION one; a chat row whose entire
  //     catalogue cannot answer a chat request is worse than no row.
  //   * 腾讯 TokenHub — its third-party resale (DeepSeek/GLM/Kimi/MiniMax/MiMo) has no
  //     endpoint this table could name: `api.tokenhub.cloud.tencent.com` does not
  //     resolve. The 混元 models are added from the hunyuan host above; the resold
  //     third-party ids stay a custom-provider job, like every other row whose hosting
  //     cannot be measured.
])

/** Parse one region spelling, from either source. `undefined` when unrecognised. */
function parseRegionValue(value: unknown): Region | undefined {
  if (typeof value !== 'string') return undefined
  switch (value.trim().toLowerCase()) {
    case 'cn': case 'china': case 'mainland': return 'cn'
    case 'global': case 'intl': case 'world': return 'global'
    default: return undefined
  }
}

/**
 * Decide this machine's region from explicit inputs. PURE: it reads no file, so the
 * precedence below can be tested without a home directory.
 *
 * Precedence: config file value → environment → system language → `global`.
 * @param env - environment to read (`QIALIKE_REGION`, then the locale variables).
 * @param intlLocale - the runtime's locale; defaults to {@link runtimeLocale}.
 * @param configRegion - the raw `region` value from the global config file, when it
 *   has one; {@link region} passes {@link readRegionSetting} here.
 * @returns `'cn'` for a mainland machine, `'global'` otherwise.
 */
export function resolveRegion(
  env: NodeJS.ProcessEnv = process.env,
  intlLocale: string | undefined = runtimeLocale(),
  configRegion?: unknown,
): Region {
  // The config file outranks the environment for every other setting in this app
  // (`config.ts` documents that order), and one order is better than two.
  const configured = parseRegionValue(configRegion)
  if (configured !== undefined) return configured
  const explicit = parseRegionValue(env[REGION_ENV])
  if (explicit !== undefined) return explicit
  // Unrecognised values in EITHER source fall through to detection rather than
  // pinning a region — the same rule `site-url.ts` applies to an unparsable
  // `QIALIKE_SITE`, and the safer half: a typo must not silently scope the directory.
  return systemLanguageIsSimplifiedChinese(env, intlLocale) ? 'cn' : 'global'
}

/** Memoised {@link resolveRegion}: the answer cannot change during a run, and the
 *  composition asks once per registration pass. */
let resolved: Region | undefined
export function region(): Region {
  resolved ??= resolveRegion(process.env, runtimeLocale(), readRegionSetting())
  return resolved
}

/* ── provider-level scoping ─────────────────────────────────────────────────── */

/** The part of a shipped template this module needs to judge it. */
export interface ScopableTemplate {
  /** Provider route key. */
  route: string
  /** The endpoint the template ships; empty only for a `needsBaseURL` row
   *  (`cloudflare-workers-ai`, whose URL carries the user's account id). */
  baseURL?: string
  /** The catalogue the template ships — the evidence for the aggregator rule. */
  models?: readonly { id: string }[]
}

/** The part of a configured profile this module needs to judge it. */
export interface ConfiguredRoute {
  /** Endpoint the user configured. */
  baseURL?: string
  /** Model list the user configured (absent when the profile only adds settings). */
  models?: readonly { id: string }[]
}

/** Everything {@link hiddenProviderRoutes} needs to know. */
export interface ScopingRequest {
  /** The shipped templates — merged core + plugin, never the user's own rows. */
  templates: readonly ScopableTemplate[]
  /** Profiles from `qialike.json` → `llm.providers`, for the hand-configured rule. */
  configured?: ReadonlyMap<string, ConfiguredRoute>
  /** The machine's region; defaults to {@link region}. */
  current?: Region
}

/**
 * Whether a configured route is the USER'S OWN, rather than an activated copy of a
 * shipped template.
 *
 * WHY THIS DISTINCTION (user call, 2026-11-26): "手工配置的模型或者中转站，不被拦截" —
 * a hand-written relay or a hand-picked model list must keep working. But clicking a
 * provider in `/models` and pasting a key ALSO writes a profile (`setKey` copies the
 * template's endpoint and catalogue into `llm.providers`), and treating that copy as
 * the user's own endpoint would re-admit exactly the rows rules 1–2 withhold — the
 * mainland user who activated `qiniu-ai` before this shipped would keep its 30 foreign
 * models. So the test is on the CONTENT, not on the mere presence of an entry:
 *
 *   * no shipped template for the route → the user's own (a custom gateway);
 *   * a different `baseURL` → the user's own endpoint (a relay, a proxy, a mirror);
 *   * a different model list (including none at all) → the user's own catalogue.
 *
 * A profile that reproduces its template is an activation, and is scoped like the
 * template. Note the asymmetry this buys: hand-writing the SAME endpoint and SAME
 * models as a withheld template is still withheld — there is nothing user-specific
 * left to preserve in that case.
 * @param profile - the configured profile, if the user has one for this route.
 * @param template - the shipped template for the route, if any.
 * @returns `true` when the route is the user's own configuration.
 */
export function isHandConfigured(
  profile: ConfiguredRoute | undefined,
  template: ScopableTemplate | undefined,
): boolean {
  if (profile === undefined) return false
  if (template === undefined) return true
  if ((profile.baseURL ?? '').trim() !== (template.baseURL ?? '').trim()) return true
  const configured = (profile.models ?? []).map((model) => model.id).join('\n')
  const shipped = (template.models ?? []).map((model) => model.id).join('\n')
  return configured !== shipped
}

/**
 * Whether one template ships a model that belongs to a foreign supplier.
 *
 * THE AGGREGATOR RULE, and it only counts KNOWNS: an id this module has never
 * classified does not hide a provider (it is still removed from the displayed list by
 * {@link mainlandModels}, where "unknown" is the safe side). Hiding a whole provider on
 * a guess would take 47 domestic models away because of one unfamiliar name.
 * @param template - a shipped template.
 * @returns `true` when the template's own catalogue carries a known foreign model.
 */
export function offersForeignModels(template: ScopableTemplate): boolean {
  return (template.models ?? []).some((model) => modelOrigin(model.id) === 'foreign')
}

/**
 * Whether one template is withheld on a mainland machine.
 *
 * The order of the checks is the order of the rules at the top of this module: the
 * user's own configuration first (never withhold it), then the endpoint, then the
 * catalogue.
 * @param template - a shipped template.
 * @param profile - the user's profile for this route, when there is one.
 * @returns `true` when the row is withheld.
 */
function withheldTemplate(
  template: ScopableTemplate,
  profile: ConfiguredRoute | undefined,
): boolean {
  if (isHandConfigured(profile, template)) return false
  if (!MAINLAND_ROUTES.has(template.route)) return true
  return offersForeignModels(template)
}

/**
 * The template routes to hide on this machine.
 *
 * Only rows from the shipped catalogue can be hidden; everything else is left alone.
 * The caller unions this into the composition's hidden set, which is what removes a
 * route from the adapter, the configurable directory, and `/models` at once.
 * @param request - the shipped templates, the user's profiles, and the region.
 * @returns the routes to hide; empty on a non-mainland machine.
 */
export function hiddenProviderRoutes(request: ScopingRequest): readonly string[] {
  const current = request.current ?? region()
  if (current !== 'cn') return []
  return request.templates
    .filter((template) => withheldTemplate(template, request.configured?.get(template.route)))
    .map((template) => template.route)
}

/* ── model-level scoping ──────────────────────────────────────────────────────
 *
 * WHY THIS SURVIVES THE PROVIDER RULE. Rules 1–2 decide what STATIC rows a mainland
 * machine sees, and rule 2 already removes every provider whose shipped catalogue
 * resells a foreign model. A live `/models` answer is not in that catalogue: a
 * domestic provider can add a foreign row at the endpoint without qialike shipping a
 * new template, and the provider is registered by then — removing it mid-session is
 * not something the adapter can do. So the displayed list is filtered too, which keeps
 * the visible promise ("no foreign model is offered here") true even then.
 *
 * (Measured, and worth keeping straight: `siliconflow-cn` carries NO foreign model
 * today; the Gemma and gpt-oss rows live on the INTERNATIONAL `siliconflow`, which is
 * withheld as a provider. The filter still runs over it — a live probe or a future
 * catalogue refresh can put one there, and this is the layer that catches it.)
 */

/** Model ids grouped by who supplies them. */
export type ModelOrigin = 'domestic' | 'foreign' | 'unknown'

/**
 * Vendor namespaces (the segment before `/`) that belong to foreign suppliers.
 *
 * Only namespaces that actually occur in the catalogues are listed, plus the obvious
 * neighbours; the test pins the set against the catalogues so a refreshed aggregate
 * cannot quietly introduce an unlisted foreign vendor.
 */
export const FOREIGN_MODEL_VENDORS: ReadonlySet<string> = new Set([
  'ai21labs', 'amazon', 'anthropic', 'arcee-ai', 'cohere', 'coherelabs', 'google',
  'ibm', 'ibm-granite', 'liquid', 'liquidai', 'meta', 'meta-llama', 'microsoft',
  'mistral', 'mistralai', 'nousresearch', 'nvidia', 'openai', 'perplexity',
  'poolside', 'sakana', 'upstage', 'voyage', 'writer', 'x-ai', 'xai',
])

/**
 * Vendor namespaces that are mainland suppliers. Kept explicit for the same reason as
 * {@link MAINLAND_ROUTES}: no hostname- or spelling-derived rule survives contact with
 * a real catalogue (`inclusionAI` vs `inclusionai`, `MiniMaxAI` vs `minimax`).
 *
 * `sensenova` joined on 2026-12-05, when a catalogue refresh put
 * `sensenova/sensenova-6.8-flash` and its `-lite` sibling into `qiniu-ai`. SenseNova is
 * 商汤 (SenseTime), a mainland supplier, so leaving it unlisted would have classified a
 * DOMESTIC model as 'unknown' — and `mainlandModels` treats unknown as foreign, so the
 * two rows would have been withheld from mainland users for no reason. No visible row
 * carries them today (only `qiniu-ai`, which is withheld whole for its foreign models);
 * the entry is correct classification, not a display change.
 */
export const MAINLAND_MODEL_VENDORS: ReadonlySet<string> = new Set([
  '01-ai', 'baai', 'baidu', 'bytedance', 'bytedance-seed', 'deepseek', 'deepseek-ai',
  'fish-audio', 'inclusionai', 'klingai', 'kwaipilot', 'meituan', 'minimax',
  'minimaxai', 'moonshotai', 'padddlepaddle', 'paddlepaddle', 'qwen', 'sensenova',
  'stepfun', 'stepfun-ai', 'tencent', 'xiaomi', 'xiaomimimo', 'xingchen-agi', 'z-ai',
  'zai', 'zai-org',
])

/**
 * Leading tokens of a BARE id (one with no `/`) that name a foreign model family.
 *
 * Bare ids are the hard half: `claude-4.5-sonnet` and `qwen3-max` are both bare, and
 * the only signal is the family prefix.
 */
const FOREIGN_BARE_PREFIXES: readonly string[] = [
  'claude', 'command', 'gemini', 'gemma', 'gpt', 'grok', 'llama', 'mistral',
  'nova-', 'o1', 'o3', 'o4', 'phi-',
]

/**
 * Leading tokens of a BARE id that name a mainland model family.
 *
 * Listed for legibility rather than necessity — an id that is neither foreign-prefixed
 * nor listed here is 'unknown' to {@link modelOrigin}, so this table is what keeps each
 * domestic family visible. Extend it when a domestic vendor ships a new name
 * (`longcat-2` needs `longcat`).
 */
const MAINLAND_BARE_PREFIXES: readonly string[] = [
  'doubao', 'deepseek', 'ernie', 'glm', 'happyhorse', 'hunyuan', 'hy', 'k3', 'kimi',
  'kling', 'ling', 'mimo', 'minimax', 'qvq', 'qwen', 'qwq', 'ring', 'step-',
  'tongyi', 'wan',
  // Added with the Baidu Qianfan / Tencent Hunyuan / iFlytek Spark / Baichuan rows
  // (2026-12). `baichuan` and `generalv` are family stems. The other three are WHOLE
  // ids, which is unusual for this table and is the point: Spark names its models
  // `4.0Ultra`, `max-32k` and `pro-128k` — opaque strings with no stem to generalise
  // from — so an entry here is the only place they can be declared domestic. Omitting
  // them would not hide the row, it would hide its MODELS: `mainlandModels` drops what
  // it cannot classify, and a provider listed with an empty model list on a mainland
  // machine is the exact failure this table exists to prevent.
  'baichuan', 'generalv', '4.0ultra', 'max-32k', 'pro-128k',
]

/** Whether `id` starts with one of `prefixes`, case-insensitively. */
function startsWithAny(id: string, prefixes: readonly string[]): boolean {
  const lower = id.toLowerCase()
  return prefixes.some((prefix) => lower.startsWith(prefix))
}

/**
 * Classify one model id.
 *
 * Resolution order:
 *   1. a `vendor/...` namespace, once a reseller wrapper (`Pro/`) is stripped —
 *      SiliconFlow's premium rows are `Pro/deepseek-ai/...`, which is DOMESTIC;
 *   2. otherwise the bare id's family prefix, against the two tables above.
 *
 * 'unknown' is a real answer, and the two callers treat it differently ON PURPOSE:
 *   * {@link mainlandModels} withholds it, because for a VISIBLE list the damaging
 *     error is showing a foreign model (a hidden domestic one is visible and is fixed
 *     by extending the tables);
 *   * {@link offersForeignModels} ignores it, because for a WHOLE PROVIDER the damaging
 *     error is taking a domestic catalogue away over one unfamiliar name.
 * @param id - the model id as the provider spells it.
 * @returns who supplies it, as far as the tables can tell.
 */
export function modelOrigin(id: string): ModelOrigin {
  const segments = id.split('/').filter((segment) => segment !== '')
  // Strip reseller wrappers: they name the STORE, not the supplier.
  while (segments.length > 1 && segments[0] !== undefined && ['pro'].includes(segments[0].toLowerCase())) {
    segments.shift()
  }
  if (segments.length > 1 && segments[0] !== undefined) {
    const vendor = segments[0].toLowerCase()
    if (FOREIGN_MODEL_VENDORS.has(vendor)) return 'foreign'
    if (MAINLAND_MODEL_VENDORS.has(vendor)) return 'domestic'
  }
  const bare = segments[segments.length - 1] ?? id
  if (startsWithAny(bare, FOREIGN_BARE_PREFIXES)) return 'foreign'
  if (startsWithAny(bare, MAINLAND_BARE_PREFIXES)) return 'domestic'
  return 'unknown'
}

/**
 * Whether one model id must not be offered on a mainland machine.
 *
 * Unknown counts as foreign here — see {@link modelOrigin} for why the two callers
 * disagree about that case.
 * @param id - the model id as the provider spells it.
 * @returns `true` when the model must not be displayed on a mainland machine.
 */
export function isForeignModelId(id: string): boolean {
  return modelOrigin(id) !== 'domestic'
}

/** What {@link mainlandModels} needs to know beyond the list itself. */
export interface ModelScope {
  /** The machine's region; defaults to {@link region}. */
  current?: Region
  /** The route is the user's own configuration, so its models are never filtered
   *  (rule 3: "手工配置的模型…不被拦截"). */
  handConfigured?: boolean
}

/**
 * Drop the models a mainland machine must not be offered.
 *
 * A no-op off the mainland, and a no-op for a hand-configured route, which is the other
 * half of the requirement ("国外的用户则可显示和使用所有的模型").
 * @param models - the catalogue, in the provider's order.
 * @param scope - the region and whether this route is the user's own.
 * @returns the same array when nothing is scoped, a filtered copy otherwise.
 */
export function mainlandModels<T extends { id: string }>(
  models: readonly T[],
  scope: ModelScope = {},
): readonly T[] {
  const current = scope.current ?? region()
  if (current !== 'cn' || scope.handConfigured === true) return models
  return models.filter((model) => !isForeignModelId(model.id))
}
