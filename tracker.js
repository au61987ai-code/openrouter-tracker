'use strict';
/**
 * openrouter-tracker
 *
 * 感測器角色：抓 OpenRouter Models API（完整模態）與 Stealth 目錄，
 * 比對 snapshot、產生事件、做機械式分類與狀態式警報，輸出 routing.json。
 * 不註冊帳號、不呼叫模型、不判斷資料政策真偽（那是分析師的工作）。
 *
 * Node 20，無外部依賴，CommonJS。require 時不執行 main。
 * DRY_RUN=1 或 --dry-run：不推 Discord、不寫檔，只印摘要。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MODELS_URL = 'https://openrouter.ai/api/v1/models?output_modalities=all';
const STEALTH_URL = 'https://openrouter.ai/stealth';
const HISTORY_LIMIT = 20000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const parsed = Date.parse(v);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Asia/Taipei（UTC+8，無夏令時間）格式化，不依賴執行環境時區。 */
function formatTaipei(ts) {
  const ms = toMs(ts);
  if (ms == null) return '';
  const d = new Date(ms + 8 * HOUR_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} (Asia/Taipei)`
  );
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex');
}

function providerOf(id) {
  const clean = String(id || '').replace(/^~/, '');
  const idx = clean.indexOf('/');
  return idx > 0 ? clean.slice(0, idx) : clean;
}

function num(v, fallback = null) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 每 token 美元 -> "$x.xxxx" 每百萬 tokens 字串（舊 change_history 格式）。 */
function priceStr(perToken) {
  const n = num(perToken, 0);
  return '$' + (n * 1e6).toFixed(4);
}

/** 解析 "$x.xxxx"（每百萬）或一般數字字串 -> 每 token 美元。 */
function parsePriceStr(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const m = v.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return v.includes('$') ? n / 1e6 : n;
}

function median(values) {
  const sorted = (values || []).filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const rank = (p / 100) * (sortedValues.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sortedValues[lo];
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (rank - lo);
}

/**
 * 目前價格在歷史分佈中的狀態。
 * <=25 百分位 low、>=75 百分位 high、其餘 mid；空或單一值 unknown；
 * 全部同價（無波動）回 mid，避免把穩定價格誤判成低價。
 */
function priceState(current, values) {
  const vals = (values || []).filter((v) => Number.isFinite(v));
  if (!Number.isFinite(current) || vals.length < 2) return 'unknown';
  const sorted = vals.slice().sort((a, b) => a - b);
  if (sorted[0] === sorted[sorted.length - 1]) return 'mid';
  const q25 = percentile(sorted, 25);
  const q75 = percentile(sorted, 75);
  if (current <= q25) return 'low';
  if (current >= q75) return 'high';
  return 'mid';
}

// ---------------------------------------------------------------------------
// 模型判讀：可追蹤 / 免費 / 分類
// ---------------------------------------------------------------------------

function outputModalitiesOf(model) {
  if (!model) return [];
  if (Array.isArray(model.output_modalities) && model.output_modalities.length) {
    return model.output_modalities.map((s) => String(s).toLowerCase());
  }
  const arch = model.architecture || {};
  if (Array.isArray(arch.output_modalities) && arch.output_modalities.length) {
    return arch.output_modalities.map((s) => String(s).toLowerCase());
  }
  return [];
}

function inputModalitiesOf(model) {
  if (!model) return [];
  if (Array.isArray(model.input_modalities) && model.input_modalities.length) {
    return model.input_modalities.map((s) => String(s).toLowerCase());
  }
  const arch = model.architecture || {};
  if (Array.isArray(arch.input_modalities) && arch.input_modalities.length) {
    return arch.input_modalities.map((s) => String(s).toLowerCase());
  }
  return [];
}

function modalityStringOf(model) {
  if (!model) return '';
  if (model.architecture && typeof model.architecture.modality === 'string') {
    return model.architecture.modality;
  }
  if (typeof model.modalities === 'string') return model.modalities;
  return '';
}

/**
 * 是否納入追蹤：輸出含 text 或決策類（decision）才追；
 * 純 image/video/audio 輸出排除（避免假零價格污染）。
 * raven-1 這類決策模型即使 output_modalities 為空也必須涵蓋。
 */
function isTrackableModel(model) {
  if (!model || !model.id) return false;
  const id = String(model.id).replace(/^~/, '');
  if (id.startsWith('langchain/raven-1')) return true;

  const outputs = outputModalitiesOf(model);
  if (outputs.length) {
    return outputs.includes('text') || outputs.includes('decision');
  }
  const modality = modalityStringOf(model);
  if (modality.includes('->')) {
    const out = modality.split('->').pop().toLowerCase();
    return /(^|[^a-z])(text|decision)([^a-z]|$)/.test(out);
  }
  // 無模態資訊：保守保留，不因缺欄位漏追。
  return true;
}

/**
 * 是否完全免費：pricing 所有數值欄位（prompt/completion/image/request/
 * web_search/internal_reasoning 等）皆為 0 才算免費；
 * 任一非零即非免費，即使 id 以 :free 結尾。無 pricing 時才看 :free 後綴。
 */
function isFreeModel(model) {
  if (!model) return false;
  const pricing = model.pricing;
  if (pricing && typeof pricing === 'object') {
    const values = Object.values(pricing)
      .map((v) => num(v))
      .filter((v) => v != null);
    if (values.length) return values.every((v) => v === 0);
  }
  if (typeof model.is_free === 'boolean' && model.prompt_price == null) return model.is_free;
  if (model.prompt_price != null || model.completion_price != null) {
    return num(model.prompt_price, 0) === 0 && num(model.completion_price, 0) === 0 &&
      String(model.id || '').endsWith(':free');
  }
  return String(model.id || '').endsWith(':free');
}

function registryEntry(registry, id) {
  if (!registry || !registry.models) return null;
  return registry.models[id] || null;
}

function isWatchlisted(registry, id) {
  if (!registry) return false;
  if (Array.isArray(registry.watchlist) && registry.watchlist.includes(id)) return true;
  const entry = registryEntry(registry, id);
  return !!(entry && entry.watchlist);
}

/** id/name/canonical 的 token 化比對，避免 "alphabetic" 之類誤判。 */
function hasKeywordToken(text, keyword) {
  const tokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((t) => t === keyword || t.startsWith(keyword) && /^\d+$/.test(t.slice(keyword.length)));
}

const STAGE_KEYWORDS = ['preview', 'beta', 'alpha', 'experimental'];

/**
 * 機械式分類，回傳 tags 陣列。
 * 值域：stealth / preview / beta / alpha / experimental / limited-free /
 * data-exchange / regular-free / alias / batch / watchlist，
 * 另含 decision（決策評分類，供 routing 使用）與 registry 自訂 tags。
 */
function classifyModel(model, registry) {
  const tags = new Set();
  if (!model || !model.id) return [];
  const id = String(model.id);
  const bareId = id.replace(/^~/, '');
  const name = String(model.name || '');
  const description = String(model.description || '');
  const canonical = String(model.canonical_slug || '');
  const entry = registryEntry(registry, id) || registryEntry(registry, bareId);
  const entryTags = entry && Array.isArray(entry.tags) ? entry.tags : [];

  if (bareId.startsWith('stealth/')) tags.add('stealth');
  if (id.startsWith('~')) tags.add('alias');

  // preview/beta/alpha/experimental：id/name/canonical 用 token 比對；
  // description 需較強的搭配（"beta version"、"in beta"、"(preview)"）才算，
  // 避免一般敘述中的普通字誤判。
  for (const kw of STAGE_KEYWORDS) {
    if (
      hasKeywordToken(bareId, kw) ||
      hasKeywordToken(name, kw) ||
      hasKeywordToken(canonical, kw) ||
      new RegExp(`\\b${kw}\\s+(version|model|release|access|stage)\\b`, 'i').test(description) ||
      new RegExp(`\\b(in|currently in)\\s+${kw}\\b`, 'i').test(description) ||
      new RegExp(`\\(${kw}\\)`, 'i').test(description)
    ) {
      tags.add(kw);
    }
  }

  // batch
  if (
    bareId.includes(':batch') ||
    hasKeywordToken(bareId, 'batch') ||
    hasKeywordToken(name, 'batch') ||
    /\bbatch\s+(api|processing|inference|endpoint)\b/i.test(description)
  ) {
    tags.add('batch');
  }

  // 決策評分類
  if (
    bareId.startsWith('langchain/raven-1') ||
    outputModalitiesOf(model).includes('decision') ||
    /\bdecision\s+(scoring|model)\b/i.test(description) ||
    /\bscoring\s+model\b/i.test(description) ||
    entryTags.includes('decision')
  ) {
    tags.add('decision');
  }

  // 資料交換：registry 標記，或描述出現 traces/training/feedback 交換語意。
  // 只提 "trained on" 之類一般敘述不算。
  const dataExchangeByText =
    /\btraces?\b[^.]{0,80}\b(train|training|improve|improving)\b/i.test(description) ||
    /\b(train|training)\b[^.]{0,80}\btraces?\b/i.test(description) ||
    /in exchange for\s+(your\s+)?(data|feedback|traces?|prompts?)/i.test(description) ||
    /\b(feedback|data|prompts?)\b[^.]{0,60}\b(used|use|using)\b[^.]{0,30}\b(train|training|improve)\b/i.test(description) ||
    /\bexchange\b[^.]{0,40}\b(data|feedback|traces?)\b/i.test(description);
  if (entryTags.includes('data-exchange') || dataExchangeByText) tags.add('data-exchange');

  // 限時免費 vs 常態免費
  const free = isFreeModel(model);
  const limitedByText =
    /limited[- ]time\s+free/i.test(description) ||
    /\bfree\s+until\b/i.test(description) ||
    /\bfree\s+for\s+a\s+limited/i.test(description) ||
    /\btemporarily\s+free\b/i.test(description) ||
    /\bfree\s+access\s+until\b/i.test(description) ||
    /\bpromotional\s+free\b/i.test(description);
  const hasExpiration = !!(model.expiration_date || (entry && entry.free_until));
  const limited =
    free &&
    (entryTags.includes('limited-free') || hasExpiration || limitedByText || tags.has('data-exchange'));
  if (limited) {
    tags.add('limited-free');
  } else if (free && !tags.has('stealth')) {
    // stealth 匿名預覽不算常態免費；其餘全零價 / :free 且非限時者為常態免費。
    tags.add('regular-free');
  }

  if (isWatchlisted(registry, id) || isWatchlisted(registry, bareId)) tags.add('watchlist');

  // registry 自訂 tags 直接併入（limited-free/beta/decision 等人工標記）。
  for (const t of entryTags) {
    if (typeof t === 'string' && t) tags.add(t);
  }
  // registry 標了 limited-free 就不該同時是 regular-free。
  if (tags.has('limited-free')) tags.delete('regular-free');

  return [...tags];
}

// ---------------------------------------------------------------------------
// normalizeModel：API 模型 -> snapshot 模型（舊欄位相容 + 新欄位）
// ---------------------------------------------------------------------------

function normalizeModel(model, prev, now, registry) {
  const nowMs = toMs(now) != null ? toMs(now) : Date.now();
  const id = String(model.id);
  const pricing = model.pricing && typeof model.pricing === 'object' ? { ...model.pricing } : {};
  const promptPrice = num(pricing.prompt, num(model.prompt_price, 0));
  const completionPrice = num(pricing.completion, num(model.completion_price, 0));
  const description = String(model.description || '');
  const descriptionHash = sha256(description);
  const inputModalities = inputModalitiesOf(model);
  const outputModalities = outputModalitiesOf(model);
  const modalities =
    modalityStringOf(model) ||
    `${inputModalities.join('+') || 'text'}->${outputModalities.join('+') || 'text'}`;
  const registryInfo =
    registryEntry(registry, id) || registryEntry(registry, id.replace(/:(free|batch)$/, ''));
  const expirationDate =
    model.expiration_date != null
      ? model.expiration_date
      : registryInfo && registryInfo.free_until
        ? registryInfo.free_until
        : null;
  const canonicalSlug =
    model.canonical_slug || id.replace(/^~/, '').replace(/:(free|batch)$/, '');
  const contextLength = num(model.context_length, null);

  // last_updated 只在實質變動（價格/到期/描述/context/alias）或新模型時更新。
  // prev 缺新欄位視為未知，不因此誤判變動。
  const reasons = [];
  if (!prev) {
    reasons.push('new_model');
  } else {
    if (num(prev.prompt_price) !== promptPrice || num(prev.completion_price) !== completionPrice) {
      reasons.push('price_change');
    }
    if ('expiration_date' in prev && (prev.expiration_date || null) !== expirationDate) {
      reasons.push('expiration_change');
    }
    const prevHash =
      prev.description_hash || (prev.description != null ? sha256(prev.description) : null);
    if (prevHash && prevHash !== descriptionHash) reasons.push('description_change');
    if (prev.context_length != null && num(prev.context_length) !== contextLength) {
      reasons.push('context_change');
    }
    if ('canonical_slug' in prev && prev.canonical_slug && prev.canonical_slug !== canonicalSlug) {
      reasons.push('alias_change');
    }
  }
  const changed = reasons.length > 0;
  const lastUpdated = changed ? nowMs : toMs(prev && prev.last_updated) != null ? toMs(prev.last_updated) : nowMs;

  return {
    // 舊欄位（相容既有 snapshot / 儀表板）
    id,
    name: model.name || id,
    created: model.created != null ? model.created : prev && prev.created != null ? prev.created : null,
    prompt_price: promptPrice,
    completion_price: completionPrice,
    context_length: contextLength,
    modalities,
    description,
    last_updated: lastUpdated,
    last_updated_str: formatTaipei(lastUpdated),
    last_change_reason: changed ? reasons.join('+') : (prev && prev.last_change_reason) || 'no_change',
    first_seen: prev && prev.first_seen != null ? prev.first_seen : nowMs,
    // 新欄位
    expiration_date: expirationDate,
    description_hash: descriptionHash,
    input_modalities: inputModalities,
    output_modalities: outputModalities,
    supported_parameters: Array.isArray(model.supported_parameters)
      ? [...model.supported_parameters]
      : [],
    pricing,
    canonical_slug: canonicalSlug,
    top_provider: model.top_provider && typeof model.top_provider === 'object'
      ? { ...model.top_provider }
      : null,
    tags: classifyModel(model, registry),
    is_free: isFreeModel(model),
    provider: providerOf(id),
  };
}

// ---------------------------------------------------------------------------
// Stealth 目錄 HTML 容錯解析
// ---------------------------------------------------------------------------

function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function prettifySlug(slug) {
  return slug
    .replace(/^stealth\//, '')
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * 從 stealth 目錄頁 HTML 解析條目 [{slug, name}]，slug 形如 "stealth/tinsel-alpha"。
 * 優先抓 /models/stealth/<slug> 連結與其文字；抓不到時退而掃描內文中的
 * stealth/<slug> 字樣。非 stealth 連結一律忽略；空輸入回空陣列。
 */
function parseStealthHtml(html) {
  if (!html || typeof html !== 'string') return [];
  const bySlug = new Map();

  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = decodeEntities(m[1]);
    const slugMatch = href.match(/(?:^|\/)models\/(stealth\/[a-z0-9][a-z0-9._-]*)/i) ||
      href.match(/^\/?(stealth\/[a-z0-9][a-z0-9._-]*)/i);
    if (!slugMatch) continue;
    const slug = slugMatch[1].toLowerCase().replace(/\/$/, '');
    const name = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
    if (!bySlug.has(slug) || (name && bySlug.get(slug).name === prettifySlug(slug))) {
      bySlug.set(slug, { slug, name: name || prettifySlug(slug) });
    }
  }

  if (bySlug.size === 0) {
    const textRe = /\b(stealth\/[a-z0-9][a-z0-9._-]*)/gi;
    while ((m = textRe.exec(html)) !== null) {
      const slug = m[1].toLowerCase();
      if (!bySlug.has(slug)) bySlug.set(slug, { slug, name: prettifySlug(slug) });
    }
  }

  return [...bySlug.values()];
}

// ---------------------------------------------------------------------------
// diffSnapshots：prev vs current -> 事件陣列
// ---------------------------------------------------------------------------

function modelsToMap(models) {
  const map = new Map();
  if (!models) return map;
  if (Array.isArray(models)) {
    for (const model of models) {
      if (model && model.id) map.set(String(model.id), model);
    }
  } else if (typeof models === 'object') {
    for (const [key, model] of Object.entries(models)) {
      if (model && typeof model === 'object') map.set(String(model.id || key), model);
    }
  }
  return map;
}

function tagsOf(model, registry) {
  if (model && Array.isArray(model.tags) && model.tags.length) return model.tags;
  return classifyModel(model, registry);
}

const FIELD_NAMES = {
  prompt_price: '輸入價格',
  completion_price: '輸出價格',
  expiration_date: '到期日',
  description: '描述',
  context_length: '上下文長度',
  canonical_slug: '別名目標',
  model: '模型',
  stealth: 'Stealth 目錄',
  limited_free: '限時免費',
};

/**
 * 比對前後 snapshot，產生事件。
 * prevModels/currentModels 可為陣列或 {id: model} map。
 * ctx: {now（毫秒）, registry, stealthEntries, prevStealthEntries}
 * 事件保留舊欄位（oldVal/newVal 價格為 "$x.xxxx" 每百萬 tokens）並加 tags。
 * prev 缺新欄位時視為未知，不誤報 DESCRIPTION/EXPIRATION/ALIAS 變化。
 */
function diffSnapshots(prevModels, currentModels, ctx = {}) {
  const now = toMs(ctx.now) != null ? toMs(ctx.now) : Date.now();
  const registry = ctx.registry || { models: {}, watchlist: [] };
  const prevMap = modelsToMap(prevModels);
  const curMap = modelsToMap(currentModels);
  const events = [];
  const usedIds = new Set();

  function pushEvent(model, changeType, field, oldVal, newVal, extra = {}) {
    const modelId = extra.modelId || (model && model.id) || '';
    let id = `${now}-${modelId}-${changeType}-${field}`;
    let suffix = 2;
    while (usedIds.has(id)) id = `${now}-${modelId}-${changeType}-${field}-${suffix++}`;
    usedIds.add(id);
    const event = {
      id,
      timestamp: now,
      timeStr: formatTaipei(now),
      modelId,
      modelName: extra.modelName || (model && model.name) || modelId,
      provider: (model && model.provider) || providerOf(modelId),
      changeType,
      field,
      fieldName: FIELD_NAMES[field] || field,
      oldVal: oldVal === undefined ? null : oldVal,
      newVal: newVal === undefined ? null : newVal,
      diffStr: extra.diffStr || '',
      percentStr: extra.percentStr || '',
      tags: extra.tags || (model ? tagsOf(model, registry) : []),
    };
    events.push(event);
    return event;
  }

  function priceEvent(model, field, oldPrice, newPrice) {
    const diff = newPrice - oldPrice;
    const percent =
      oldPrice !== 0 ? `${diff >= 0 ? '+' : ''}${((diff / oldPrice) * 100).toFixed(2)}%` : 'N/A';
    pushEvent(
      model,
      diff > 0 ? 'PRICE_HIKE' : 'PRICE_DROP',
      field,
      priceStr(oldPrice),
      priceStr(newPrice),
      {
        diffStr: `${diff >= 0 ? '+' : '-'}$${Math.abs(diff * 1e6).toFixed(4)}`,
        percentStr: percent,
      }
    );
  }

  const stealthEntries = Array.isArray(ctx.stealthEntries) ? ctx.stealthEntries : [];
  const prevStealthEntries = Array.isArray(ctx.prevStealthEntries) ? ctx.prevStealthEntries : [];
  const stealthSlugs = new Set(stealthEntries.map((e) => String(e.slug || e.id || '')));
  const prevStealthSlugs = new Set(prevStealthEntries.map((e) => String(e.slug || e.id || '')));
  const stealthName = (entries, slug) => {
    const found = entries.find((e) => String(e.slug || e.id || '') === slug);
    return (found && found.name) || prettifySlug(slug);
  };

  // --- Stealth 目錄新增 ---
  const stealthNewEmitted = new Set();
  for (const slug of stealthSlugs) {
    if (!slug || prevStealthSlugs.has(slug)) continue;
    const model = curMap.get(slug) || null;
    pushEvent(model, 'STEALTH_NEW', 'stealth', null, slug, {
      modelId: slug,
      modelName: stealthName(stealthEntries, slug),
      tags: model ? tagsOf(model, registry) : ['stealth'],
    });
    stealthNewEmitted.add(slug);
  }
  // 目錄沒抓到、但模型本身是新上架的 stealth，也算 STEALTH_NEW。
  for (const [id, model] of curMap) {
    if (prevMap.has(id) || stealthNewEmitted.has(id)) continue;
    if (tagsOf(model, registry).includes('stealth')) {
      pushEvent(model, 'STEALTH_NEW', 'stealth', null, id);
      stealthNewEmitted.add(id);
    }
  }

  // --- Stealth 揭曉/結束：目錄條目消失且模型不在目錄，或 stealth 模型下架 ---
  const stealthEndedEmitted = new Set();
  for (const slug of prevStealthSlugs) {
    if (!slug || stealthSlugs.has(slug) || curMap.has(slug)) continue;
    pushEvent(prevMap.get(slug) || null, 'STEALTH_REVEALED_OR_ENDED', 'stealth', slug, null, {
      modelId: slug,
      modelName: stealthName(prevStealthEntries, slug),
      tags: prevMap.has(slug) ? tagsOf(prevMap.get(slug), registry) : ['stealth'],
    });
    stealthEndedEmitted.add(slug);
  }
  for (const [id, model] of prevMap) {
    if (curMap.has(id) || stealthEndedEmitted.has(id)) continue;
    if (tagsOf(model, registry).includes('stealth')) {
      pushEvent(model, 'STEALTH_REVEALED_OR_ENDED', 'stealth', id, null);
      stealthEndedEmitted.add(id);
    }
  }

  // --- 新增模型 ---
  for (const [id, model] of curMap) {
    if (prevMap.has(id)) continue;
    pushEvent(model, 'NEW_MODEL', 'model', null, model.name || id);
    if (tagsOf(model, registry).includes('limited-free')) {
      pushEvent(model, 'LIMITED_FREE_NEW', 'limited_free', null, id);
    }
  }

  // --- 下架模型 ---
  for (const [id, model] of prevMap) {
    if (curMap.has(id)) continue;
    pushEvent(model, 'REMOVED', 'model', model.name || id, null);
    if (tagsOf(model, registry).includes('limited-free')) {
      pushEvent(model, 'LIMITED_FREE_ENDED', 'limited_free', id, null);
    }
  }

  // --- 既有模型變化 ---
  for (const [id, cur] of curMap) {
    const prev = prevMap.get(id);
    if (!prev) continue;
    const prevTags = tagsOf(prev, registry);
    const curTags = tagsOf(cur, registry);

    for (const field of ['prompt_price', 'completion_price']) {
      const oldPrice = num(prev[field]);
      const newPrice = num(cur[field]);
      if (oldPrice != null && newPrice != null && oldPrice !== newPrice) {
        priceEvent(cur, field, oldPrice, newPrice);
      }
    }

    if ('expiration_date' in prev && (prev.expiration_date || null) !== (cur.expiration_date || null)) {
      pushEvent(cur, 'EXPIRATION_CHANGE', 'expiration_date',
        prev.expiration_date || null, cur.expiration_date || null);
    }

    const prevHash =
      prev.description_hash || (prev.description != null ? sha256(prev.description) : null);
    const curHash =
      cur.description_hash || (cur.description != null ? sha256(cur.description) : null);
    if (prevHash && curHash && prevHash !== curHash) {
      pushEvent(cur, 'DESCRIPTION_CHANGE', 'description', prevHash, curHash);
    }

    if (prev.context_length != null && cur.context_length != null &&
        num(prev.context_length) !== num(cur.context_length)) {
      pushEvent(cur, 'CONTEXT_CHANGE', 'context_length',
        num(prev.context_length), num(cur.context_length), {
          diffStr: `${num(cur.context_length) - num(prev.context_length) >= 0 ? '+' : ''}` +
            `${num(cur.context_length) - num(prev.context_length)}`,
        });
    }

    if ('canonical_slug' in prev && prev.canonical_slug && cur.canonical_slug &&
        prev.canonical_slug !== cur.canonical_slug) {
      pushEvent(cur, 'ALIAS_CHANGE', 'canonical_slug', prev.canonical_slug, cur.canonical_slug);
    }

    // 限時免費身分變化（仍在架）：新獲得 -> NEW；失去/轉付費 -> ENDED。
    // prev 沒有 tags 欄位（舊 snapshot）時 tagsOf 以分類推估，registry 標記仍有效。
    const wasLimited = prevTags.includes('limited-free');
    const isLimited = curTags.includes('limited-free');
    if (!wasLimited && isLimited && Array.isArray(prev.tags)) {
      pushEvent(cur, 'LIMITED_FREE_NEW', 'limited_free', null, id);
    } else if (wasLimited && !isLimited) {
      pushEvent(cur, 'LIMITED_FREE_ENDED', 'limited_free', id, null);
    }
  }

  return events;
}

// ---------------------------------------------------------------------------
// 價格歷史：同時支援兩種形狀
//   (1) map {modelId: [{timestamp, prompt_price, ...}]}（價格為每 token 美元）
//   (2) change_history 事件陣列 [{modelId, field, oldVal, newVal, timestamp}]
//       prompt 價格點取 field='prompt_price' 事件的 newVal（"$x.xxxx" 每百萬）
// ---------------------------------------------------------------------------

function historyByModel(history) {
  const byModel = new Map();
  const ensure = (id) => {
    if (!byModel.has(id)) {
      byModel.set(id, { points: [], eventTimes: [], extraPrices: [] });
    }
    return byModel.get(id);
  };

  if (Array.isArray(history)) {
    for (const event of history) {
      if (!event || event.field !== 'prompt_price' || !event.modelId) continue;
      const ts = toMs(event.timestamp);
      const price = parsePriceStr(event.newVal);
      if (ts == null || price == null) continue;
      const bucket = ensure(String(event.modelId));
      bucket.points.push({ timestamp: ts, prompt_price: price });
      bucket.eventTimes.push(ts);
      const oldPrice = parsePriceStr(event.oldVal);
      if (oldPrice != null) bucket.extraPrices.push(oldPrice);
    }
  } else if (history && typeof history === 'object') {
    for (const [id, points] of Object.entries(history)) {
      if (!Array.isArray(points)) continue;
      const bucket = ensure(String(id));
      for (const point of points) {
        if (!point || typeof point !== 'object') continue;
        const ts = toMs(point.timestamp != null ? point.timestamp : point.time != null ? point.time : point.date);
        let price = null;
        if (point.prompt_price != null) price = num(point.prompt_price);
        else if (point.price != null) price = num(point.price);
        else if (point.value != null) price = num(point.value);
        else if (point.prompt != null) price = num(point.prompt);
        else if (point.pricing && point.pricing.prompt != null) price = num(point.pricing.prompt);
        if (ts == null || price == null) continue;
        bucket.points.push({ timestamp: ts, prompt_price: price });
      }
    }
  }

  for (const bucket of byModel.values()) {
    bucket.points.sort((a, b) => a.timestamp - b.timestamp);
    bucket.eventTimes.sort((a, b) => a - b);
  }
  return byModel;
}

function promptPriceOf(model) {
  if (!model) return null;
  if (model.prompt_price != null) return num(model.prompt_price);
  if (model.pricing && model.pricing.prompt != null) return num(model.pricing.prompt);
  return null;
}

// ---------------------------------------------------------------------------
// decideAlerts：狀態式警報 + 去重
// ---------------------------------------------------------------------------

/**
 * 規則：
 * - stealth / 限時免費新增或結束、watchlist 下架、
 *   REMOVED 且 tags 含 stealth/limited-free/watchlist -> 警報
 * - 進入低價（近 14 天 prompt 價分佈，mid/high -> low 轉換才推）
 * - 兩態規律停止（distinct 價 <=3、事件 >=6、最後變動 >72h 且停在高價位）
 * - 到期前 48h（expiration_date 或 registry free_until）
 * 常態免費新增/移除不警報；日常 PRICE_HIKE/DROP 本身不警報。
 * models 為 normalize 後 snapshot 物件 map（或陣列）；events 可為空，
 * 到期/規律停止/低價為狀態型檢查，不依賴本輪事件。
 * state 會被複製後更新回傳，不修改傳入物件。
 */
function decideAlerts({ events = [], models = {}, history = {}, state = {}, now, registry } = {}) {
  const nowMs = toMs(now) != null ? toMs(now) : Date.now();
  const reg = registry || { models: {}, watchlist: [] };
  const nextState = JSON.parse(JSON.stringify(state || {}));
  if (!nextState.price_state || typeof nextState.price_state !== 'object') nextState.price_state = {};
  if (!nextState.regime_stopped || typeof nextState.regime_stopped !== 'object') nextState.regime_stopped = {};
  if (!nextState.expiry_alerted || typeof nextState.expiry_alerted !== 'object') nextState.expiry_alerted = {};

  const alerts = [];
  const emittedGroups = new Set();
  function addAlert(group, type, modelId, title, description) {
    if (emittedGroups.has(group)) return;
    emittedGroups.add(group);
    alerts.push({ key: `${type}:${modelId}`, type, modelId, title, description });
  }

  // --- 事件型警報（具體類型優先，避免同一模型重複推） ---
  const priority = {
    STEALTH_NEW: 0, LIMITED_FREE_NEW: 1, STEALTH_REVEALED_OR_ENDED: 2,
    LIMITED_FREE_ENDED: 3, NEW_MODEL: 4, REMOVED: 5,
  };
  const sortedEvents = [...(events || [])].sort(
    (a, b) => (priority[a.changeType] != null ? priority[a.changeType] : 99) -
              (priority[b.changeType] != null ? priority[b.changeType] : 99)
  );
  for (const event of sortedEvents) {
    const modelId = String(event.modelId || '');
    const name = event.modelName || modelId;
    const tags = Array.isArray(event.tags) ? event.tags : [];
    switch (event.changeType) {
      case 'STEALTH_NEW':
        addAlert(`stealth-new:${modelId}`, 'STEALTH_NEW', modelId,
          `🕵️ 新 Stealth 模型：${name}`,
          `${modelId} 出現在 Stealth 目錄。目錄存在不代表仍可呼叫，請交叉確認公開目錄與價格。`);
        break;
      case 'STEALTH_REVEALED_OR_ENDED':
        addAlert(`ended:${modelId}`, 'STEALTH_REVEALED_OR_ENDED', modelId,
          `🕵️ Stealth 結束/揭曉：${name}`,
          `${modelId} 已離開 Stealth 目錄或下架，可能已揭曉為實名模型或結束測試，請查證後繼模型。`);
        break;
      case 'LIMITED_FREE_NEW':
        addAlert(`limited-new:${modelId}`, 'LIMITED_FREE_NEW', modelId,
          `🎁 限時免費新增：${name}`,
          `${modelId} 進入限時免費（tags: ${tags.join(', ') || 'limited-free'}）。呼叫前請確認期限與資料政策。`);
        break;
      case 'LIMITED_FREE_ENDED':
        addAlert(`ended:${modelId}`, 'LIMITED_FREE_ENDED', modelId,
          `⌛ 限時免費結束：${name}`,
          `${modelId} 的限時免費已結束（下架、轉付費或移除標記）。`);
        break;
      case 'NEW_MODEL':
        if (tags.includes('stealth')) {
          addAlert(`stealth-new:${modelId}`, 'STEALTH_NEW', modelId,
            `🕵️ 新 Stealth 模型：${name}`, `${modelId} 新上架（stealth）。`);
        } else if (tags.includes('limited-free')) {
          addAlert(`limited-new:${modelId}`, 'LIMITED_FREE_NEW', modelId,
            `🎁 限時免費新增：${name}`, `${modelId} 新上架且為限時免費。呼叫前請確認期限與資料政策。`);
        }
        break;
      case 'REMOVED':
        if (tags.includes('stealth') || tags.includes('limited-free') || tags.includes('watchlist') ||
            isWatchlisted(reg, modelId)) {
          addAlert(`ended:${modelId}`, 'REMOVED', modelId,
            `🚫 關注模型下架：${name}`,
            `${modelId} 已下架（tags: ${tags.join(', ') || 'watchlist'}）。`);
        }
        break;
      default:
        break; // PRICE_HIKE/DROP 等日常事件本身不警報
    }
  }

  const modelMap = modelsToMap(models);
  const historyMap = historyByModel(history);

  // --- 狀態型檢查：低價轉換 / 規律停止 / 到期 ---
  for (const [id, model] of modelMap) {
    const currentPrice = promptPriceOf(model);
    const bucket = historyMap.get(id);
    const points = bucket ? bucket.points : [];

    if (currentPrice != null && currentPrice > 0 && points.length) {
      // 進入低價：近 14 天分佈（含現價）
      const recent = points.filter((p) => p.timestamp >= nowMs - 14 * DAY_MS);
      const values = recent.map((p) => p.prompt_price);
      if (!values.includes(currentPrice)) values.push(currentPrice);
      const currentState = priceState(currentPrice, values);
      if (currentState !== 'unknown') {
        const previousState = nextState.price_state[id];
        let transitioned = false;
        if (previousState === 'mid' || previousState === 'high') {
          transitioned = currentState === 'low';
        } else if (previousState == null && currentState === 'low' && recent.length >= 4) {
          // 無既存狀態時，用「上一個價格點」推估先前狀態：
          // 先前在 mid/high、現在 low 才算剛進入，避免首次執行把長期低價誤推。
          const priorPoints = recent.filter(
            (p) => p.timestamp < nowMs || p.prompt_price !== currentPrice
          );
          if (priorPoints.length >= 3) {
            const priorPrice = priorPoints[priorPoints.length - 1].prompt_price;
            const priorState = priceState(priorPrice, values);
            transitioned = priorState === 'mid' || priorState === 'high';
          }
        }
        if (transitioned) {
          addAlert(`low-price:${id}`, 'LOW_PRICE', id,
            `📉 進入低價：${model.name || id}`,
            `${id} 輸入價 ${priceStr(currentPrice)}/M tokens，進入近 14 天低價區（<=25 百分位）。` +
            `近 14 天中位 ${priceStr(median(values))}/M。`);
        }
        nextState.price_state[id] = currentState;
      }

      // 兩態規律停止：近 30 天 distinct 價 <=3、變動事件 >=6、
      // 最後一次變動 >72h 前、且現價停在高價位。
      const regimePoints = points.filter((p) => p.timestamp >= nowMs - 30 * DAY_MS);
      if (regimePoints.length) {
        const distinct = new Set(regimePoints.map((p) => p.prompt_price));
        if (bucket) for (const p of bucket.extraPrices) distinct.add(p);
        distinct.add(currentPrice);

        let changeTimes;
        if (bucket && bucket.eventTimes.length) {
          changeTimes = bucket.eventTimes.filter((t) => t >= nowMs - 30 * DAY_MS);
        } else {
          changeTimes = [];
          for (let i = 0; i < regimePoints.length; i++) {
            if (i === 0 || regimePoints[i].prompt_price !== regimePoints[i - 1].prompt_price) {
              changeTimes.push(regimePoints[i].timestamp);
            }
          }
        }
        const lastChange = changeTimes.length ? changeTimes[changeTimes.length - 1] : null;
        const stored = nextState.regime_stopped[id];

        // 恢復變動（警報後又出現新變動）-> 清除去重狀態
        if (stored && lastChange != null && stored.last_change_at != null &&
            lastChange > stored.last_change_at) {
          delete nextState.regime_stopped[id];
        }

        const values30 = regimePoints.map((p) => p.prompt_price);
        if (!values30.includes(currentPrice)) values30.push(currentPrice);
        const atHigh =
          priceState(currentPrice, values30) === 'high' ||
          currentPrice >= Math.max(...values30);
        const stopped =
          distinct.size >= 2 && distinct.size <= 3 &&
          changeTimes.length >= 6 &&
          lastChange != null && nowMs - lastChange > 72 * HOUR_MS &&
          atHigh;
        if (stopped && !nextState.regime_stopped[id]) {
          addAlert(`regime-stopped:${id}`, 'REGIME_STOPPED', id,
            `⏸️ 價格規律停止：${model.name || id}`,
            `${id} 原本在 ${distinct.size} 個價位間規律切換（近 30 天 ${changeTimes.length} 次變動），` +
            `但已 ${Math.floor((nowMs - lastChange) / HOUR_MS)} 小時無變動且停在高價 ${priceStr(currentPrice)}/M。` +
            `夜間批次等低價的策略可能失效，請改用備援模型。`);
          nextState.regime_stopped[id] = {
            alerted_at: nowMs,
            last_change_at: lastChange,
            price: currentPrice,
          };
        }
      }
    }

    // 到期前 48h
    const entry = registryEntry(reg, id);
    const expiryRaw = model.expiration_date || (entry && entry.free_until) || null;
    const expiryMs = toMs(expiryRaw);
    if (expiryMs != null) {
      const remaining = expiryMs - nowMs;
      if (remaining <= 48 * HOUR_MS && remaining > -24 * HOUR_MS) {
        const dedupeKey = `${id}:${new Date(expiryMs).toISOString()}`;
        if (!nextState.expiry_alerted[dedupeKey]) {
          const hours = Math.max(0, Math.round(remaining / HOUR_MS));
          addAlert(`expiry:${dedupeKey}`, 'EXPIRY_SOON', id,
            `⏰ 即將到期：${model.name || id}`,
            `${id} 將於 ${formatTaipei(expiryMs)} 到期（約 ${hours} 小時後）。` +
            `請提前切換備援模型或確認是否延長。`);
          nextState.expiry_alerted[dedupeKey] = nowMs;
        }
      }
    }
  }

  nextState.updated_at = nowMs;
  return { alerts, state: nextState };
}

// ---------------------------------------------------------------------------
// buildDiscordMessages
// ---------------------------------------------------------------------------

const ALERT_COLORS = {
  STEALTH_NEW: 0x9b59b6,
  STEALTH_REVEALED_OR_ENDED: 0x9b59b6,
  LIMITED_FREE_NEW: 0x2ecc71,
  LIMITED_FREE_ENDED: 0xe67e22,
  REMOVED: 0xe74c3c,
  LOW_PRICE: 0x3498db,
  REGIME_STOPPED: 0xf1c40f,
  EXPIRY_SOON: 0xe67e22,
};

function truncate(text, max) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

/**
 * alerts -> Discord webhook payload 陣列，每則最多 10 embeds、總數不超過
 * maxMessages。超過上限時改發一則摘要（列前幾筆 + 總數），不靜默截斷。
 */
function buildDiscordMessages(alerts, maxMessages = 3) {
  const list = Array.isArray(alerts) ? alerts : [];
  if (list.length === 0) return [];
  const cap = Math.max(1, Math.floor(maxMessages) || 3);

  if (list.length > cap * 10) {
    const shown = list.slice(0, 10);
    const lines = shown.map(
      (a) => `• [${a.type}] ${a.title}（${a.modelId}）`
    );
    return [{
      embeds: [{
        title: truncate(`📋 警報摘要：共 ${list.length} 則`, 256),
        description: truncate(
          `本輪共 ${list.length} 則警報，超過單次推播上限，改發摘要。以下列出前 ${shown.length} 則，` +
          `其餘 ${list.length - shown.length} 則請查 change_history.json：\n` + lines.join('\n'),
          4096
        ),
        color: 0x95a5a6,
      }],
    }];
  }

  const payloads = [];
  for (let i = 0; i < list.length; i += 10) {
    const chunk = list.slice(i, i + 10);
    payloads.push({
      embeds: chunk.map((a) => ({
        title: truncate(a.title || a.type, 256),
        description: truncate(
          a.description && a.description.includes(a.modelId)
            ? a.description
            : `${a.modelId}\n${a.description || ''}`,
          4096
        ),
        color: ALERT_COLORS[a.type] != null ? ALERT_COLORS[a.type] : 0x95a5a6,
        footer: { text: truncate(a.key || a.type || '', 2048) },
      })),
    });
  }
  return payloads.slice(0, cap);
}

// ---------------------------------------------------------------------------
// buildRouting：性價比 Agent 路由表
// ---------------------------------------------------------------------------

const TASK_SCHEDULE_ADVICE = {
  classification_summary:
    '批次分類/摘要優先排台灣夜間批次（約 00:00–06:00 Asia/Taipei 較易碰到低價）；即時任務用目前低價狀態模型並備妥備援鏈。',
  chat:
    '即時對話用目前低價狀態的模型與備援鏈；可延後的對話摘要改排台灣夜間批次。',
  coding:
    '互動式程式協助即時使用；大量批次改版/掃描排台灣夜間批次，並先確認模型仍在低價狀態。',
  long_agent:
    '長程 Agent 任務優先排台灣夜間批次啟動，避開高價時段；啟動前確認工具支援與上下文足夠，並設成本上限。',
  decision_scoring:
    '決策評分多為批次，排台灣夜間批次；限時免費模型到期前先切換備援，不要等到期才換。',
};

function routingEntry(model, historyMap, nowMs) {
  const id = String(model.id);
  const promptPerToken = promptPriceOf(model);
  const completionPerToken =
    model.completion_price != null
      ? num(model.completion_price)
      : model.pricing && model.pricing.completion != null
        ? num(model.pricing.completion)
        : null;
  const bucket = historyMap.get(id);
  const recent = bucket
    ? bucket.points.filter((p) => p.timestamp >= nowMs - 14 * DAY_MS)
    : [];
  const recentValues = recent.map((p) => p.prompt_price);
  const stateValues = promptPerToken != null && !recentValues.includes(promptPerToken)
    ? [...recentValues, promptPerToken]
    : recentValues;
  const median14 = recentValues.length ? median(recentValues) : null;
  return {
    model_id: id,
    name: model.name || id,
    prompt_per_m: promptPerToken != null ? promptPerToken * 1e6 : null,
    completion_per_m: completionPerToken != null ? completionPerToken * 1e6 : null,
    context_length: num(model.context_length, null),
    tools: Array.isArray(model.supported_parameters)
      ? model.supported_parameters.includes('tools')
      : false,
    price_state: promptPerToken != null ? priceState(promptPerToken, stateValues) : 'unknown',
    median_14d_prompt_per_m: median14 != null ? median14 * 1e6 : null,
    quality_score: null,
    quality_note: '未評測',
    tags: Array.isArray(model.tags) ? model.tags : classifyModel(model, null),
    expiration_date: model.expiration_date || null,
  };
}

/**
 * 依任務類型給免費/付費分開的推薦清單（各前 3，依價格排序）。
 * 品質分數一律 null（未評測），不用價格冒充性價比。
 * alias（底層可能切換）、batch、stealth（未知身分）不列入推薦。
 */
function buildRouting(models, history, now) {
  const nowMs = toMs(now) != null ? toMs(now) : Date.now();
  const historyMap = historyByModel(history || {});
  const all = [...modelsToMap(models).values()].filter((model) => {
    const tags = Array.isArray(model.tags) ? model.tags : classifyModel(model, null);
    return !tags.includes('alias') && !tags.includes('batch') && !tags.includes('stealth');
  });

  const entries = all.map((model) => ({
    model,
    entry: routingEntry(model, historyMap, nowMs),
    tags: Array.isArray(model.tags) ? model.tags : classifyModel(model, null),
    free: typeof model.is_free === 'boolean' ? model.is_free : isFreeModel(model),
  }));

  const isTextOutput = (e) => {
    const outputs = outputModalitiesOf(e.model);
    if (outputs.length) return outputs.includes('text');
    return !e.tags.includes('decision');
  };
  const textOf = (e) =>
    `${e.model.id} ${e.model.name || ''} ${e.model.description || ''}`.toLowerCase();
  const codingKeyword = (e) =>
    /\b(cod(e|ing)|program(ming)?|software|developer)\b/.test(textOf(e)) ||
    /程式|編程/.test(textOf(e));

  const filters = {
    classification_summary: (e) =>
      (isTextOutput(e) || e.tags.includes('decision')) &&
      (e.entry.context_length == null || e.entry.context_length >= 8000),
    chat: (e) => isTextOutput(e) && !e.tags.includes('decision'),
    coding: (e) =>
      isTextOutput(e) &&
      (codingKeyword(e) || (e.entry.context_length != null && e.entry.context_length >= 128000)),
    long_agent: (e) =>
      isTextOutput(e) && e.entry.tools &&
      e.entry.context_length != null && e.entry.context_length >= 128000,
    decision_scoring: (e) =>
      e.tags.includes('decision') ||
      String(e.model.id).replace(/^~/, '').startsWith('langchain/raven-1') ||
      /\b(scoring|decision|classification)\b/.test(textOf(e)),
  };

  const byPrice = (a, b) => {
    const pa = a.entry.prompt_per_m != null ? a.entry.prompt_per_m : Infinity;
    const pb = b.entry.prompt_per_m != null ? b.entry.prompt_per_m : Infinity;
    if (pa !== pb) return pa - pb;
    const ca = a.entry.completion_per_m != null ? a.entry.completion_per_m : Infinity;
    const cb = b.entry.completion_per_m != null ? b.entry.completion_per_m : Infinity;
    if (ca !== cb) return ca - cb;
    return (b.entry.context_length || 0) - (a.entry.context_length || 0);
  };

  const tasks = {};
  for (const [task, filter] of Object.entries(filters)) {
    const eligible = entries.filter(filter);
    const sortFn = task === 'decision_scoring'
      ? (a, b) => {
          const da = a.tags.includes('decision') ? 0 : 1;
          const db = b.tags.includes('decision') ? 0 : 1;
          return da !== db ? da - db : byPrice(a, b);
        }
      : byPrice;
    tasks[task] = {
      free: eligible.filter((e) => e.free).sort(sortFn).slice(0, 3).map((e) => e.entry),
      paid: eligible.filter((e) => !e.free).sort(sortFn).slice(0, 3).map((e) => e.entry),
      schedule_advice: TASK_SCHEDULE_ADVICE[task],
    };
  }

  return { generated_at: new Date(nowMs).toISOString(), tasks };
}

// ---------------------------------------------------------------------------
// 抓取 / 驗證 / 原子寫入
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 有限重試 + 指數 backoff。HTTP 429 立即 throw 且不重試
 * （error.code = 'RATE_LIMITED'）——被限流就停下，等人決定。
 * 其他 4xx（408 除外）不重試；5xx 與網路錯誤重試。
 */
async function fetchWithRetry(url, opts = {}) {
  const retries = opts.retries != null ? opts.retries : 3;
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 30000;
  const backoffMs = opts.backoffMs != null ? opts.backoffMs : 500;
  const fetchImpl = opts.fetchImpl || fetch;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetchImpl(url, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (response.status === 429) {
        const err = new Error(`HTTP 429 rate limited: ${url}`);
        err.code = 'RATE_LIMITED';
        err.status = 429;
        throw err;
      }
      if (response.ok) return response;
      const err = new Error(`HTTP ${response.status}: ${url}`);
      err.status = response.status;
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw err;
      }
      lastError = err;
    } catch (err) {
      if (err && (err.code === 'RATE_LIMITED' ||
          (err.status >= 400 && err.status < 500 && err.status !== 408))) {
        throw err;
      }
      lastError = err;
    }
    if (attempt < retries) await sleep(backoffMs * Math.pow(2, attempt));
  }
  throw lastError || new Error(`fetch failed: ${url}`);
}

/** Models API 回應 schema 驗證；結構不對就 throw，避免把 snapshot 洗掉。 */
function validateModelsResponse(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.data)) {
    throw new Error('Models API 回應格式異常：缺少 data 陣列');
  }
  if (json.data.length === 0) {
    throw new Error('Models API 回傳空清單，疑似異常，停止以免誤報全體下架');
  }
  const valid = [];
  let skipped = 0;
  for (const model of json.data) {
    if (!model || typeof model.id !== 'string' || !model.id ||
        !model.pricing || typeof model.pricing !== 'object') {
      skipped++;
      continue;
    }
    valid.push(model);
  }
  if (valid.length === 0) throw new Error('Models API 無任何有效模型條目');
  return { models: valid, skipped };
}

/** 原子寫入：先寫同目錄 tmp 再 rename，避免中斷留下半截檔案。 */
function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonIfExists(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.error(`讀取 ${path.basename(filePath)} 失敗（${err.message}），使用預設值`);
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const dryRun = process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
  const now = Date.now();
  const root = __dirname;
  const snapshotPath = path.join(root, 'snapshot.json');
  const historyPath = path.join(root, 'change_history.json');
  const alertStatePath = path.join(root, 'alert_state.json');
  const registryPath = path.join(root, 'registry.json');
  const routingPath = path.join(root, 'routing.json');

  const registry = readJsonIfExists(registryPath, { models: {}, watchlist: [] });
  const prevSnapshot = readJsonIfExists(snapshotPath, null);
  const prevModels = prevSnapshot && prevSnapshot.models ? prevSnapshot.models : {};
  const prevHistory = readJsonIfExists(historyPath, []);
  const history = Array.isArray(prevHistory) ? prevHistory : [];
  const alertState = readJsonIfExists(alertStatePath, {});
  const prevStealthEntries = Array.isArray(alertState.stealth_entries)
    ? alertState.stealth_entries
    : [];

  // 抓 Models（429 會直接 throw 停下）
  const modelsResponse = await fetchWithRetry(MODELS_URL, {
    headers: { accept: 'application/json' },
  });
  const { models: rawModels, skipped } = validateModelsResponse(await modelsResponse.json());
  if (skipped) console.error(`略過 ${skipped} 筆格式異常的模型條目`);

  // 抓 Stealth 目錄；一般失敗時沿用上一輪條目，避免誤報「結束」。429 仍停下。
  let stealthEntries = prevStealthEntries;
  try {
    const stealthResponse = await fetchWithRetry(STEALTH_URL, {
      headers: { accept: 'text/html' },
    });
    stealthEntries = parseStealthHtml(await stealthResponse.text());
  } catch (err) {
    if (err && err.code === 'RATE_LIMITED') throw err;
    console.error(`Stealth 目錄抓取失敗（${err.message}），沿用上一輪條目`);
  }

  const prevMap = modelsToMap(prevModels);
  const currentModels = {};
  for (const raw of rawModels) {
    if (!isTrackableModel(raw)) continue;
    currentModels[raw.id] = normalizeModel(raw, prevMap.get(String(raw.id)) || null, now, registry);
  }

  const events = diffSnapshots(prevModels, currentModels, {
    now, registry, stealthEntries, prevStealthEntries,
  });
  const { alerts, state } = decideAlerts({
    events, models: currentModels, history, state: alertState, now, registry,
  });

  // 舊行為相容：ONLY_HIKES=1 時額外推播價格上漲（預設關閉，日常跳價不推）。
  if (process.env.ONLY_HIKES === '1' || process.env.ONLY_HIKES === 'true') {
    for (const event of events) {
      if (event.changeType === 'PRICE_HIKE') {
        alerts.push({
          key: `PRICE_HIKE:${event.modelId}:${event.field}`,
          type: 'PRICE_HIKE',
          modelId: event.modelId,
          title: `📈 價格上漲：${event.modelName}`,
          description: `${event.modelId} ${event.fieldName} ${event.oldVal} -> ${event.newVal}（${event.percentStr}）`,
        });
      }
    }
  }

  const routing = buildRouting(currentModels, [...events, ...history], now);

  const eventCounts = {};
  for (const event of events) eventCounts[event.changeType] = (eventCounts[event.changeType] || 0) + 1;
  console.log(JSON.stringify({
    dry_run: dryRun,
    time: formatTaipei(now),
    tracked_models: Object.keys(currentModels).length,
    stealth_entries: stealthEntries.length,
    events: eventCounts,
    alerts: alerts.map((a) => a.key),
  }, null, 2));

  if (dryRun) {
    console.log('DRY_RUN：不推 Discord、不寫檔。');
    return;
  }

  // 推 Discord（先推再落盤 alert_state，避免推播失敗卻被去重吃掉）
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (alerts.length && webhookUrl) {
    for (const payload of buildDiscordMessages(alerts, 3)) {
      await fetchWithRetry(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }
  } else if (alerts.length) {
    console.error('有警報但未設定 DISCORD_WEBHOOK_URL，警報內容見上方摘要。');
  }

  // 寫檔：內容沒變就不寫，避免只因 timestamp 改變就每次 commit；
  // 但 snapshot 超過 6 小時沒更新時仍寫一次，維持資料新鮮度訊號。
  const modelsChanged =
    JSON.stringify(prevModels) !== JSON.stringify(currentModels);
  const snapshotStale =
    !prevSnapshot || !prevSnapshot.timestamp || now - prevSnapshot.timestamp > 6 * HOUR_MS;
  if (modelsChanged || snapshotStale) {
    writeJsonAtomic(snapshotPath, {
      savedAt: new Date(now).toISOString(),
      timestamp: now,
      models: currentModels,
    });
  }
  if (events.length) {
    writeJsonAtomic(historyPath, [...events, ...history].slice(0, HISTORY_LIMIT));
  } else if (!fs.existsSync(historyPath)) {
    writeJsonAtomic(historyPath, []);
  }

  state.stealth_entries = stealthEntries;
  state.last_run_at = now;
  writeJsonAtomic(alertStatePath, state);

  const prevRouting = readJsonIfExists(routingPath, null);
  const routingChanged =
    !prevRouting ||
    JSON.stringify({ ...prevRouting, generated_at: null }) !==
      JSON.stringify({ ...routing, generated_at: null });
  if (routingChanged) writeJsonAtomic(routingPath, routing);
}

module.exports = {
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
  fetchWithRetry,
  validateModelsResponse,
  writeJsonAtomic,
  formatTaipei,
  priceStr,
  parsePriceStr,
  historyByModel,
  main,
};

if (require.main === module) {
  main().catch((err) => {
    if (err && err.code === 'RATE_LIMITED') {
      console.error('收到 HTTP 429，依規則停下不重試，等待人工決定。');
    } else {
      console.error(err && err.stack ? err.stack : err);
    }
    process.exit(1);
  });
}
