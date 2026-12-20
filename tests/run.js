'use strict';
/**
 * openrouter-tracker 升級單元測試
 *
 * 執行：node tests/run.js   （無外部依賴，只用 node:assert）
 * 被測模組：../tracker.js（CommonJS）
 *
 * 介面約定（依規格）：
 *   classifyModel(model, registry) -> tags[]
 *   isTrackableModel(model) -> bool
 *   isFreeModel(model) -> bool
 *   normalizeModel(model, prev, now, registry) -> snapshot model
 *   diffSnapshots(prevModels, currentModels, {now, registry, stealthEntries, prevStealthEntries}) -> events[]
 *   median(values), priceState(current, values) -> 'low'|'high'|'mid'|'unknown'
 *   decideAlerts({events, models, history, state, now, registry}) -> {alerts, state}
 *   buildDiscordMessages(alerts, maxMessages) -> payload[]（每則 embeds <= 10）
 *   buildRouting(models, history, now) -> {generated_at, tasks:{...}}
 *   parseStealthHtml(html) -> [{slug, name}]
 *
 * 本測試對 history 採用的形狀（價格歷史）：
 *   { [modelId]: [{timestamp, prompt_price, completion_price, ...}, ...] }
 * 每個歷史點同時帶 price/value/prompt/completion/pricing 等同義欄位，
 * 讓實作讀哪個欄位都能拿到一致的價格。
 * now 一律用固定毫秒時間戳，確保 deterministic。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const trackerPath = path.join(__dirname, '..', 'tracker.js');
if (!fs.existsSync(trackerPath)) {
  console.log('FAIL tracker.js 尚不存在（待整合）：' + trackerPath);
  console.log('PASS 0 FAIL 1 TOTAL 1');
  process.exit(1);
}
const tracker = require(trackerPath);
const {
  classifyModel,
  isTrackableModel,
  isFreeModel,
  normalizeModel,
  diffSnapshots,
  median,
  priceState,
  decideAlerts,
  buildDiscordMessages,
  buildRouting,
  parseStealthHtml,
} = tracker;

// ---------------------------------------------------------------------------
// 固定時間與 fixture helpers
// ---------------------------------------------------------------------------
const NOW = Date.UTC(2026, 11, 21, 0, 0, 0); // 2026-12-21T00:00:00Z
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const iso = (ts) => new Date(ts).toISOString();

function rawModel(overrides = {}) {
  const base = {
    id: 'vendor/model',
    name: 'Vendor Model',
    created: Math.floor((NOW - 30 * DAY) / 1000),
    description: 'A general purpose text model.',
    context_length: 128000,
    architecture: {
      modality: 'text->text',
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    pricing: {
      prompt: '0.000001',
      completion: '0.000002',
      request: '0',
      image: '0',
      web_search: '0',
      internal_reasoning: '0',
    },
    supported_parameters: ['temperature', 'tools', 'tool_choice'],
    canonical_slug: 'vendor/model',
    top_provider: { context_length: 128000, max_completion_tokens: 8192, is_moderated: false },
    expiration_date: null,
  };
  const merged = { ...base, ...overrides };
  merged.architecture = { ...base.architecture, ...(overrides.architecture || {}) };
  merged.pricing = { ...base.pricing, ...(overrides.pricing || {}) };
  merged.top_provider = { ...base.top_provider, ...(overrides.top_provider || {}) };
  return merged;
}

const ZERO_PRICING = { prompt: '0', completion: '0', request: '0', image: '0', web_search: '0', internal_reasoning: '0' };

function emptyRegistry() {
  return { models: {}, watchlist: [] };
}
function registryWith(models = {}, watchlist = []) {
  return { models, watchlist };
}

const RAVEN_ID = 'langchain/raven-1:free';
const INTELLECT_ID = 'prime-intellect/intellect-4:free';
const EMBER_ID = 'meta/muse-ember-1.1:free';
const TINSEL_ID = 'stealth/tinsel-alpha';

function ravenRaw(overrides = {}) {
  return rawModel({
    id: RAVEN_ID,
    name: 'LangChain Raven-1 Beta',
    description: 'Beta decision scoring model for classification and scoring tasks.',
    canonical_slug: 'langchain/raven-1',
    pricing: { ...ZERO_PRICING },
    architecture: { modality: 'text->decision', input_modalities: ['text'], output_modalities: ['decision'] },
    ...overrides,
  });
}
function ravenRegistry() {
  return registryWith({
    [RAVEN_ID]: { tags: ['limited-free', 'beta'], free_until: iso(NOW + 10 * DAY), data_policy: null, watchlist: false },
  });
}
function intellectRaw(overrides = {}) {
  return rawModel({
    id: INTELLECT_ID,
    name: 'Prime Intellect INTELLECT-4 (free)',
    description: 'Free access in exchange for data: traces will be used to train the next version.',
    canonical_slug: 'prime-intellect/intellect-4',
    pricing: { ...ZERO_PRICING },
    ...overrides,
  });
}
function intellectRegistry() {
  return registryWith({
    [INTELLECT_ID]: {
      tags: ['limited-free', 'data-exchange'],
      free_until: null,
      data_policy: 'traces used for training',
      watchlist: false,
    },
  });
}
function tinselRaw(overrides = {}) {
  return rawModel({
    id: TINSEL_ID,
    name: 'Tinsel Alpha',
    description: 'Stealth preview model.',
    canonical_slug: TINSEL_ID,
    pricing: { ...ZERO_PRICING },
    ...overrides,
  });
}

function norm(raw, prev = null, registry = emptyRegistry(), now = NOW) {
  return normalizeModel(raw, prev, now, registry);
}
function diff(prevModels, currentModels, opts = {}) {
  return diffSnapshots(prevModels, currentModels, {
    now: NOW,
    registry: opts.registry || emptyRegistry(),
    stealthEntries: opts.stealthEntries || [],
    prevStealthEntries: opts.prevStealthEntries || [],
  });
}
function types(events) {
  return events.map((e) => e.changeType);
}
function historyPoint(timestamp, promptPrice) {
  return {
    timestamp,
    time: timestamp,
    prompt_price: promptPrice,
    completion_price: promptPrice * 2,
    price: promptPrice,
    value: promptPrice,
    prompt: String(promptPrice),
    completion: String(promptPrice * 2),
    pricing: { prompt: String(promptPrice), completion: String(promptPrice * 2) },
  };
}
// 時間欄位可能是毫秒/秒數字或 ISO 字串，統一轉毫秒比對
function toMs(v) {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const parsed = Date.parse(v);
  return Number.isNaN(parsed) ? NaN : parsed;
}
function entryId(entry) {
  if (typeof entry === 'string') return entry;
  return entry && (entry.id || entry.modelId || entry.model_id);
}

// ---------------------------------------------------------------------------
// 測試框架
// ---------------------------------------------------------------------------
let pass = 0;
let fail = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (err) {
    fail += 1;
    failures.push(name);
    console.log('FAIL ' + name + ' :: ' + (err && err.message ? err.message.split('\n')[0] : err));
  }
}

// ---------------------------------------------------------------------------
// 1. 分類 classifyModel
// ---------------------------------------------------------------------------
test('classify: stealth/tinsel-alpha -> stealth', () => {
  const tags = classifyModel(tinselRaw(), emptyRegistry());
  assert.ok(Array.isArray(tags));
  assert.ok(tags.includes('stealth'), JSON.stringify(tags));
});

test('classify: xxx-preview -> preview', () => {
  const tags = classifyModel(
    rawModel({ id: 'vendor/model-preview', name: 'Vendor Model Preview', canonical_slug: 'vendor/model-preview' }),
    emptyRegistry()
  );
  assert.ok(tags.includes('preview'), JSON.stringify(tags));
});

test('classify: beta / alpha / experimental 後綴', () => {
  assert.ok(classifyModel(rawModel({ id: 'vendor/model-beta', canonical_slug: 'vendor/model-beta' }), emptyRegistry()).includes('beta'));
  assert.ok(classifyModel(rawModel({ id: 'vendor/model-alpha', canonical_slug: 'vendor/model-alpha' }), emptyRegistry()).includes('alpha'));
  assert.ok(
    classifyModel(rawModel({ id: 'vendor/model-experimental', canonical_slug: 'vendor/model-experimental' }), emptyRegistry()).includes('experimental')
  );
});

test('classify: 一般 :free -> regular-free（非 limited-free）', () => {
  const tags = classifyModel(
    rawModel({ id: 'vendor/model:free', canonical_slug: 'vendor/model', pricing: { ...ZERO_PRICING } }),
    emptyRegistry()
  );
  assert.ok(tags.includes('regular-free'), JSON.stringify(tags));
  assert.ok(!tags.includes('limited-free'), JSON.stringify(tags));
});

test('classify: ~vendor/model-latest -> alias', () => {
  const tags = classifyModel(
    rawModel({ id: '~vendor/model-latest', name: 'Vendor Model Latest', canonical_slug: 'vendor/model' }),
    emptyRegistry()
  );
  assert.ok(tags.includes('alias'), JSON.stringify(tags));
});

test('classify: registry 標記 raven -> limited-free + beta（非 regular-free）', () => {
  const tags = classifyModel(ravenRaw(), ravenRegistry());
  assert.ok(tags.includes('limited-free'), JSON.stringify(tags));
  assert.ok(tags.includes('beta'), JSON.stringify(tags));
  assert.ok(!tags.includes('regular-free'), JSON.stringify(tags));
});

test('classify: intellect-4:free registry -> data-exchange（非 regular-free）', () => {
  const tags = classifyModel(intellectRaw(), intellectRegistry());
  assert.ok(tags.includes('data-exchange'), JSON.stringify(tags));
  assert.ok(!tags.includes('regular-free'), JSON.stringify(tags));
});

test('classify: :batch -> batch', () => {
  const tags = classifyModel(rawModel({ id: 'vendor/model:batch', canonical_slug: 'vendor/model' }), emptyRegistry());
  assert.ok(tags.includes('batch'), JSON.stringify(tags));
});

test('classify: registry watchlist -> watchlist tag', () => {
  const tags = classifyModel(rawModel({ id: 'vendor/watched' }), registryWith({}, ['vendor/watched']));
  assert.ok(tags.includes('watchlist'), JSON.stringify(tags));
});

// ---------------------------------------------------------------------------
// 2. isTrackableModel
// ---------------------------------------------------------------------------
test('isTrackable: text 輸出 -> true', () => {
  assert.equal(isTrackableModel(rawModel()), true);
});

test('isTrackable: image 輸入 text 輸出 -> true', () => {
  const m = rawModel({
    architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'], output_modalities: ['text'] },
  });
  assert.equal(isTrackableModel(m), true);
});

test('isTrackable: image-only 輸出 -> false', () => {
  const m = rawModel({
    id: 'vendor/image-gen',
    architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] },
  });
  assert.equal(isTrackableModel(m), false);
});

test('isTrackable: 純 video / audio 輸出 -> false', () => {
  assert.equal(
    isTrackableModel(rawModel({ architecture: { modality: 'text->video', input_modalities: ['text'], output_modalities: ['video'] } })),
    false
  );
  assert.equal(
    isTrackableModel(rawModel({ architecture: { modality: 'text->audio', input_modalities: ['text'], output_modalities: ['audio'] } })),
    false
  );
});

test('isTrackable: raven-1 output 為 decision -> true', () => {
  assert.equal(isTrackableModel(ravenRaw()), true);
});

test('isTrackable: raven-1 output_modalities 為空 -> true', () => {
  const m = ravenRaw({ architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: [] } });
  assert.equal(isTrackableModel(m), true);
});

// ---------------------------------------------------------------------------
// 3. isFreeModel
// ---------------------------------------------------------------------------
test('isFree: pricing 全零 -> true', () => {
  assert.equal(isFreeModel(rawModel({ pricing: { ...ZERO_PRICING } })), true);
});

test('isFree: :free 且全零 -> true', () => {
  assert.equal(isFreeModel(rawModel({ id: 'vendor/model:free', pricing: { ...ZERO_PRICING } })), true);
});

test('isFree: prompt 非零 -> false', () => {
  assert.equal(isFreeModel(rawModel()), false);
});

test('isFree: pricing.image 非零 -> false（即使 :free）', () => {
  const m = rawModel({ id: 'vendor/model:free', pricing: { ...ZERO_PRICING, image: '0.04' } });
  assert.equal(isFreeModel(m), false);
});

test('isFree: pricing.request 非零 -> false', () => {
  const m = rawModel({ pricing: { ...ZERO_PRICING, request: '0.001' } });
  assert.equal(isFreeModel(m), false);
});

// ---------------------------------------------------------------------------
// normalizeModel
// ---------------------------------------------------------------------------
test('normalize: 舊欄位 + 新欄位齊全且值正確', () => {
  const exp = iso(NOW + 7 * DAY);
  const snap = norm(
    rawModel({ expiration_date: exp, supported_parameters: ['temperature', 'tools'] }),
    null,
    emptyRegistry()
  );
  const expectedKeys = [
    'id', 'name', 'created', 'prompt_price', 'completion_price', 'context_length',
    'modalities', 'description', 'last_updated', 'last_updated_str', 'last_change_reason', 'first_seen',
    'expiration_date', 'description_hash', 'input_modalities', 'output_modalities',
    'supported_parameters', 'pricing', 'canonical_slug', 'top_provider', 'tags', 'is_free', 'provider',
  ];
  for (const k of expectedKeys) assert.ok(k in snap, 'missing key: ' + k);
  assert.equal(snap.id, 'vendor/model');
  assert.equal(snap.provider, 'vendor');
  assert.equal(Number(snap.prompt_price), 0.000001);
  assert.equal(Number(snap.completion_price), 0.000002);
  assert.equal(snap.context_length, 128000);
  assert.ok(JSON.stringify(snap.modalities).includes('text'));
  assert.deepEqual(snap.input_modalities, ['text']);
  assert.deepEqual(snap.output_modalities, ['text']);
  assert.ok(snap.supported_parameters.includes('tools'));
  assert.equal(snap.pricing.prompt, '0.000001');
  assert.equal(snap.canonical_slug, 'vendor/model');
  assert.equal(typeof snap.top_provider, 'object');
  assert.equal(snap.expiration_date, exp);
  assert.equal(typeof snap.description_hash, 'string');
  assert.ok(snap.description_hash.length >= 8);
  assert.ok(Array.isArray(snap.tags));
  assert.equal(snap.is_free, false);
  assert.equal(typeof snap.last_updated_str, 'string');
  assert.ok(snap.last_updated_str.length > 0);
  assert.equal(toMs(snap.first_seen), NOW);
});

test('normalize: description_hash 同文穩定、異文不同', () => {
  const a = norm(rawModel({ description: 'Hello world.' }));
  const b = norm(rawModel({ description: 'Hello world.' }));
  const c = norm(rawModel({ description: 'Hello world!' }));
  assert.equal(a.description_hash, b.description_hash);
  assert.notEqual(a.description_hash, c.description_hash);
});

test('normalize: first_seen 沿用 prev', () => {
  const prev = norm(rawModel(), null, emptyRegistry(), NOW - 5 * DAY);
  const cur = norm(rawModel(), prev, emptyRegistry(), NOW);
  assert.equal(toMs(cur.first_seen), NOW - 5 * DAY);
});

test('normalize: raven tags/is_free/provider 正確', () => {
  const snap = norm(ravenRaw(), null, ravenRegistry());
  assert.equal(snap.provider, 'langchain');
  assert.equal(snap.is_free, true);
  assert.ok(snap.tags.includes('limited-free'), JSON.stringify(snap.tags));
  assert.ok(snap.tags.includes('beta'), JSON.stringify(snap.tags));
});

// ---------------------------------------------------------------------------
// 4. diffSnapshots
// ---------------------------------------------------------------------------
test('diff: 新模型 -> NEW_MODEL 且事件欄位齊全', () => {
  const events = diff([], [norm(rawModel())]);
  const ev = events.find((e) => e.changeType === 'NEW_MODEL');
  assert.ok(ev, JSON.stringify(types(events)));
  for (const k of ['id', 'timestamp', 'timeStr', 'modelId', 'modelName', 'provider', 'changeType', 'field', 'oldVal', 'newVal', 'tags']) {
    assert.ok(k in ev, 'missing event key: ' + k);
  }
  assert.equal(ev.modelId, 'vendor/model');
  assert.equal(ev.provider, 'vendor');
  assert.ok(Array.isArray(ev.tags));
  assert.ok(ev.timestamp);
  assert.equal(typeof ev.timeStr, 'string');
  assert.ok(ev.timeStr.length > 0);
});

test('diff: 下架 -> REMOVED', () => {
  const events = diff([norm(rawModel())], []);
  assert.ok(types(events).includes('REMOVED'), JSON.stringify(types(events)));
});

test('diff: 無變化 -> 無事件', () => {
  const prev = norm(rawModel());
  const cur = norm(rawModel(), prev);
  assert.deepEqual(diff([prev], [cur]), []);
});

test('diff: 價格上漲 -> PRICE_HIKE', () => {
  const prev = norm(rawModel({ pricing: { prompt: '0.000001', completion: '0.000002' } }));
  const cur = norm(rawModel({ pricing: { prompt: '0.000002', completion: '0.000004' } }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('PRICE_HIKE'), JSON.stringify(types(events)));
  assert.ok(!types(events).includes('PRICE_DROP'));
});

test('diff: 價格下跌 -> PRICE_DROP', () => {
  const prev = norm(rawModel({ pricing: { prompt: '0.000002', completion: '0.000004' } }));
  const cur = norm(rawModel({ pricing: { prompt: '0.000001', completion: '0.000002' } }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('PRICE_DROP'), JSON.stringify(types(events)));
  assert.ok(!types(events).includes('PRICE_HIKE'));
});

test('diff: expiration_date 變化 -> EXPIRATION_CHANGE', () => {
  const prev = norm(rawModel({ expiration_date: null }));
  const cur = norm(rawModel({ expiration_date: iso(NOW + 3 * DAY) }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('EXPIRATION_CHANGE'), JSON.stringify(types(events)));
});

test('diff: description 變化 -> DESCRIPTION_CHANGE', () => {
  const prev = norm(rawModel({ description: 'Old description.' }));
  const cur = norm(rawModel({ description: 'New description with more detail.' }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('DESCRIPTION_CHANGE'), JSON.stringify(types(events)));
});

test('diff: context_length 變化 -> CONTEXT_CHANGE', () => {
  const prev = norm(rawModel({ context_length: 128000 }));
  const cur = norm(rawModel({ context_length: 256000 }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('CONTEXT_CHANGE'), JSON.stringify(types(events)));
});

test('diff: canonical_slug 變化 -> ALIAS_CHANGE', () => {
  const prev = norm(rawModel({ canonical_slug: 'vendor/model' }));
  const cur = norm(rawModel({ canonical_slug: 'vendor/model-v2' }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('ALIAS_CHANGE'), JSON.stringify(types(events)));
});

test('diff: 舊 prev 缺新欄位不誤報 DESCRIPTION_CHANGE', () => {
  const prev = norm(rawModel({ description: 'Same description.' }));
  for (const k of [
    'description_hash', 'expiration_date', 'canonical_slug', 'pricing',
    'input_modalities', 'output_modalities', 'supported_parameters',
    'top_provider', 'tags', 'is_free', 'provider',
  ]) {
    delete prev[k];
  }
  const cur = norm(rawModel({ description: 'Same description.' }));
  const events = diff([prev], [cur]);
  assert.ok(!types(events).includes('DESCRIPTION_CHANGE'), JSON.stringify(types(events)));
});

test('diff: stealthEntries 新增 -> STEALTH_NEW', () => {
  const entry = { slug: TINSEL_ID, name: 'Tinsel Alpha' };
  const events = diff([], [], { stealthEntries: [entry], prevStealthEntries: [] });
  assert.ok(types(events).includes('STEALTH_NEW'), JSON.stringify(types(events)));
});

test('diff: stealthEntries 消失 -> STEALTH_REVEALED_OR_ENDED', () => {
  const entry = { slug: TINSEL_ID, name: 'Tinsel Alpha' };
  const events = diff([], [], { stealthEntries: [], prevStealthEntries: [entry] });
  assert.ok(types(events).includes('STEALTH_REVEALED_OR_ENDED'), JSON.stringify(types(events)));
});

test('diff: limited-free 下架 -> LIMITED_FREE_ENDED', () => {
  const registry = intellectRegistry();
  const prev = norm(intellectRaw(), null, registry);
  const events = diff([prev], [], { registry });
  assert.ok(types(events).includes('LIMITED_FREE_ENDED'), JSON.stringify(types(events)));
});

// ---------------------------------------------------------------------------
// 5. 歷史回放
// ---------------------------------------------------------------------------
test('回放: stealth/tinsel-alpha 上架 -> STEALTH_NEW 或含 stealth tag 的 NEW_MODEL，且警報', () => {
  const entry = { slug: TINSEL_ID, name: 'Tinsel Alpha' };
  const cur = [norm(tinselRaw())];
  const events = diff([], cur, { stealthEntries: [entry], prevStealthEntries: [] });
  const ok =
    types(events).includes('STEALTH_NEW') ||
    events.some((e) => e.changeType === 'NEW_MODEL' && (e.tags || []).includes('stealth'));
  assert.ok(ok, JSON.stringify(events.map((e) => [e.changeType, e.tags])));
  const { alerts } = decideAlerts({
    events, models: cur, history: {}, state: {}, now: NOW, registry: emptyRegistry(),
  });
  assert.ok(alerts.length >= 1, 'stealth 上架應警報');
});

test('回放: stealth/tinsel-alpha 下架 -> STEALTH_REVEALED_OR_ENDED 或 REMOVED，且警報', () => {
  const entry = { slug: TINSEL_ID, name: 'Tinsel Alpha' };
  const prev = [norm(tinselRaw())];
  const events = diff(prev, [], { stealthEntries: [], prevStealthEntries: [entry] });
  const ok =
    types(events).includes('STEALTH_REVEALED_OR_ENDED') || types(events).includes('REMOVED');
  assert.ok(ok, JSON.stringify(types(events)));
  const { alerts } = decideAlerts({
    events, models: [], history: {}, state: {}, now: NOW, registry: emptyRegistry(),
  });
  assert.ok(alerts.length >= 1, 'stealth 下架/揭曉應警報');
});

test('回放: muse-ember-1.1:free 標 limited -> 上架與下架都警報', () => {
  const registry = registryWith({
    [EMBER_ID]: { tags: ['limited-free'], free_until: iso(NOW + 30 * DAY), data_policy: null, watchlist: false },
  });
  const ember = () =>
    norm(
      rawModel({
        id: EMBER_ID,
        name: 'Meta Muse Ember 1.1 (free)',
        description: 'Limited-time free access.',
        canonical_slug: 'meta/muse-ember-1.1',
        pricing: { ...ZERO_PRICING },
        expiration_date: iso(NOW + 30 * DAY),
      }),
      null,
      registry
    );
  const upEvents = diff([], [ember()], { registry });
  const up = decideAlerts({ events: upEvents, models: [ember()], history: {}, state: {}, now: NOW, registry });
  assert.ok(up.alerts.length >= 1, 'limited-free 上架應警報: ' + JSON.stringify(types(upEvents)));

  const downEvents = diff([ember()], [], { registry });
  const down = decideAlerts({ events: downEvents, models: [], history: {}, state: {}, now: NOW, registry });
  assert.ok(down.alerts.length >= 1, 'limited-free 下架應警報: ' + JSON.stringify(types(downEvents)));
});

test('回放: muse-ember-1.1:free 為 regular-free -> 上架與下架都不警報', () => {
  const registry = emptyRegistry();
  const ember = () =>
    norm(
      rawModel({
        id: EMBER_ID,
        name: 'Meta Muse Ember 1.1 (free)',
        description: 'A free model.',
        canonical_slug: 'meta/muse-ember-1.1',
        pricing: { ...ZERO_PRICING },
      }),
      null,
      registry
    );
  assert.ok(ember().tags.includes('regular-free'), JSON.stringify(ember().tags));
  const upEvents = diff([], [ember()], { registry });
  const up = decideAlerts({ events: upEvents, models: [ember()], history: {}, state: {}, now: NOW, registry });
  assert.equal(up.alerts.length, 0, JSON.stringify(up.alerts));

  const downEvents = diff([ember()], [], { registry });
  const down = decideAlerts({ events: downEvents, models: [], history: {}, state: {}, now: NOW, registry });
  assert.equal(down.alerts.length, 0, JSON.stringify(down.alerts));
});

test('回放: intellect-4:free 上架 -> LIMITED_FREE_NEW 且警報', () => {
  const registry = intellectRegistry();
  const cur = [norm(intellectRaw(), null, registry)];
  const events = diff([], cur, { registry });
  assert.ok(types(events).includes('LIMITED_FREE_NEW'), JSON.stringify(types(events)));
  const { alerts } = decideAlerts({ events, models: cur, history: {}, state: {}, now: NOW, registry });
  assert.ok(alerts.length >= 1, 'data-exchange limited-free 上架應警報');
});

test('回放: raven-1 被保留，routing decision_scoring 免費清單含 raven', () => {
  const registry = ravenRegistry();
  assert.equal(isTrackableModel(ravenRaw()), true);
  const raven = norm(ravenRaw(), null, registry);
  const routing = buildRouting([raven], {}, NOW);
  const freeIds = routing.tasks.decision_scoring.free.map(entryId);
  assert.ok(freeIds.includes(RAVEN_ID), JSON.stringify(freeIds));
});

// ---------------------------------------------------------------------------
// 6. decideAlerts
// ---------------------------------------------------------------------------
test('alerts: 常態免費新增不警報', () => {
  const cur = [norm(rawModel({ id: 'vendor/regular:free', canonical_slug: 'vendor/regular', pricing: { ...ZERO_PRICING } }))];
  const events = diff([], cur);
  const { alerts, state } = decideAlerts({
    events, models: cur, history: {}, state: {}, now: NOW, registry: emptyRegistry(),
  });
  assert.equal(alerts.length, 0, JSON.stringify(alerts));
  assert.equal(typeof state, 'object');
});

test('alerts: 常態免費移除不警報', () => {
  const prev = [norm(rawModel({ id: 'vendor/regular:free', canonical_slug: 'vendor/regular', pricing: { ...ZERO_PRICING } }))];
  const events = diff(prev, []);
  const { alerts } = decideAlerts({
    events, models: [], history: {}, state: {}, now: NOW, registry: emptyRegistry(),
  });
  assert.equal(alerts.length, 0, JSON.stringify(alerts));
});

test('alerts: watchlist 下架警報，alert 欄位齊全', () => {
  const registry = registryWith({}, ['vendor/watched']);
  const prev = [norm(rawModel({ id: 'vendor/watched', canonical_slug: 'vendor/watched' }), null, registry)];
  const events = diff(prev, [], { registry });
  const { alerts } = decideAlerts({ events, models: [], history: {}, state: {}, now: NOW, registry });
  assert.ok(alerts.length >= 1, 'watchlist 下架應警報');
  const a = alerts[0];
  for (const k of ['key', 'type', 'modelId', 'title', 'description']) assert.ok(k in a, 'missing alert key: ' + k);
  assert.equal(a.modelId, 'vendor/watched');
});

test('alerts: 進入低價警報，第二次同狀態去重不重複', () => {
  const id = 'vendor/low-model';
  const prev = norm(rawModel({ id, canonical_slug: id, pricing: { prompt: '0.000001', completion: '0.000002' } }));
  const cur = norm(rawModel({ id, canonical_slug: id, pricing: { prompt: '0.0000001', completion: '0.0000002' } }), prev);
  const events = diff([prev], [cur]);
  assert.ok(types(events).includes('PRICE_DROP'), JSON.stringify(types(events)));
  const history = {
    [id]: [
      historyPoint(NOW - 6 * DAY, 0.000001),
      historyPoint(NOW - 5 * DAY, 0.0000012),
      historyPoint(NOW - 4 * DAY, 0.0000009),
      historyPoint(NOW - 3 * DAY, 0.0000011),
      historyPoint(NOW - 2 * DAY, 0.000001),
      historyPoint(NOW - 1 * DAY, 0.00000095),
      historyPoint(NOW, 0.0000001),
    ],
  };
  const first = decideAlerts({ events, models: [cur], history, state: {}, now: NOW, registry: emptyRegistry() });
  assert.ok(first.alerts.length >= 1, '進入低價應警報');
  const second = decideAlerts({
    events, models: [cur], history, state: first.state, now: NOW, registry: emptyRegistry(),
  });
  assert.equal(second.alerts.length, 0, '同狀態第二次應去重: ' + JSON.stringify(second.alerts));
});

test('alerts: 兩態規律停止 >72h 且停高價 -> 警報且去重', () => {
  const id = 'vendor/cyclic-model';
  const LOW = 0.0000002;
  const HIGH = 0.000001;
  // 每 24h 低/高交替 8 次，最後一次變化在 NOW-96h（轉高價），之後停在高價 >72h
  const points = [];
  const seq = [LOW, HIGH, LOW, HIGH, LOW, HIGH, LOW, HIGH];
  seq.forEach((p, i) => points.push(historyPoint(NOW - (264 - i * 24) * HOUR, p)));
  for (const h of [72, 48, 24, 0]) points.push(historyPoint(NOW - h * HOUR, HIGH));
  const cur = norm(rawModel({ id, canonical_slug: id, pricing: { prompt: String(HIGH), completion: String(HIGH * 2) } }));
  const history = { [id]: points };
  const first = decideAlerts({ events: [], models: [cur], history, state: {}, now: NOW, registry: emptyRegistry() });
  assert.ok(first.alerts.length >= 1, '規律停止停高價應警報');
  assert.ok(first.alerts.some((a) => a.modelId === id));
  const second = decideAlerts({
    events: [], models: [cur], history, state: first.state, now: NOW, registry: emptyRegistry(),
  });
  assert.equal(second.alerts.length, 0, '規律停止警報應去重: ' + JSON.stringify(second.alerts));
});

test('alerts: 到期前 48h 內警報且去重', () => {
  const id = 'vendor/limited-model:free';
  const exp = iso(NOW + 24 * HOUR);
  const registry = registryWith({
    [id]: { tags: ['limited-free'], free_until: exp, data_policy: null, watchlist: false },
  });
  const cur = norm(
    rawModel({ id, canonical_slug: 'vendor/limited-model', pricing: { ...ZERO_PRICING }, expiration_date: exp }),
    null,
    registry
  );
  const first = decideAlerts({ events: [], models: [cur], history: {}, state: {}, now: NOW, registry });
  assert.ok(first.alerts.length >= 1, '到期前 24h 應警報');
  const second = decideAlerts({
    events: [], models: [cur], history: {}, state: first.state, now: NOW, registry,
  });
  assert.equal(second.alerts.length, 0, '到期警報應去重: ' + JSON.stringify(second.alerts));
});

test('alerts: 到期 >48h 不警報', () => {
  const id = 'vendor/limited-model:free';
  const exp = iso(NOW + 96 * HOUR);
  const registry = registryWith({
    [id]: { tags: ['limited-free'], free_until: exp, data_policy: null, watchlist: false },
  });
  const cur = norm(
    rawModel({ id, canonical_slug: 'vendor/limited-model', pricing: { ...ZERO_PRICING }, expiration_date: exp }),
    null,
    registry
  );
  const { alerts } = decideAlerts({ events: [], models: [cur], history: {}, state: {}, now: NOW, registry });
  assert.equal(alerts.length, 0, JSON.stringify(alerts));
});

// ---------------------------------------------------------------------------
// 7. buildDiscordMessages
// ---------------------------------------------------------------------------
test('discord: 25 則 alerts、maxMessages=2 -> 不超量、含摘要總數、每則 embeds<=10', () => {
  const alerts = Array.from({ length: 25 }, (_, i) => ({
    key: 'alert-key-' + i,
    type: 'TEST_ALERT',
    modelId: 'vendor/model-x',
    title: 'Test alert',
    description: 'Something happened.',
  }));
  const payloads = buildDiscordMessages(alerts, 2);
  assert.ok(Array.isArray(payloads));
  assert.ok(payloads.length >= 1 && payloads.length <= 2, 'payloads=' + payloads.length);
  for (const p of payloads) {
    assert.ok(Array.isArray(p.embeds), 'payload 應有 embeds 陣列');
    assert.ok(p.embeds.length <= 10, 'embeds=' + p.embeds.length);
  }
  // 標題/modelId/key 都不含 "25"，出現 25 只能來自摘要總數
  assert.ok(JSON.stringify(payloads).includes('25'), '應含摘要總數 25');
});

test('discord: 少量 alerts 每則一個 embed', () => {
  const alerts = [0, 1].map((i) => ({
    key: 'k' + i, type: 'TEST_ALERT', modelId: 'vendor/model-x', title: 'Test alert', description: 'Something happened.',
  }));
  const payloads = buildDiscordMessages(alerts, 5);
  assert.ok(payloads.length >= 1 && payloads.length <= 5);
  const totalEmbeds = payloads.reduce((n, p) => n + (p.embeds ? p.embeds.length : 0), 0);
  assert.equal(totalEmbeds, 2);
});

test('discord: 空 alerts -> 空陣列', () => {
  assert.deepEqual(buildDiscordMessages([], 3), []);
});

// ---------------------------------------------------------------------------
// 8. median / priceState
// ---------------------------------------------------------------------------
test('median: 基本值', () => {
  assert.equal(median([1, 3, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([5, 5, 5]), 5);
  const empty = median([]);
  assert.ok(empty === null || empty === undefined || Number.isNaN(empty), 'empty median: ' + empty);
});

test('priceState: low / high / mid / unknown', () => {
  const values = [50, 10, 40, 20, 30];
  assert.equal(priceState(10, values), 'low');
  assert.equal(priceState(50, values), 'high');
  assert.equal(priceState(30, values), 'mid');
  assert.equal(priceState(10, []), 'unknown');
});

// ---------------------------------------------------------------------------
// 9. parseStealthHtml
// ---------------------------------------------------------------------------
test('parseStealthHtml: 合成 HTML 可解析 stealth 連結、忽略非 stealth', () => {
  const html = [
    '<html><body>',
    '<a href="/models/stealth/tinsel-alpha">Tinsel Alpha</a>',
    '<a href="https://openrouter.ai/models/stealth/quiet-fox">Quiet Fox</a>',
    '<a href="/models/openai/gpt-x">GPT X</a>',
    '</body></html>',
  ].join('\n');
  const entries = parseStealthHtml(html);
  assert.ok(Array.isArray(entries));
  assert.ok(entries.length >= 2, JSON.stringify(entries));
  const tinsel = entries.find((e) => String(e.slug).includes('tinsel-alpha'));
  assert.ok(tinsel, JSON.stringify(entries));
  assert.ok(String(tinsel.name).includes('Tinsel'), JSON.stringify(tinsel));
  assert.ok(!entries.some((e) => String(e.slug).includes('gpt-x')), JSON.stringify(entries));
});

test('parseStealthHtml: 空字串回空陣列不 throw', () => {
  assert.deepEqual(parseStealthHtml(''), []);
  assert.deepEqual(parseStealthHtml('<html><body>no models</body></html>'), []);
});

// ---------------------------------------------------------------------------
// 10. buildRouting
// ---------------------------------------------------------------------------
function routingModels() {
  const registry = ravenRegistry();
  return [
    norm(rawModel({
      id: 'vendor/free-chat:free', name: 'Free Chat', canonical_slug: 'vendor/free-chat',
      description: 'General chat and classification summary model.', pricing: { ...ZERO_PRICING },
    })),
    norm(rawModel({
      id: 'vendor/paid-chat', name: 'Paid Chat', canonical_slug: 'vendor/paid-chat',
      description: 'General chat model.',
    })),
    norm(rawModel({
      id: 'vendor/free-code:free', name: 'Free Code', canonical_slug: 'vendor/free-code',
      description: 'Coding and programming model.', pricing: { ...ZERO_PRICING },
    })),
    norm(rawModel({
      id: 'vendor/code-pro', name: 'Code Pro', canonical_slug: 'vendor/code-pro',
      description: 'Advanced coding and programming model for software engineering.',
      context_length: 200000,
      pricing: { prompt: '0.000003', completion: '0.000006' },
    })),
    norm(rawModel({
      id: 'vendor/long-agent', name: 'Long Agent', canonical_slug: 'vendor/long-agent',
      description: 'Long-running agent tasks with tool use.',
      context_length: 500000,
      pricing: { prompt: '0.000002', completion: '0.000004' },
    })),
    norm(ravenRaw(), null, registry),
  ];
}

test('routing: 結構齊全（generated_at + 五任務 + free/paid/schedule_advice）', () => {
  const routing = buildRouting(routingModels(), {}, NOW);
  assert.ok(routing.generated_at, 'generated_at 應存在');
  for (const task of ['classification_summary', 'chat', 'coding', 'long_agent', 'decision_scoring']) {
    assert.ok(routing.tasks[task], 'missing task: ' + task);
    assert.ok(Array.isArray(routing.tasks[task].free), task + '.free 應為陣列');
    assert.ok(Array.isArray(routing.tasks[task].paid), task + '.paid 應為陣列');
    const advice = routing.tasks[task].schedule_advice;
    assert.ok(
      (typeof advice === 'string' && advice.length > 0) ||
        (advice && typeof advice === 'object' && Object.keys(advice).length > 0),
      task + '.schedule_advice 應存在'
    );
  }
});

test('routing: 免費/付費分開且代表模型入列', () => {
  const models = routingModels();
  const freeIds = new Set(models.filter((m) => m.is_free).map((m) => m.id));
  const paidIds = new Set(models.filter((m) => !m.is_free).map((m) => m.id));
  const routing = buildRouting(models, {}, NOW);
  for (const [taskName, task] of Object.entries(routing.tasks)) {
    for (const id of task.free.map(entryId)) {
      assert.ok(freeIds.has(id), taskName + '.free 含非免費模型: ' + id);
    }
    for (const id of task.paid.map(entryId)) {
      assert.ok(paidIds.has(id), taskName + '.paid 含非付費模型: ' + id);
    }
  }
  assert.ok(routing.tasks.chat.free.map(entryId).includes('vendor/free-chat:free'));
  assert.ok(routing.tasks.coding.paid.map(entryId).includes('vendor/code-pro'));
  assert.ok(routing.tasks.coding.free.map(entryId).includes('vendor/free-code:free'));
  assert.ok(routing.tasks.decision_scoring.free.map(entryId).includes(RAVEN_ID));
  assert.ok(
    routing.tasks.classification_summary.free.length + routing.tasks.classification_summary.paid.length >= 1
  );
  assert.ok(routing.tasks.long_agent.free.length + routing.tasks.long_agent.paid.length >= 1);
});

test('routing: quality_score 為 null', () => {
  const routing = buildRouting(routingModels(), {}, NOW);
  const found = [];
  for (const task of Object.values(routing.tasks)) {
    if ('quality_score' in task) found.push(task.quality_score);
    for (const entry of [...task.free, ...task.paid]) {
      if (entry && typeof entry === 'object' && 'quality_score' in entry) found.push(entry.quality_score);
    }
  }
  assert.ok(found.length >= 1, '應有 quality_score 欄位');
  for (const v of found) assert.equal(v, null);
});

// ---------------------------------------------------------------------------
// 結果
// ---------------------------------------------------------------------------
console.log('---');
if (failures.length) console.log('FAILED: ' + failures.join(' | '));
console.log('PASS ' + pass + ' FAIL ' + fail + ' TOTAL ' + (pass + fail));
process.exit(fail > 0 ? 1 : 0);
