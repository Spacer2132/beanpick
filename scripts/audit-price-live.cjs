// 가격·용량 라이브 표본 점검 (오프라인 감사가 커버하지 못한 구간의 실태 측정).
// 직전 오프라인 감사(audit-price-weight)의 발견 중 공식몰 상품을 표본으로 골라
// 실제 홈페이지에서 가격·용량을 다시 읽어 스냅샷 표시값과 대조한다.
//
// 안전장치(수집 코드와 동일 규칙):
//  - 요청은 제품 상세(필요 시 imweb 옵션 엔드포인트)만 GET/POST, 순차 실행, 요청 간 800ms 지연
//  - User-Agent/Referer/타임아웃(12s abort + 15s 전체 상한)은 electron/main.cjs fetchHtmlPage와 동일
//  - 스마트스토어는 평문 fetch가 네이버에 막히므로 STATUS_FAILED 1건만 접속 가능 여부(probe)로 확인한다
//
// 사용: node scripts/audit-price-live.cjs [--sample 30] [--out DIR] [--strict]
//  표본 원본: output/price-weight-audit/ 아래 가장 최근 report.json 의 발견 목록
//  출력: output/price-weight-audit/live-<실행시각>/report.json + report.md
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
let sampleSize = 30;
let outDir = null;
let strict = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--sample') sampleSize = Number(args[++i]) || 30;
  else if (args[i] === '--out') outDir = path.resolve(args[++i]);
  else if (args[i] === '--strict') strict = true;
}
if (!outDir) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  outDir = path.join(ROOT, 'output', 'price-weight-audit', `live-${stamp}`);
}

const { findChannelByUrl } = require(path.join(ROOT, 'electron', 'collection', 'registry.cjs'));
const {
  extractCafe24PriceOptions,
  extractImwebPriceOptions,
  extractImwebOmsPriceOptions,
} = require(path.join(ROOT, 'src', 'services', 'adapters', 'cafe24DetailParser.cjs'));
const smartstoreTest = require(path.join(ROOT, 'electron', 'naverShoppingSearch.cjs'))._test;

// 테라로사 TS 어댑터 로딩 (scripts/test-official-mall.cjs의 loadTsModule 패턴)
let terarosaAdapter = null;
function loadTerarosaAdapter() {
  if (terarosaAdapter) return terarosaAdapter;
  const esbuild = require('esbuild');
  const tastingNoteTools = require(path.join(ROOT, 'src', 'services', 'tastingNotes.cjs'));
  const stockStatusTools = require(path.join(ROOT, 'src', 'services', 'adapters', 'stockStatus.cjs'));
  const code = fs.readFileSync(path.join(ROOT, 'src', 'services', 'adapters', 'terarosaOfficialAdapter.ts'), 'utf8');
  const output = esbuild.transformSync(code, { loader: 'ts', format: 'cjs', target: 'es2020' }).code;
  const mod = { exports: {} };
  new Function('exports', 'module', 'require', output)(mod.exports, mod, (request) => {
    if (String(request).includes('tastingNotes')) return tastingNoteTools;
    if (String(request).includes('stockStatus')) return stockStatusTools;
    return {};
  });
  terarosaAdapter = mod.exports;
  return terarosaAdapter;
}

// ── 직전 오프라인 리포트에서 표본 후보를 고른다 ─────────────────────
function latestOfflineReport() {
  const base = path.join(ROOT, 'output', 'price-weight-audit');
  const dirs = fs.readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('live-'))
    .map((d) => path.join(base, d.name, 'report.json'))
    .filter((p) => fs.existsSync(p))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (dirs.length === 0) throw new Error('오프라인 감사 리포트가 없습니다. 먼저 audit:price-weight를 실행하세요.');
  return JSON.parse(fs.readFileSync(dirs[0], 'utf8'));
}

const offline = latestOfflineReport();
const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'products.json'), 'utf8'));
const products = Array.isArray(snapshot) ? snapshot : snapshot.products;
const byId = new Map(products.map((p) => [p.id, p]));

function platformOf(product) {
  const channel = findChannelByUrl(product?.productUrl || '');
  return channel?.platform
    || (/smartstore\.naver\.com/i.test(product?.productUrl || '') ? 'smartStore' : 'unknown');
}

const candidateIds = new Set();
let skippedSearchUrl = 0;
for (const f of offline.findings) {
  const isTarget = f.code === 'LIST_ONLY_EVIDENCE'
    || f.code === 'NO_DETAIL_EVIDENCE'
    || (f.code === 'REPARSE_UNAVAILABLE' && f.detail?.source === 'official-raw');
  if (!isTarget || !f.productId) continue;
  const product = byId.get(f.productId);
  if (!product || platformOf(product) === 'smartStore') continue;
  if (String(product.productUrl || '').includes('search.html')) { skippedSearchUrl += 1; continue; }
  candidateIds.add(product.id);
}

// 채널별 라운드로빈 표본 (결정적 순서): 채널이 편향되지 않도록 채널 단위로 나눈다.
const byChannel = new Map();
for (const id of candidateIds) {
  const product = byId.get(id);
  const key = findChannelByUrl(product.productUrl || '')?.channelId || platformOf(product);
  if (!byChannel.has(key)) byChannel.set(key, []);
  byChannel.get(key).push(product);
}
for (const list of byChannel.values()) list.sort((a, b) => String(a.id).localeCompare(String(b.id)));
const sample = [];
{
  const queues = [...byChannel.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => [...v]);
  while (sample.length < sampleSize && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (q.length > 0 && sample.length < sampleSize) sample.push(q.shift());
    }
  }
}

// ── 수집 코드와 같은 방식의 fetch ──────────────────────────────────
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  try {
    return await withTimeout(
      fetch(url, { ...options, signal: controller.signal }),
      15000,
      null,
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}
const UA = 'BeanPick/0.1 local desktop app';
async function fetchHtmlPage(url, referer) {
  const response = await fetchWithTimeout(url, {
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent': UA,
      Referer: referer,
    },
  });
  if (!response?.ok) return { status: response?.status || 0, html: '' };
  const text = await response.text().catch(() => '');
  const trimmed = String(text || '').trim();
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed);
      return { status: response.status, html: String(body.html || '') };
    } catch {
      return { status: response.status, html: trimmed };
    }
  }
  return { status: response.status, html: trimmed };
}
async function fetchImwebOms(origin, detailUrl, productNo) {
  const endpoint = `${origin}/ajax/oms/OMS_get_product.cm?prod_idx=${encodeURIComponent(String(productNo))}`;
  const response = await fetchWithTimeout(endpoint, {
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'User-Agent': UA,
      Referer: detailUrl,
      'X-Requested-With': 'XMLHttpRequest',
    },
  });
  if (!response?.ok) return null;
  return response.json().catch(() => null);
}
async function fetchImwebOptionPage(origin, detailUrl, productNo, detailHtml) {
  const editTime = String(detailHtml || '').match(/"prod_edit_time"\s*:\s*(\d+)/i)?.[1] || '';
  if (!editTime) return '';
  const response = await fetchWithTimeout(`${origin}/shop/load_option.cm`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'User-Agent': UA,
      'X-Requested-With': 'XMLHttpRequest',
      Referer: detailUrl,
    },
    body: new URLSearchParams({
      type: 'prod',
      prod_idx: String(productNo),
      selected_require_options: '',
      __: String(editTime),
    }),
  });
  if (!response?.ok) return '';
  return response.text().catch(() => '');
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function per100g(price, weight) {
  const p = Number(price || 0); const w = Number(weight || 0);
  return w > 0 && p > 0 ? (p / w) * 100 : 0;
}
function optionsByWeight(options) {
  const map = new Map();
  for (const opt of Array.isArray(options) ? options : []) {
    const w = Number(opt?.weight || 0); const p = Number(opt?.price || 0);
    if (!w || !p) continue;
    if (!map.has(w) || p < map.get(w)) map.set(w, p);
  }
  return map;
}

async function liveOptionsFor(product) {
  const url = product.productUrl;
  const origin = new URL(url).origin;
  const referer = `${origin}/`;
  const platform = platformOf(product);

  if (platform === 'imweb') {
    const productNo = (String(url).match(/shop_view\/(\d+)/) || [])[1] || '';
    const omsPayload = productNo ? await fetchImwebOms(origin, url, productNo) : null;
    let opts = omsPayload ? extractImwebOmsPriceOptions(omsPayload) : [];
    if (opts.length > 0) return { options: opts, via: 'imweb-oms' };
    // OMS 기본가(data.price)는 할인 전 정가라 카페도안처럼 기간할인이 걸린 상품은
    // 폴백으로 쓰지 않는다. 아래 상세 HTML의 real_price(실판매가) 폴백을 쓴다.
    const detail = await fetchHtmlPage(url, referer);
    if (!detail.html) return { options: [], via: 'imweb-fetch-failed', status: detail.status };
    const optionHtml = productNo ? await fetchImwebOptionPage(origin, url, productNo, detail.html) : '';
    opts = optionHtml ? extractImwebPriceOptions(optionHtml) : [];
    if (opts.length > 0) return { options: opts, via: 'imweb-option-page' };
    // 카페도안처럼 OMS/옵션페이지가 비면 상세 HTML의 실판매가(real_price, 없으면 sale_price) + 이름 용량으로 대조한다.
    const realPriceMatch = detail.html.match(/class="real_price[^"]*"[^>]*>\s*([\d,]+)\s*원/)
      || detail.html.match(/class="sale_price pay_number">\s*([\d,]+)\s*원/);
    const nameWeight = smartstoreTest.parseWeight(product.productName || '');
    if (realPriceMatch && nameWeight > 0) {
      return {
        options: [{ weight: nameWeight, price: Number(realPriceMatch[1].replace(/,/g, '')) }],
        via: 'imweb-real-price',
      };
    }
    return { options: [], via: 'imweb-parse-empty' };
  }

  if (platform === 'api') {
    const detail = await fetchHtmlPage(url, referer);
    if (!detail.html) return { options: [], via: 'fetch-failed', status: detail.status };
    try {
      const parsed = loadTerarosaAdapter().parseTerarosaDetailProduct(detail.html, url);
      const price = Number(parsed?.price || 0);
      const weight = Number(parsed?.weight || 0);
      if (price > 0 && weight > 0) return { options: [{ weight, price }], via: 'terarosa-detail' };
      return { options: [], via: 'terarosa-parse-empty' };
    } catch {
      return { options: [], via: 'terarosa-parse-error' };
    }
  }

  // 카페24: 스냅샷 옵션마다 상품 페이지가 다를 수 있어(헬카페 등) 옵션 URL을 모두 읽어 합친다.
  const fetchUrls = [...new Set([
    url,
    ...(Array.isArray(product.priceOptions) ? product.priceOptions.map((o) => o?.productUrl).filter(Boolean) : []),
  ])];
  const merged = new Map();
  let lastStatus = 0;
  for (const [idx, fetchUrl] of fetchUrls.entries()) {
    if (idx > 0) await delay(800);
    const detail = await fetchHtmlPage(fetchUrl, referer);
    lastStatus = detail.status;
    if (!detail.html) continue;
    let opts = extractCafe24PriceOptions(detail.html);
    if (opts.length === 0) opts = extractImwebPriceOptions(detail.html);
    for (const o of opts) {
      const w = Number(o.weight); const p = Number(o.price);
      if (!merged.has(w) || p < merged.get(w).price) merged.set(w, { weight: w, price: p });
    }
  }
  return {
    options: [...merged.values()],
    via: merged.size > 0 ? platform : 'parse-empty',
    status: lastStatus,
  };
}

// ── 표본 실행 ──────────────────────────────────────────────────────
async function main() {
const results = [];
const counts = {};
function record(product, code, detail) {
  results.push({
    productId: product.id || '',
    roasterName: product.roasterName || '',
    productName: product.productName || '',
    productUrl: product.productUrl || '',
    platform: platformOf(product),
    code,
    detail,
  });
  counts[code] = (counts[code] || 0) + 1;
}

for (const product of sample) {
  const snapOpts = optionsByWeight(
    Array.isArray(product.priceOptions) && product.priceOptions.length > 0
      ? product.priceOptions
      : [{ weight: product.weight, price: product.price }],
  );
  let live;
  try {
    live = await liveOptionsFor(product);
  } catch (e) {
    live = { options: [], via: `error:${e?.name || 'fetch-error'}` };
  }
  const liveOpts = optionsByWeight(live.options);

  if (liveOpts.size === 0) {
    record(product, live.via.includes('failed') ? 'LIVE_FETCH_FAILED' : 'LIVE_PARSE_EMPTY', { via: live.via, status: live.status || 0 });
  } else {
    let hasDiff = false;
    for (const [weight, livePrice] of liveOpts) {
      if (!snapOpts.has(weight)) {
        record(product, 'LIVE_OPTION_NOT_IN_SNAPSHOT', { via: live.via, weight, livePrice });
        hasDiff = true;
      } else if (snapOpts.get(weight) !== livePrice) {
        const snapUnit = per100g(snapOpts.get(weight), weight);
        const liveUnit = per100g(livePrice, weight);
        const unitEqual = liveUnit > 0 && Math.abs(snapUnit - liveUnit) / liveUnit <= 0.02;
        record(product, unitEqual ? 'LIVE_BUNDLE_UNIT_EQUAL' : 'LIVE_PRICE_DIFF', {
          via: live.via, weight, snapPrice: snapOpts.get(weight), livePrice,
        });
        hasDiff = true;
      }
    }
    for (const [weight, snapPrice] of snapOpts) {
      if (!liveOpts.has(weight)) {
        record(product, 'LIVE_OPTION_NOT_ON_SITE', { via: live.via, weight, snapPrice });
        hasDiff = true;
      }
    }
    if (!hasDiff) record(product, 'LIVE_MATCH', { via: live.via, options: liveOpts.size });
  }
  await delay(800);
}

// 스마트스토어 probe 1건: 평문 fetch로 상세 상태(옵션 마커 포함 여부)만 확인한다.
let smartstoreProbe = null;
{
  const failed = offline.findings.find((f) => f.code === 'STATUS_FAILED');
  const product = failed ? byId.get(failed.productId) : null;
  if (product?.productUrl) {
    const origin = new URL(product.productUrl).origin;
    const detail = await fetchHtmlPage(product.productUrl, `${origin}/`);
    smartstoreProbe = {
      productId: product.id,
      roasterName: product.roasterName,
      status: detail.status,
      bytes: detail.html.length,
      hasOptionCombinations: /optionCombinations/.test(detail.html),
      hasPreloadedState: /__PRELOADED_STATE__/.test(detail.html),
    };
  }
}

// ── 보고 ───────────────────────────────────────────────────────────
fs.mkdirSync(outDir, { recursive: true });
const report = {
  generatedAt: new Date().toISOString(),
  sampleSize,
  sampled: sample.length,
  skippedSearchUrl,
  smartstoreProbe,
  counts,
  results,
};
fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

const mdCell = (s) => String(s || '').replaceAll('|', '\\|');
const md = [
  `# 가격·용량 라이브 표본 점검 (${report.generatedAt})`,
  '',
  `- 표본: ${sample.length}개 (공식몰 근거 빈틈 구간에서 플랫폼별 라운드로빈)`,
  `- 검색 URL이라 표본에서 제외: ${skippedSearchUrl}건`,
  `- 방식: 제품 상세 GET 1회(+imweb 옵션 엔드포인트), 순차 실행·800ms 지연, 수집 코드와 같은 UA/Referer/타임아웃`,
  '',
  '## 분류별 건수 (상품 단위 판정은 상품별 행 참조)',
  '',
  '| 분류 | 건수 |',
  '| --- | ---: |',
  Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => `| ${c} | ${n} |`).join('\n') || '| (없음) | 0 |',
  '',
  '## 스마트스토어 probe',
  '',
  smartstoreProbe
    ? `- ${smartstoreProbe.roasterName} (${smartstoreProbe.productId}): HTTP ${smartstoreProbe.status}, ${smartstoreProbe.bytes} bytes, optionCombinations=${smartstoreProbe.hasOptionCombinations}, PRELOADED_STATE=${smartstoreProbe.hasPreloadedState}`
    : '- 표본 없음',
  '',
  '## 상품별 결과',
  '',
  '| 분류 | 플랫폼 | 상품 | 상세 |',
  '| --- | --- | --- | --- |',
  results.map((r) => `| ${r.code} | ${r.platform} | ${mdCell(r.roasterName)} ${mdCell(r.productName)} | ${mdCell(JSON.stringify(r.detail))} |`).join('\n'),
  '',
].join('\n');
fs.writeFileSync(path.join(outDir, 'report.md'), md, 'utf8');

console.log(`sampled: ${sample.length} (skipped search-url: ${skippedSearchUrl})`);
for (const [code, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(`  ${code}: ${n}`);
if (smartstoreProbe) console.log(`smartstore probe: HTTP ${smartstoreProbe.status}, bytes=${smartstoreProbe.bytes}, markers=${smartstoreProbe.hasOptionCombinations}/${smartstoreProbe.hasPreloadedState}`);
console.log(`report: ${outDir}`);

const hasDiff = results.some((r) => ['LIVE_PRICE_DIFF', 'LIVE_OPTION_NOT_IN_SNAPSHOT', 'LIVE_OPTION_NOT_ON_SITE'].includes(r.code));
if (strict && hasDiff) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
