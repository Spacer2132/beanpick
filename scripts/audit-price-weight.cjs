// 가격·용량 표시값 감사 (오프라인·읽기 전용).
// 스냅샷(docs/products.json)에 표시되는 가격/용량이 수집 원문과 어긋나는지,
// 근거(원문 관측·상세 캐시)가 남아 있는지를 분류해 보고한다. 네트워크를 쓰지 않는다.
//
// 검사 층:
//  1) 표시 일관성: 옵션 상태(partial/failed), 무게·중복·가격 유효성, 대표값-옵션 불일치, 단가 분산
//  2) 근거 커버리지: 상세 원문 관측(rawStore) 또는 스마트스토어 상세 캐시가 남아 있는지, 신선도
//  3) 원문 재해석 대조: 남아 있는 상세 원문을 현재 파서로 다시 해석해 스냅샷 옵션과 무게 단위로 비교
//     - 스마트스토어: 상품번호 단위로 전역 대조(그룹 흡수 옵션을 대표 상품 기준으로 비교하지 않는다).
//       원문 관측(PRELOADED_STATE)이 있으면 재해석하고, 없으면 상세 캐시의 해석본과 비교한다.
//     - 공식몰: 채널 platform에 따라 cafe24/imweb 파서로 재해석. imweb/api는 상세 원문 관측이
//       저장되지 않으므로 목록 관측만 있는 경우 LIST_ONLY_EVIDENCE로 분류한다.
//     - 묶음(예: 1kg×3)처럼 합계만 다르고 100g 단가가 같으면 별도 분류(bundle-unit-equal)
//
// 사용: node scripts/audit-price-weight.cjs [products.json] [--out DIR] [--strict]
//  기본 출력: output/price-weight-audit/<실행시각>/report.json + report.md
//  --strict: error 분류가 1건 이상이면 exit 1 (기본은 보고만 하고 exit 0)
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
let productsPath = path.join(ROOT, 'docs', 'products.json');
let outDir = null;
let strict = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out') outDir = path.resolve(args[++i]);
  else if (args[i] === '--strict') strict = true;
  else if (!args[i].startsWith('--')) productsPath = path.resolve(args[i]);
}
if (!outDir) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  outDir = path.join(ROOT, 'output', 'price-weight-audit', stamp);
}

const { findChannelByUrl } = require(path.join(ROOT, 'electron', 'collection', 'registry.cjs'));
const { extractExternalProductId } = require(path.join(ROOT, 'electron', 'collection', 'contract.cjs'));
const { listRawObservations, readRawObservation } = require(path.join(ROOT, 'electron', 'collection', 'rawStore.cjs'));
const {
  extractCafe24PriceOptions,
  extractImwebPriceOptions,
  extractImwebOmsPriceOptions,
} = require(path.join(ROOT, 'src', 'services', 'adapters', 'cafe24DetailParser.cjs'));
const smartstore = require(path.join(ROOT, 'electron', 'naverShoppingSearch.cjs'))._test;

const ERROR_CODES = new Set([
  'STATUS_FAILED', 'INVALID_WEIGHT', 'INVALID_PRICE', 'DUPLICATE_WEIGHT',
  'REPARSE_MISSING_OPTION', 'REPARSE_PRICE_DIFF',
]);

const findings = [];
const counts = {};
function addFinding(product, code, severity, detail) {
  findings.push({
    productId: product?.id || '',
    roasterName: product?.roasterName || '',
    productName: product?.productName || '',
    productUrl: product?.productUrl || '',
    code,
    severity,
    detail,
  });
  counts[code] = (counts[code] || 0) + 1;
}

function normUrl(url) {
  return String(url || '').split('#')[0].split('?')[0].replace(/\/+$/, '');
}
// 쿼리 보존 키: 상세 URL은 ?product_no=N처럼 쿼리로 상품을 구분하므로 지우면 상품끼리 충돌한다.
// 추적 파라미터(icid)만 제거하고 나머지는 정렬해 키로 쓴다.
function urlKeyFull(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    u.searchParams.delete('icid');
    const qs = [...u.searchParams.entries()].sort().map(([k, v]) => `${k}=${v}`).join('&');
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}${qs ? `?${qs}` : ''}`;
  } catch {
    return normUrl(url);
  }
}
// 공식몰 상품 식별 키: 쿼리 상품번호(product_no/ItemCode) 우선,
// 없으면 경로의 /숫자/category/ 패턴, 그것도 없으면 경로 자체.
function officialProductKey(url) {
  try {
    const u = new URL(url);
    const pid = u.searchParams.get('product_no') || u.searchParams.get('ItemCode') || '';
    if (pid) return `${u.host}|${pid}`;
    const m = u.pathname.match(/\/(\d+)\/category\//);
    if (m) return `${u.host}|${m[1]}`;
    return `${u.host}|${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return normUrl(url);
  }
}
function smartstoreProductNo(url) {
  const m = String(url || '').match(/smartstore\.naver\.com\/[^/?#]+\/products\/(\d+)/i);
  return m ? m[1] : '';
}
function per100g(price, weight) {
  const p = Number(price || 0); const w = Number(weight || 0);
  return w > 0 && p > 0 ? (p / w) * 100 : 0;
}
function platformOf(product) {
  const channel = findChannelByUrl(product.productUrl || '');
  return {
    channel,
    platform: channel?.platform
      || (/smartstore\.naver\.com/i.test(product.productUrl || '') ? 'smartStore' : 'unknown'),
  };
}

// ── 근거 인덱스: 원문 관측 ──────────────────────────────────────────
const observations = listRawObservations();
const detailBySmartNo = new Map();
const detailByUrl = new Map(); // urlKeyFull -> meta
const detailByOfficialKey = new Map(); // officialProductKey -> meta
const listBySmartNo = new Map();
const listByUrl = new Map();
const listChannelIds = new Set();
function keepLatest(map, key, meta) {
  if (!key) return;
  const prev = map.get(key);
  if (!prev || String(meta.lastSeenAt || '') > String(prev.lastSeenAt || '')) map.set(key, meta);
}
for (const meta of observations) {
  const ev = String(meta.extractorVersion || '');
  const isDetail = /Detail@/.test(ev);
  if (!isDetail && meta.channelId) listChannelIds.add(meta.channelId);
  const urls = [meta.url, ...(Array.isArray(meta.urls) ? meta.urls : [])].filter(Boolean);
  for (const url of urls) {
    const no = smartstoreProductNo(url);
    if (isDetail) {
      keepLatest(detailByUrl, urlKeyFull(url), meta);
      keepLatest(detailByOfficialKey, officialProductKey(url), meta);
      if (no) keepLatest(detailBySmartNo, no, meta);
    } else {
      keepLatest(listByUrl, normUrl(url), meta);
      if (no) keepLatest(listBySmartNo, no, meta);
    }
  }
}

// ── 근거 인덱스: 스마트스토어 상세 캐시 (해석본, 상품번호별 최신) ──
function readLatestDetailCacheByProductNo() {
  const dir = smartstore.getSmartStoreDetailCacheDir();
  const latest = new Map();
  if (!fs.existsSync(dir)) return latest;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const productNo = name.split('-')[0];
    try {
      const cache = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const prev = latest.get(productNo);
      if (!prev || (Date.parse(cache.cachedAt || '') || 0) > (Date.parse(prev.cachedAt || '') || 0)) {
        latest.set(productNo, cache);
      }
    } catch {
      // 깨진 캐시 항목은 건너뜐다.
    }
  }
  return latest;
}
const detailCacheByNo = readLatestDetailCacheByProductNo();

// ── 본 검사 (상품별: 상태·유효성·근거 분류) ───────────────────────
const snapshot = JSON.parse(fs.readFileSync(productsPath, 'utf8'));
const products = Array.isArray(snapshot) ? snapshot : snapshot.products;
const coverage = {};

for (const product of products) {
  const { channel, platform } = platformOf(product);
  const cov = coverage[platform] || (coverage[platform] = { total: 0, detailEvidence: 0, listEvidenceOnly: 0, noEvidence: 0, reparsed: 0 });
  cov.total += 1;

  const options = Array.isArray(product.priceOptions) ? product.priceOptions : [];
  const status = product.priceOptionsStatus;

  if (status === undefined || status === null) addFinding(product, 'NO_STATUS_FIELD', 'info', {});
  else if (status === 'failed') addFinding(product, 'STATUS_FAILED', 'error', {});
  else if (status === 'partial') addFinding(product, 'STATUS_PARTIAL', 'warn', {});

  const seenWeights = new Map();
  for (const opt of options) {
    const w = Number(opt?.weight || 0);
    const p = Number(opt?.price || 0);
    if (!Number.isFinite(w) || w < 30 || w > 2000) addFinding(product, 'INVALID_WEIGHT', 'error', { weight: opt?.weight, price: opt?.price });
    if (!Number.isFinite(p) || p <= 0) addFinding(product, 'INVALID_PRICE', 'error', { weight: opt?.weight, price: opt?.price });
    if (w > 0) seenWeights.set(w, (seenWeights.get(w) || 0) + 1);
  }
  const dupWeights = [...seenWeights.entries()].filter(([, n]) => n > 1).map(([w]) => w);
  if (dupWeights.length > 0) addFinding(product, 'DUPLICATE_WEIGHT', 'error', { weights: dupWeights });

  if (options.length > 0) {
    const weights = new Set(options.map((o) => Number(o?.weight || 0)).filter((w) => w > 0));
    if (Number(product.weight || 0) > 0 && weights.size > 0 && !weights.has(Number(product.weight))) {
      addFinding(product, 'REPRESENTATIVE_MISMATCH', 'warn', {
        productWeight: product.weight, productPrice: product.price, optionWeights: [...weights],
      });
    }
    const units = options.map((o) => per100g(o?.price, o?.weight)).filter((u) => u > 0);
    if (units.length > 1) {
      const spread = Math.max(...units) / Math.min(...units);
      if (spread > 1.6) addFinding(product, 'UNIT_PRICE_SPREAD', 'warn', { spread: Number(spread.toFixed(2)) });
    }
  }

  if (platform === 'smartStore') {
    // 재해석 대조는 아래 grouped 패스에서 상품번호 단위로 수행한다. 여기선 근거 분류만.
    const nos = [...new Set([
      smartstoreProductNo(product.productUrl),
      ...options.map((o) => smartstoreProductNo(o?.productUrl)),
      extractExternalProductId(product.productUrl || ''),
    ].filter(Boolean))];
    const hasDetail = nos.some((no) => detailBySmartNo.has(no));
    const hasCache = nos.some((no) => detailCacheByNo.has(no));
    if (hasDetail || hasCache) cov.detailEvidence += 1;
    else if (nos.some((no) => listBySmartNo.has(no))) {
      cov.listEvidenceOnly += 1;
      addFinding(product, 'LIST_ONLY_EVIDENCE', 'warn', { reason: 'smartstore detail evidence expired or never fetched' });
    } else {
      cov.noEvidence += 1;
      addFinding(product, 'NO_DETAIL_EVIDENCE', 'warn', { reason: 'no detail observation or cache in retention window' });
    }
  } else {
    const rawUrls = [product.productUrl, ...options.map((o) => o?.productUrl)].filter(Boolean);
    const urls = rawUrls.map(normUrl);
    // 상품 식별 키 우선, 실패하면 쿼리 보존 전체 URL로 폴백
    let detailMeta = rawUrls.map((u) => detailByOfficialKey.get(officialProductKey(u))).filter(Boolean)
      .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')))[0];
    if (!detailMeta) {
      detailMeta = rawUrls.map((u) => detailByUrl.get(urlKeyFull(u))).filter(Boolean)
        .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')))[0];
    }
    if (detailMeta) {
      // 재해석 대조는 아래 grouped 패스에서 옵션별 상품키로 수행한다 (그룹 흡수 옵션 때문).
      cov.detailEvidence += 1;
    } else if (urls.some((u) => listByUrl.has(u)) || (channel?.channelId && listChannelIds.has(channel.channelId))) {
      cov.listEvidenceOnly += 1;
      addFinding(product, 'LIST_ONLY_EVIDENCE', 'warn', { reason: 'only list-page observation in retention window' });
    } else {
      cov.noEvidence += 1;
      addFinding(product, 'NO_DETAIL_EVIDENCE', 'warn', { reason: 'no detail observation in retention window' });
    }
  }
}

// ── 스마트스토어 grouped 대조 (옵션별 상품번호+무게 키) ───────────
// 그룹 상품은 무게마다 상품번호가 다르므로(예: 200g/500g/1kg가 별개 products/N),
// 캐시·원문의 각 옵션을 자기 productUrl의 상품번호로 키잉해 스냅샷과 대조한다.
{
  const cov = coverage.smartStore || (coverage.smartStore = { total: 0, detailEvidence: 0, listEvidenceOnly: 0, noEvidence: 0, reparsed: 0 });
  const snapIndex = new Map(); // `${no}|${weight}` -> { price, product }
  const ownerByNo = new Map(); // no -> 대표 상품
  const snapNos = new Set();
  const addSnap = (no, product, weight, price) => {
    if (!no || !Number(weight || 0) || !Number(price || 0)) return;
    snapNos.add(no);
    if (!ownerByNo.has(no)) ownerByNo.set(no, product);
    const key = `${no}|${Number(weight)}`;
    if (!snapIndex.has(key)) snapIndex.set(key, { price: Number(price), product });
  };
  for (const product of products) {
    if (platformOf(product).platform !== 'smartStore') continue;
    const repNo = smartstoreProductNo(product.productUrl);
    if (repNo && !ownerByNo.has(repNo)) ownerByNo.set(repNo, product);
    const opts = Array.isArray(product.priceOptions) ? product.priceOptions : [];
    for (const opt of opts) {
      addSnap(smartstoreProductNo(opt?.productUrl) || repNo, product, opt?.weight, opt?.price);
    }
    if (opts.length === 0) addSnap(repNo, product, product.weight, product.price);
  }

  const evidenceNos = new Set([...detailCacheByNo.keys(), ...detailBySmartNo.keys()]);
  const comparedKeys = new Map(); // key -> source (raw 우선)
  const comparedNos = new Set();
  // 신선도 게이트: 스냅샷 발행보다 7일 이상 오래된 캐시/원문은 대조 대상에서 빼고
  // STALE_EVIDENCE로만 분류한다 (오래된 캐시의 옵션은 이미 사라진 상품인 경우가 많다).
  const publishedAtMs = Date.parse(snapshot.publishedAt || '') || Date.now();
  const fresh = (iso) => {
    const ms = Date.parse(iso || '');
    return Number.isFinite(ms) && publishedAtMs - ms <= 7 * 86400000;
  };
  const excludedNos = new Set();
  for (const ex of snapshot?.quality?.excluded || []) {
    const dash = String(ex?.id || '').indexOf('-');
    if (dash > 0) excludedNos.add(String(ex.id).slice(dash + 1));
  }
  const staleNos = new Set();

  function compareOne(noKey, weight, repPrice, source) {
    const key = `${noKey}|${weight}`;
    if (comparedKeys.has(key)) return;
    comparedKeys.set(key, source);
    const snap = snapIndex.get(key);
    const owner = snap?.product || ownerByNo.get(noKey);
    if (!snap && excludedNos.has(noKey)) return;
    if (!snap) {
      // 상품번호 자체가 스냅샷에 없으면 옵션 소실이 아니라 수집 후 제외된 상품으로 본다.
      if (!snapNos.has(noKey)) {
        addFinding(owner, 'PRODUCT_NOT_IN_SNAPSHOT', 'warn', { source, productNo: noKey, weight, reparsePrice: repPrice });
      } else {
        addFinding(owner, 'REPARSE_MISSING_OPTION', 'error', { source, productNo: noKey, weight, reparsePrice: repPrice });
      }
      return;
    }
    if (snap.price === repPrice) return;
    const snapUnit = per100g(snap.price, weight);
    const repUnit = per100g(repPrice, weight);
    if (repUnit > 0 && Math.abs(snapUnit - repUnit) / repUnit <= 0.02) {
      addFinding(owner, 'REPARSE_BUNDLE_UNIT_EQUAL', 'info', { source, productNo: noKey, weight, snapPrice: snap.price, reparsePrice: repPrice });
    } else {
      addFinding(owner, 'REPARSE_PRICE_DIFF', 'error', { source, productNo: noKey, weight, snapPrice: snap.price, reparsePrice: repPrice });
    }
  }

  // 원문 재해석을 먼저 대조하고, 캐시는 남은 키만 채운다.
  for (const [no, meta] of detailBySmartNo) {
    if (!fresh(meta.lastSeenAt)) { staleNos.add(no); continue; }
    const { body } = readRawObservation(meta.observationId) || {};
    if (!body || !body.trim().startsWith('{')) continue;
    const owner = ownerByNo.get(no);
    try {
      const reparsed = smartstore.buildSmartStorePriceOptionsFromDetail(
        JSON.parse(body),
        { price: Number(owner?.price || 0), productUrl: owner?.productUrl || meta.url },
      );
      if (reparsed.length === 0) continue;
      comparedNos.add(no);
      for (const opt of reparsed) {
        const optNo = smartstoreProductNo(opt.productUrl) || extractExternalProductId(opt.productUrl || '') || no;
        compareOne(optNo, Number(opt.weight), Number(opt.price), 'smartstore-raw');
      }
    } catch {
      // 재해석 실패는 아래 캐시 대조로 폴백한다.
    }
  }
  for (const [no, cache] of detailCacheByNo) {
    if (!fresh(cache.cachedAt)) { staleNos.add(no); continue; }
    if (!Array.isArray(cache.priceOptions) || cache.priceOptions.length === 0) continue;
    let any = false;
    for (const opt of cache.priceOptions) {
      const optNo = smartstoreProductNo(opt?.productUrl) || extractExternalProductId(opt?.productUrl || '') || no;
      const before = comparedKeys.has(`${optNo}|${Number(opt.weight)}`);
      compareOne(optNo, Number(opt.weight), Number(opt.price), 'smartstore-cache');
      if (!before) any = true;
    }
    if (any) comparedNos.add(no);
  }
  cov.reparsed += comparedNos.size;

  // 스냅샷에만 있는 옵션은 신선한 캐시보다 최근 수집분일 수 있어 결함으로 세지 않는다.
  for (const no of staleNos) {
    if (comparedNos.has(no) || !snapNos.has(no)) continue;
    const cache = detailCacheByNo.get(no);
    const meta = detailBySmartNo.get(no);
    addFinding(ownerByNo.get(no), 'STALE_EVIDENCE', 'info', {
      productNo: no,
      source: meta ? 'smartstore-raw' : 'smartstore-cache',
      capturedAt: meta?.lastSeenAt || cache?.cachedAt || '',
    });
  }
  for (const no of evidenceNos) {
    if (comparedNos.has(no) || !snapNos.has(no)) continue;
    addFinding(ownerByNo.get(no), 'REPARSE_UNAVAILABLE', 'info', { source: detailBySmartNo.has(no) ? 'smartstore-raw' : 'smartstore-cache', reason: 'reparsed-empty', productNo: no });
  }
}

// ── 공식몰 grouped 대조 (옵션별 상품키+무게) ───────────────────────
{
  const snapIdx = new Map(); // `${officialKey}|${weight}` -> { price, product }
  const snapOfficialKeys = new Set();
  const ownerByOfficialKey = new Map(); // okey -> 첫 스냅샷 상품 (귀속용)
  const addSnapOfficial = (product, optUrl, weight, price) => {
    if (!Number(weight || 0) || !Number(price || 0)) return;
    const okey = officialProductKey(optUrl || product.productUrl || '');
    snapOfficialKeys.add(okey);
    if (!ownerByOfficialKey.has(okey)) ownerByOfficialKey.set(okey, product);
    const key = `${okey}|${Number(weight)}`;
    if (!snapIdx.has(key)) snapIdx.set(key, { price: Number(price), product });
  };
  for (const product of products) {
    if (platformOf(product).platform === 'smartStore') continue;
    const opts = Array.isArray(product.priceOptions) ? product.priceOptions : [];
    for (const opt of opts) addSnapOfficial(product, opt?.productUrl, opt?.weight, opt?.price);
    if (opts.length === 0) addSnapOfficial(product, product.productUrl, product.weight, product.price);
  }

  const comparedKeys = new Set();
  const comparedOfficialKeys = new Set();
  const comparedProducts = new Set();
  for (const [okey, meta] of detailByOfficialKey) {
    const ch = findChannelByUrl(meta.url || '');
    const platform = ch?.platform || 'cafe24';
    if (platform === 'smartStore') continue;
    const { body } = readRawObservation(meta.observationId) || {};
    if (!body) continue;
    let reparsed = [];
    try {
      if (platform === 'imweb') {
        reparsed = extractImwebPriceOptions(body);
        if (reparsed.length === 0) reparsed = extractImwebOmsPriceOptions(body);
      } else {
        reparsed = extractCafe24PriceOptions(body);
        if (reparsed.length === 0) reparsed = extractImwebPriceOptions(body);
      }
    } catch {
      reparsed = [];
    }
    if (reparsed.length === 0) continue;
    comparedOfficialKeys.add(okey);
    for (const opt of reparsed) {
      const key = `${okey}|${Number(opt.weight)}`;
      comparedKeys.add(key);
      const snap = snapIdx.get(key);
      const owner = snap?.product || ownerByOfficialKey.get(okey);
      if (owner) comparedProducts.add(owner);
      if (!snap) {
        if (snapOfficialKeys.has(okey)) {
          addFinding(owner, 'REPARSE_MISSING_OPTION', 'error', { source: 'official-raw', officialKey: okey, weight: Number(opt.weight), reparsePrice: Number(opt.price) });
        } else {
          addFinding(owner, 'PRODUCT_NOT_IN_SNAPSHOT', 'warn', { source: 'official-raw', officialKey: okey, weight: Number(opt.weight), reparsePrice: Number(opt.price) });
        }
        continue;
      }
      if (snap.price === Number(opt.price)) continue;
      const snapUnit = per100g(snap.price, opt.weight);
      const repUnit = per100g(opt.price, opt.weight);
      if (repUnit > 0 && Math.abs(snapUnit - repUnit) / repUnit <= 0.02) {
        addFinding(owner, 'REPARSE_BUNDLE_UNIT_EQUAL', 'info', { source: 'official-raw', officialKey: okey, weight: Number(opt.weight), snapPrice: snap.price, reparsePrice: Number(opt.price) });
      } else {
        addFinding(owner, 'REPARSE_PRICE_DIFF', 'error', { source: 'official-raw', officialKey: okey, weight: Number(opt.weight), snapPrice: snap.price, reparsePrice: Number(opt.price) });
      }
    }
  }
  for (const p of comparedProducts) {
    const pf = platformOf(p).platform;
    if (coverage[pf]) coverage[pf].reparsed += 1;
  }
  for (const [key, snap] of snapIdx) {
    const okey = key.split('|').slice(0, 2).join('|');
    if (comparedOfficialKeys.has(okey) && !comparedKeys.has(key)) {
      addFinding(snap.product, 'REPARSE_EXTRA_OPTION', 'warn', { source: 'official-raw', officialKey: okey, weight: Number(key.split('|').pop()), snapPrice: snap.price });
    }
  }
  // 상세 관측은 있으나 파서가 옵션을 못 찾은 공식 키
  for (const [okey, meta] of detailByOfficialKey) {
    const ch = findChannelByUrl(meta.url || '');
    if ((ch?.platform || 'cafe24') === 'smartStore') continue;
    if (comparedOfficialKeys.has(okey) || !snapOfficialKeys.has(okey)) continue;
    const owner = [...snapIdx.entries()].find(([k]) => k.startsWith(`${okey}|`))?.[1]?.product;
    addFinding(owner, 'REPARSE_UNAVAILABLE', 'info', { source: 'official-raw', reason: 'parser-empty', officialKey: okey });
  }
}

// ── 보고 ───────────────────────────────────────────────────────────
fs.mkdirSync(outDir, { recursive: true });
const report = {
  generatedAt: new Date().toISOString(),
  productsPath,
  totalProducts: products.length,
  counts,
  coverage,
  findings,
};
fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

const countLines = Object.entries(counts).sort((a, b) => b[1] - a[1])
  .map(([code, n]) => `| ${code} | ${n} |`).join('\n');
const covLines = Object.entries(coverage)
  .map(([p, c]) => `| ${p} | ${c.total} | ${c.detailEvidence} | ${c.listEvidenceOnly} | ${c.noEvidence} | ${c.reparsed} |`).join('\n');
const ordered = [...findings].sort((a, b) => {
  const rank = { error: 0, warn: 1, info: 2 };
  return rank[a.severity] - rank[b.severity];
});
const mdCell = (s) => String(s || '').replaceAll('|', '\\|');
const findingLines = ordered.slice(0, 120).map((f) => {
  const d = typeof f.detail === 'object' ? JSON.stringify(f.detail) : String(f.detail);
  return `| ${f.severity} | ${f.code} | ${mdCell(f.roasterName)} ${mdCell(f.productName)} | ${mdCell(d)} |`;
}).join('\n');
const md = [
  `# 가격·용량 표시값 감사 (${report.generatedAt})`,
  '',
  `- 대상: ${productsPath} (상품 ${products.length}개)`,
  `- 방식: 오프라인 (스냅샷 vs 원문 관측 재해석 + 스마트스토어 상세 캐시). 네트워크 사용 없음.`,
  `- 상세 근거 보유: ${Object.values(coverage).reduce((s, c) => s + c.detailEvidence, 0)} / ${products.length}`,
  '',
  '## 분류별 건수',
  '',
  '| 분류 | 건수 |',
  '| --- | ---: |',
  countLines || '| (없음) | 0 |',
  '',
  '## 채널(platform)별 커버리지',
  '',
  '| platform | 전체 | 상세 근거 | 목록만 | 근거 없음 | 재해석 대조 |',
  '| --- | ---: | ---: | ---: | ---: | ---: |',
  covLines,
  '',
  '* 재해석 대조 단위: 공식몰=상품 수, 스마트스토어=비교한 상품번호 수.',
  '',
  '## 상위 발견 (error→warn→info, 최대 120건)',
  '',
  '| 심각도 | 분류 | 상품 | 상세 |',
  '| --- | --- | --- | --- |',
  findingLines || '| - | - | - | 발견 없음 |',
  '',
  `전체 발견 ${findings.length}건은 report.json 참조.`,
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, 'report.md'), md, 'utf8');

console.log(`products: ${products.length}`);
for (const [code, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(`  ${code}: ${n}`);
console.log(`report: ${outDir}`);

const hasError = findings.some((f) => ERROR_CODES.has(f.code));
if (strict && hasError) process.exit(1);
