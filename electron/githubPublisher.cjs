const { validateProducts } = require('./dataQuality.cjs');
const { markStaleProduct } = require('./collection/contract.cjs');
const { normalizeTastingNotes, mergeTastingNoteEvidence, reviewTastingNoteEvidence, getAcidityScore, getTasteScaleAcidityScore } = require('../src/services/tastingNotes.cjs');
const { getDisplayRoastLevel } = require('../src/services/roastLevel.cjs');

const DEFAULT_OWNER = 'Spacer2132';
const DEFAULT_REPO = 'beanpick';
const DEFAULT_BRANCH = 'main';
const DEFAULT_PATH = 'docs/products.json';
const SMARTSTORE_DISCOUNT_GUARD_MIN_ROWS = 20;
const SMARTSTORE_DISCOUNT_GUARD_MIN_RATIO = 0.5;
const SMARTSTORE_DISCOUNT_GUARD_MIN_RATE = 0.10;
// 한두 곳 수집이 통째로 실패하면 상품/로스터리 수가 확 줄어든다. 빈약한 목록으로 기존 게시본을 덮어쓰지 않도록 막는다.
const COUNT_GUARD_MIN_PREVIOUS = 20;
const COUNT_GUARD_MIN_RATIO = 0.5;
const ROASTER_COUNT_GUARD_MIN_PREVIOUS = 15;
const ROASTER_COUNT_GUARD_MIN_RATIO = 0.5;
const OPTION_GUARD_MIN_PREVIOUS = 5;
const OPTION_GUARD_MIN_RATIO = 0.5;
const OFFICIAL_DETAIL_PRESERVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 2026-08 Imweb 개편으로 확인된 모모스 현재 판매 상품. 상품번호 집합이 정확히 맞을 때만
// 기존 Cafe24 기준선(21개 안팎) 급감 가드를 한 번 통과시킨다. 만료 후에는 새 기준선만 사용한다.
const MOMOS_CATALOG_MIGRATION = {
  sourceName: '모모스커피',
  expiresAt: '2026-08-31T23:59:59.999Z',
  legacyIds: new Set([
    'momos-82', 'momos-83', 'momos-737', 'momos-1417', 'momos-2381',
    'momos-2758', 'momos-2840', 'momos-2832', 'momos-2826', 'momos-2841',
    'momos-2323', 'momos-2830', 'momos-2821', 'momos-2780', 'momos-2650',
    'momos-2169', 'momos-2783', 'momos-2664', 'momos-2047', 'momos-1977',
    'momos-2199',
  ]),
  currentIds: new Set([
    'momos-7360', 'momos-7357', 'momos-7354', 'momos-4932', 'momos-4876',
    'momos-4484', 'momos-4531', 'momos-2486', 'momos-2487', 'momos-3058',
    'momos-3658', 'momos-4183', 'momos-4243', 'momos-4775',
  ]),
};
const MAX_PUBLISH_ATTEMPTS = 3;
const INCOMPLETE_RUN_STATUSES = ['partial', 'blocked', 'failed', 'empty'];
// 한 곳이 막혀도 그 판매처만 마지막 정상본으로 바꿔 나머지는 게시한다(2026-12-23 사용자 승인).
// 대신 여러 곳이 한꺼번에 무너지거나 대체한 자료가 낡으면 전체를 막는다. 늘리려면 사용자 승인이 필요하다.
const SUBSTITUTED_ROASTER_BLOCK_COUNT = 3;
const SUBSTITUTED_ROASTER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SMARTSTORE_SLUG_BY_ROASTER = {
  '커피정경 로스터리': 'coffeejg',
};

function isSmartStoreUrl(url) {
  return /smartstore\.naver\.com/i.test(String(url || ''));
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function getSmartStoreSlugFromUrl(url) {
  const slug = String(url || '').match(/smartstore\.naver\.com\/([^/?#]+)/i)?.[1] || '';
  return slug && slug !== 'main' ? slug.toLowerCase() : '';
}

function getSmartStoreProductNo(url) {
  return String(url || '').match(/\/products\/(\d+)/i)?.[1] || '';
}

function normalizeSmartStoreProductUrl(url, product, option = {}) {
  const productNo = getSmartStoreProductNo(url);
  const storeSlug = productNo ? getSmartStoreSlug(product, option) : '';
  return isNaverMainProductUrl(url) && storeSlug
    ? `https://smartstore.naver.com/${storeSlug}/products/${productNo}`
    : String(url || '');
}

function getSmartStoreSlug(product, option = {}) {
  return getSmartStoreSlugFromUrl(option.productUrl)
    || getSmartStoreSlugFromUrl(product.productUrl)
    || getSmartStoreSlugFromUrl(option.storeUrl)
    || getSmartStoreSlugFromUrl(product.storeUrl)
    || SMARTSTORE_SLUG_BY_ROASTER[product.roasterName]
    || '';
}

function getSmartStoreMatchKeys(product, option = {}) {
  const productUrl = option.productUrl || product.productUrl || '';
  const productNo = getSmartStoreProductNo(productUrl);
  const storeSlug = getSmartStoreSlug(product, option);
  const productName = normalizeText(option.productName || product.productName);
  const roasterName = normalizeText(product.roasterName);
  const weight = Number(option.weight || product.weight || 0);
  const keys = [];

  if (storeSlug && productNo) keys.push(`product:${storeSlug}:${productNo}`);
  if (storeSlug && productName && weight > 0) keys.push(`name:${storeSlug}:${productName}:${weight}`);
  if (roasterName && productName && weight > 0) keys.push(`roaster:${roasterName}:${productName}:${weight}`);

  return keys;
}

function isSmartStoreProduct(product, option = {}) {
  return isSmartStoreUrl(product.productUrl)
    || isSmartStoreUrl(product.storeUrl)
    || isSmartStoreUrl(option.productUrl)
    || isSmartStoreUrl(option.storeUrl);
}

function getPriceRows(products) {
  const rows = [];

  for (const product of Array.isArray(products) ? products : []) {
    rows.push({ product, option: product });
    for (const option of Array.isArray(product?.priceOptions) ? product.priceOptions : []) {
      rows.push({ product, option });
    }
  }

  return rows;
}

function isDiscountRow(row) {
  const price = Number(row?.option?.price || 0);
  const originalPrice = Number(row?.option?.originalPrice || 0);
  return price > 0 && originalPrice > price;
}

function isNaverMainProductUrl(url) {
  return /smartstore\.naver\.com\/main\/products\//i.test(String(url || ''));
}

function isDirectSmartStoreProductUrl(url) {
  return isSmartStoreUrl(url) && !isNaverMainProductUrl(url) && /\/products\/\d+/i.test(String(url || ''));
}

function isGuardDiscountOption(option) {
  const price = Number(option?.price || 0);
  const originalPrice = Number(option?.originalPrice || 0);
  return price > 0 && originalPrice > price && (originalPrice - price) / originalPrice >= SMARTSTORE_DISCOUNT_GUARD_MIN_RATE;
}

function isGuardDiscountProduct(product) {
  if (product?.isSoldOut || !isSmartStoreProduct(product)) return false;
  if (isGuardDiscountOption(product)) return true;
  return (Array.isArray(product?.priceOptions) ? product.priceOptions : [])
    .some((option) => isSmartStoreProduct(product, option) && isGuardDiscountOption(option));
}

// getSmartStoreDiscountStats와 동일한 판정으로, 상품당 대표 할인 행 하나만 뽑는다
// (상품 단위 카운트와 정합을 맞추기 위함 — 옵션별로 여러 개 세지 않는다).
function getGuardDiscountRows(products) {
  const rows = [];
  for (const product of Array.isArray(products) ? products : []) {
    if (product?.isSoldOut || !isSmartStoreProduct(product)) continue;
    if (isGuardDiscountOption(product)) {
      rows.push({ product, option: product });
      continue;
    }
    const option = (Array.isArray(product?.priceOptions) ? product.priceOptions : [])
      .find((opt) => isSmartStoreProduct(product, opt) && isGuardDiscountOption(opt));
    if (option) rows.push({ product, option });
  }
  return rows;
}

function isPriceNearOriginal(price, originalPrice) {
  if (price <= 0 || originalPrice <= 0) return false;
  // 반올림 오차를 감안해 정상가의 97% 이상이면 "복귀"로 본다.
  return price >= originalPrice * 0.97;
}

// 할인 상품 수가 줄어든 게 (a) 실제로 할인이 끝나 가격이 정상가로 돌아간 것인지,
// (b) 수집이 실패해 할인 정보만 사라진 것인지 구분한다. (a)는 정상 상황이라 게시를 막지 않아야 한다.
function countUnexplainedDiscountLoss(previousProducts, nextProducts) {
  const previousRows = getGuardDiscountRows(previousProducts);
  if (previousRows.length === 0) return 0;

  const nextByKey = new Map();
  for (const row of getPriceRows(nextProducts)) {
    if (!isSmartStoreProduct(row.product, row.option)) continue;
    for (const key of getSmartStoreMatchKeys(row.product, row.option)) {
      if (!nextByKey.has(key)) nextByKey.set(key, row.option);
    }
  }

  let unexplained = 0;
  for (const row of previousRows) {
    const previousOriginal = Number(row.option.originalPrice || 0);
    const nextOption = getSmartStoreMatchKeys(row.product, row.option)
      .map((key) => nextByKey.get(key))
      .find(Boolean);

    if (!nextOption) {
      unexplained += 1; // 상품 자체가 사라짐 → 수집 실패 의심
      continue;
    }
    if (isGuardDiscountOption(nextOption)) continue; // 여전히 할인 중 → 정상 (nextStats에 이미 반영됨)
    if (isPriceNearOriginal(Number(nextOption.price || 0), previousOriginal)) continue; // 정상가로 복귀 → 진짜 할인 종료

    unexplained += 1; // 할인가는 그대로인데 정상가 정보만 사라짐 등 → 수집 실패 의심
  }
  return unexplained;
}

function buildPreviousSmartStoreDiscountMap(previousSnapshot) {
  const map = new Map();
  const previousProducts = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];

  for (const row of getPriceRows(previousProducts)) {
    if (!isSmartStoreProduct(row.product, row.option) || !isDiscountRow(row)) continue;
    const originalPrice = Number(row.option.originalPrice);

    for (const key of getSmartStoreMatchKeys(row.product, row.option)) {
      const current = map.get(key);
      if (!current || originalPrice > current.originalPrice) {
        map.set(key, {
          originalPrice,
          weight: Number(row.option.weight || row.product.weight || 0),
          productUrl: isDirectSmartStoreProductUrl(row.option.productUrl) ? row.option.productUrl : '',
          storeUrl: isSmartStoreUrl(row.product.storeUrl) ? row.product.storeUrl : '',
        });
      }
    }
  }

  return map;
}

function cloneProducts(products) {
  return (Array.isArray(products) ? products : []).map((product) => ({
    ...product,
    priceOptions: Array.isArray(product?.priceOptions)
      ? product.priceOptions.map((option) => ({ ...option }))
      : product?.priceOptions,
  }));
}

function preserveOptionOriginalPrice(product, option, previousDiscounts) {
  const price = Number(option?.price || 0);
  const currentOriginal = Number(option?.originalPrice || 0);
  if (price <= 0 || currentOriginal > price || !isSmartStoreProduct(product, option)) return 0;

  // 다른 용량의 정상가가 붙지 않도록, 복원할 정상가의 출처 용량이 이 옵션 용량과 같을 때만 인정한다.
  const optionWeight = Number(option?.weight || 0);
  const match = getSmartStoreMatchKeys(product, option)
    .map((key) => previousDiscounts.get(key))
    .find((item) => Number(item?.originalPrice || 0) > price
      && (!optionWeight || !item?.weight || Number(item.weight) === optionWeight));

  if (!match) return 0;
  option.originalPrice = Number(match.originalPrice);
  if (isNaverMainProductUrl(option.productUrl) && match.productUrl) {
    option.productUrl = match.productUrl;
  }
  if (!product.storeUrl && match.storeUrl) {
    product.storeUrl = match.storeUrl;
  }
  return 1;
}

function preservePreviousSmartStoreDiscounts(products, previousSnapshot) {
  const cloned = cloneProducts(products);
  const previousDiscounts = buildPreviousSmartStoreDiscountMap(previousSnapshot);
  let preservedCount = 0;

  if (previousDiscounts.size === 0) {
    return { products: cloned, preservedCount };
  }

  for (const product of cloned) {
    const options = Array.isArray(product?.priceOptions) ? product.priceOptions : [];
    // 용량 옵션이 있으면 상단 price/weight는 서로 다른 옵션(예: 200g 판매가 + 1kg 대표용량)이 섞여 있어,
    // 상단에 이전 정상가를 복원하면 엉뚱한 용량의 정상가가 붙는다. 옵션이 있으면 옵션별로만 복원한다.
    if (options.length === 0) {
      preservedCount += preserveOptionOriginalPrice(product, product, previousDiscounts);
    } else {
      for (const option of options) {
        preservedCount += preserveOptionOriginalPrice(product, option, previousDiscounts);
      }
    }
  }

  return { products: cloned, preservedCount };
}

function buildPreviousTastingNoteMap(previousSnapshot) {
  const map = new Map();
  const previousProducts = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];

  for (const product of previousProducts) {
    const id = normalizeText(product?.id);
    const evidence = reviewTastingNoteEvidence(product.tastingNoteEvidence || [], product.productName);
    const supportedNotes = new Set(normalizeTastingNotes(
      evidence.filter((entry) => !entry.reviewReason).map((entry) => entry.text),
      { limit: Infinity, explicitEvidence: true },
    ));
    const notes = normalizeTastingNotes(product?.tastingNotes, { limit: 5 })
      .filter((note) => supportedNotes.has(note));
    if (!id || notes.length === 0) continue;
    if (map.has(id)) {
      map.set(id, null);
    } else {
      map.set(id, { notes, evidence, preservedAt: product.tastingNotesPreservedAt || '' });
    }
  }

  return map;
}

function preservePreviousTastingNotes(products, previousSnapshot, publishedAt) {
  const previousNotes = buildPreviousTastingNoteMap(previousSnapshot);
  let preservedCount = 0;

  for (const product of products) {
    product.tastingNoteEvidence = reviewTastingNoteEvidence(product.tastingNoteEvidence || [], product.productName);
    const currentNotes = normalizeTastingNotes(
      product.tastingNoteEvidence.filter((entry) => !entry.reviewReason).map((entry) => entry.text),
      { limit: 5, explicitEvidence: true },
    );
    product.tastingNotes = currentNotes;
    if (currentNotes.length > 0) {
      delete product.tastingNotesPreservedAt;
    } else {
      const match = previousNotes.get(normalizeText(product?.id));
      if (match) {
        product.tastingNotes = match.notes;
        if (product.tastingNoteEvidence.length === 0) product.tastingNoteEvidence = match.evidence;
        product.tastingNotesPreservedAt = match.preservedAt || publishedAt;
        preservedCount += 1;
      }
    }

    const tasteScaleScore = getTasteScaleAcidityScore(product.tasteScale);
    product.acidityScore = tasteScaleScore !== null ? tasteScaleScore : getAcidityScore(product.tastingNotes, getDisplayRoastLevel(product));
    product.acidityScoreSource = tasteScaleScore !== null ? 'tasteScale' : 'tastingNotes';
  }

  return { products, preservedCount };
}

function isOfficialMallProduct(product) {
  const urls = [product?.productUrl, product?.storeUrl].map((value) => String(value || ''));
  return urls.some((url) => /^https?:\/\//i.test(url)) && !urls.some((url) => isSmartStoreUrl(url));
}

function getOfficialDetailMatchKeys(product) {
  const keys = [];
  const id = normalizeText(product?.id);
  const productUrl = normalizeText(product?.productUrl);
  const roaster = normalizeText(product?.roasterName);
  const name = normalizeText(product?.productName);
  if (id) keys.push(`id:${id}`);
  if (productUrl) keys.push(`url:${productUrl}`);
  if (roaster && name) keys.push(`name:${roaster}:${name}`);
  return keys;
}

function buildPreviousOfficialDetailMap(previousSnapshot) {
  const map = new Map();
  for (const product of Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : []) {
    if (!isOfficialMallProduct(product)) continue;
    for (const key of getOfficialDetailMatchKeys(product)) {
      if (!map.has(key)) {
        map.set(key, product);
      } else if (map.get(key) !== product) {
        map.set(key, null);
      }
    }
  }
  return map;
}

function isOfficialDetailFresh(previousSnapshot, previousProduct, publishedAt) {
  const currentAt = Date.parse(publishedAt || '');
  const previousAt = Date.parse(previousProduct?.officialDetailPreservedAt || previousSnapshot?.publishedAt || '');
  // 과거 스냅샷에 시각이 없던 경우는 최초 마이그레이션용으로 한 번 허용한다.
  if (!Number.isFinite(previousAt) || !Number.isFinite(currentAt)) return true;
  const age = currentAt - previousAt;
  return age >= 0 && age <= OFFICIAL_DETAIL_PRESERVE_TTL_MS;
}

function preservePreviousOfficialDetails(products, previousSnapshot, publishedAt) {
  const cloned = cloneProducts(products);
  const previousDetails = buildPreviousOfficialDetailMap(previousSnapshot);
  let preservedCount = 0;

  for (const product of cloned) {
    if (!isOfficialMallProduct(product)) continue;
    const previous = getOfficialDetailMatchKeys(product)
      .map((key) => previousDetails.get(key))
      .find(Boolean);
    if (!previous || !isOfficialDetailFresh(previousSnapshot, previous, publishedAt)) continue;

    const currentOptions = Array.isArray(product.priceOptions) ? product.priceOptions : [];
    const previousOptions = Array.isArray(previous.priceOptions) ? previous.priceOptions : [];
    const currentWeight = Number(product.weight || 0);
    const currentPrice = Number(product.price || 0);
    const copyOptions = currentOptions.length === 0
      && previousOptions.length > 0
      && (currentWeight <= 0 || previousOptions.length >= 2);
    const copyRepresentative = currentWeight <= 0 || currentPrice <= 0;
    if (!copyOptions && !copyRepresentative) continue;

    if (copyOptions) product.priceOptions = previousOptions.map((option) => ({ ...option }));
    if (copyRepresentative && Number(previous.weight || 0) > 0 && Number(previous.price || 0) > 0) {
      product.weight = Number(previous.weight);
      product.price = Number(previous.price);
      product.originalPrice = previous.originalPrice;
      product.weightLabel = previous.weightLabel;
      product.priceLabel = previous.priceLabel;
    }

    product.officialDetailPreservedAt = previous.officialDetailPreservedAt
      || previousSnapshot?.publishedAt
      || publishedAt;
    preservedCount += 1;
  }

  return { products: cloned, preservedCount };
}

function normalizeSmartStoreProductUrls(products) {
  for (const product of products) {
    if (isNaverMainProductUrl(product.productUrl)) {
      product.productUrl = normalizeSmartStoreProductUrl(product.productUrl, product);
    }
    for (const option of Array.isArray(product?.priceOptions) ? product.priceOptions : []) {
      if (isNaverMainProductUrl(option.productUrl)) {
        option.productUrl = normalizeSmartStoreProductUrl(option.productUrl, product, option);
      }
    }
  }
  return products;
}

function getSmartStoreDiscountStats(products) {
  const smartStoreProducts = (Array.isArray(products) ? products : [])
    .filter((product) => isSmartStoreProduct(product));
  return {
    total: smartStoreProducts.length,
    discountCount: smartStoreProducts.filter(isGuardDiscountProduct).length,
  };
}

function countDistinctRoasters(products) {
  return new Set(
    (Array.isArray(products) ? products : [])
      .map((product) => normalizeText(product?.roasterName))
      .filter(Boolean),
  ).size;
}

function countByRoaster(products) {
  const counts = new Map();
  for (const product of Array.isArray(products) ? products : []) {
    const name = normalizeText(product?.roasterName);
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

function getRoasterProductIds(products, roasterName) {
  return (Array.isArray(products) ? products : [])
    .filter((product) => normalizeText(product?.roasterName) === normalizeText(roasterName))
    .map((product) => normalizeText(product?.id))
    .filter(Boolean);
}

function isApprovedMomosCatalogMigration(previousSnapshot, snapshot, previousProducts, nextProducts) {
  const migrationTime = Date.parse(snapshot?.publishedAt || '');
  const expiryTime = Date.parse(MOMOS_CATALOG_MIGRATION.expiresAt);
  if (!Number.isFinite(migrationTime) || migrationTime > expiryTime) return false;

  const previousIds = getRoasterProductIds(previousProducts, MOMOS_CATALOG_MIGRATION.sourceName);
  const currentIds = getRoasterProductIds(nextProducts, MOMOS_CATALOG_MIGRATION.sourceName);
  if (previousIds.length < 15 || currentIds.length !== MOMOS_CATALOG_MIGRATION.currentIds.size) return false;
  if (!previousIds.every((id) => MOMOS_CATALOG_MIGRATION.legacyIds.has(id))) return false;
  if (!currentIds.every((id) => MOMOS_CATALOG_MIGRATION.currentIds.has(id))) return false;
  if (!MOMOS_CATALOG_MIGRATION.currentIds.has(currentIds[0])) return false;
  return new Set(currentIds).size === MOMOS_CATALOG_MIGRATION.currentIds.size;
}

// 전체/로스터리 수는 안 줄어도 특정 로스터리 한 곳만 차단(캡차 등)으로 통째로 무너지는 경우를 잡는다.
function findCollapsedRoaster(previousProducts, nextProducts) {
  const previousCounts = countByRoaster(previousProducts);
  const nextCounts = countByRoaster(nextProducts);
  for (const [name, previousCount] of previousCounts) {
    if (previousCount < ROASTER_COUNT_GUARD_MIN_PREVIOUS) continue;
    const nextCount = nextCounts.get(name) || 0;
    if (nextCount < Math.ceil(previousCount * ROASTER_COUNT_GUARD_MIN_RATIO)) {
      return { name, previousCount, nextCount };
    }
  }
  return null;
}

function getProductMatchKeys(product) {
  const keys = [];
  const id = normalizeText(product?.id);
  const roaster = normalizeText(product?.roasterName);
  const name = normalizeText(product?.productName);
  if (id) keys.push(`id:${id}`);
  if (roaster && name) keys.push(`name:${roaster}:${name}`);
  return keys;
}

function hasMultiplePriceOptions(product) {
  return Array.isArray(product?.priceOptions) && product.priceOptions.length >= 2;
}

function findCollapsedOptionRoaster(previousProducts, nextProducts) {
  const nextByKey = new Map();
  for (const product of Array.isArray(nextProducts) ? nextProducts : []) {
    for (const key of getProductMatchKeys(product)) {
      if (!nextByKey.has(key)) nextByKey.set(key, product);
    }
  }

  const previousByRoaster = new Map();
  for (const product of Array.isArray(previousProducts) ? previousProducts : []) {
    if (!hasMultiplePriceOptions(product)) continue;
    const roaster = normalizeText(product?.roasterName);
    if (!roaster) continue;
    const nextProduct = getProductMatchKeys(product).map((key) => nextByKey.get(key)).find(Boolean);
    // 상세 응답을 완전히 확인했다는 표시가 있을 때만 실제 단일 용량 전환으로 인정한다.
    // 배열이 1개라는 사실만으로는 부분 수집(나머지 옵션 소실)과 구분할 수 없다.
    const isConfirmedSingle = nextProduct?.priceOptionsComplete === true
      && nextProduct?.priceOptionsQualityIssue !== true
      && ((Array.isArray(nextProduct?.priceOptions) && nextProduct.priceOptions.length === 1)
        || (!Array.isArray(nextProduct?.priceOptions) && Number(nextProduct?.weight || 0) > 0 && Number(nextProduct?.price || 0) > 0));
    const isStillMultiple = hasMultiplePriceOptions(nextProduct);
    const current = previousByRoaster.get(roaster) || { name: product.roasterName, previousCount: 0, unexplainedCount: 0 };
    current.previousCount += 1;
    if (!isStillMultiple && !isConfirmedSingle) current.unexplainedCount += 1;
    previousByRoaster.set(roaster, current);
  }

  for (const result of previousByRoaster.values()) {
    if (result.previousCount < OPTION_GUARD_MIN_PREVIOUS) continue;
    if (result.unexplainedCount >= Math.ceil(result.previousCount * OPTION_GUARD_MIN_RATIO)) return result;
  }
  return null;
}

// 직전 게시본의 상품이 실제로 마지막 확인된 시각. 이미 이월된 상품은 그때의 시각을 이어받는다.
// 직전 게시 시각을 매번 새로 적으면 며칠째 못 받은 자료도 늘 방금 것으로 보인다.
function getObservedAt(previousProduct, previousSnapshot) {
  return previousProduct?.isStale || previousProduct?.roasterPreservedReason
    ? previousProduct.lastObservedAt || null
    : previousSnapshot?.publishedAt || null;
}

// 불완전하게 수집된 판매처는 이번 수집분을 버리고 직전 게시본의 그 판매처 상품으로 통째로 바꾼다.
// 불완전한 판매처는 이렇게만 게시되므로, 직전 게시본이 곧 판매처별 마지막 정상본이다.
function substituteIncompleteRoasters(products, previousSnapshot, collectionRuns) {
  const previousProducts = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];
  let nextProducts = Array.isArray(products) ? products : [];
  const substituted = new Map();

  for (const run of normalizeCollectionRuns(collectionRuns)) {
    if (!INCOMPLETE_RUN_STATUSES.includes(run.status)) continue;
    const name = normalizeText(run.roasterName);
    const lastGood = previousProducts.filter((product) => normalizeText(product?.roasterName) === name);
    // 정상본이 없으면 대체하지 않는다. 게시 가드가 막는다.
    if (lastGood.length === 0) continue;
    nextProducts = nextProducts
      .filter((product) => normalizeText(product?.roasterName) !== name)
      .concat(lastGood.map((product) => ({
        ...product,
        roasterPreservedAt: getObservedAt(product, previousSnapshot),
        roasterPreservedReason: '수집 실패로 이전 데이터 유지',
      })));
    substituted.set(name, { roasterName: run.roasterName, status: run.status });
  }

  return { products: nextProducts, substituted };
}

// 대체한 판매처마다 자료가 얼마나 오래됐는지 적는다. 시각을 모르면 ageHours가 null이고, 게시 가드가 막는다.
function describeSubstitutedRoasters(products, substituted, preservedRoasters, publishedAt) {
  const targets = new Map(substituted);
  for (const roasterName of preservedRoasters) {
    const name = normalizeText(roasterName);
    if (!targets.has(name)) targets.set(name, { roasterName, status: 'collapsed' });
  }
  return [...targets].map(([name, target]) => {
    const observedMs = Math.max(0, ...products
      .filter((product) => product?.roasterPreservedReason && normalizeText(product?.roasterName) === name)
      .map((product) => Date.parse(product.roasterPreservedAt || '') || 0));
    return {
      ...target,
      observedAt: observedMs ? new Date(observedMs).toISOString() : null,
      ageHours: observedMs ? Math.max(0, (Date.parse(publishedAt) - observedMs) / 3600000) : null,
    };
  });
}

// 한두 곳 로스터리 수집이 네트워크 지연이나 네이버 차단으로 실패(0개 또는 절반 이하 급감)한 경우,
// 이전 정상 스냅샷에 있던 해당 로스터리의 상품들을 보존하여 전체 발행 중단과 상품 소실을 방지한다.
function preservePreviousCollapsedRoasters(products, previousSnapshot) {
  const safeProducts = Array.isArray(products) ? [...products] : [];
  const previousProducts = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];
  if (previousProducts.length === 0) {
    return { products: safeProducts, preservedRoasters: [], preservedCount: 0 };
  }

  const previousCounts = countByRoaster(previousProducts);
  const currentCounts = countByRoaster(safeProducts);
  const preservedRoasters = [];
  let preservedCount = 0;

  for (const [normalizedRoaster, previousCount] of previousCounts) {
    if (previousCount < ROASTER_COUNT_GUARD_MIN_PREVIOUS) continue;

    const samplePrev = previousProducts.find((p) => normalizeText(p?.roasterName) === normalizedRoaster);
    const displayRoasterName = samplePrev?.roasterName || normalizedRoaster;

    // 공식 카탈로그 마이그레이션(예: 모모스 개편)은 보존 대상에서 제외
    if (
      displayRoasterName === MOMOS_CATALOG_MIGRATION.sourceName
      && isApprovedMomosCatalogMigration(previousSnapshot, { products: safeProducts }, previousProducts, safeProducts)
    ) {
      continue;
    }

    const currentCount = currentCounts.get(normalizedRoaster) || 0;
    const threshold = Math.ceil(previousCount * ROASTER_COUNT_GUARD_MIN_RATIO);

    // 이전 대비 절반 미만으로 줄어든 경우(수집 실패/차단) 이전 정상 스냅샷의 상품들을 보존
    if (currentCount < threshold) {
      preservedRoasters.push(displayRoasterName);
      const currentKeys = new Set(
        safeProducts
          .filter((p) => normalizeText(p?.roasterName) === normalizedRoaster)
          .flatMap((p) => getProductMatchKeys(p))
      );

      for (const prevProduct of previousProducts) {
        if (normalizeText(prevProduct?.roasterName) !== normalizedRoaster) continue;
        const keys = getProductMatchKeys(prevProduct);
        const alreadyExists = keys.some((k) => currentKeys.has(k));
        if (!alreadyExists) {
          safeProducts.push({
            ...prevProduct,
            roasterPreservedAt: getObservedAt(prevProduct, previousSnapshot),
            roasterPreservedReason: '수집 결손으로 직전 정상 스냅샷에서 보존',
          });
          preservedCount += 1;
        }
      }
    }
  }

  return { products: safeProducts, preservedRoasters, preservedCount };
}

function normalizeCollectionRuns(collectionRuns) {
  if (!Array.isArray(collectionRuns)) return [];
  return collectionRuns
    .filter((run) => run && typeof run === 'object')
    .map((run) => ({
      sourceId: String(run.sourceId || '').trim(),
      roasterName: String(run.roasterName || run.sourceId || '').trim(),
      status: String(run.status || '').trim().toLowerCase(),
      itemCount: Number(run.itemCount || 0),
      usedFallback: Boolean(run.usedFallback),
    }))
    .filter((run) => run.sourceId || run.roasterName);
}

function getCollectionRunBlockReason(collectionRuns, substitutedRoasters = undefined) {
  const incompleteRuns = normalizeCollectionRuns(collectionRuns).filter((run) => INCOMPLETE_RUN_STATUSES.includes(run.status));
  const substitutedNames = new Set((substitutedRoasters || []).map((item) => normalizeText(item.roasterName)));
  // 게시본을 만들 때 정상본으로 바꾼 판매처만 통과시킨다. 화면이 자체 보관본으로 메웠다는 표시만으로는 부족하다.
  const incomplete = incompleteRuns
    .find((run) => (substitutedRoasters ? !substitutedNames.has(normalizeText(run.roasterName)) : !run.usedFallback));
  if (!incomplete) return getSubstitutionBlockReason(incompleteRuns, substitutedRoasters || []);
  const label = incomplete.roasterName || incomplete.sourceId || '알 수 없는 판매처';
  const statusLabel = {
    partial: '부분 수집',
    blocked: '접근 차단',
    failed: '수집 실패',
    empty: '상품 0개 수집',
  }[incomplete.status] || incomplete.status;
  return `'${label}'이(가) ${statusLabel} 상태라 게시를 중단했습니다. 전체 목록을 확인한 뒤 다시 시도해주세요.`;
}

function getSubstitutionBlockReason(incompleteRuns, substitutedRoasters) {
  const names = new Map([...incompleteRuns, ...substitutedRoasters].map((item) => [normalizeText(item.roasterName), item.roasterName]));
  if (names.size >= SUBSTITUTED_ROASTER_BLOCK_COUNT) {
    return `판매처 ${names.size}곳(${[...names.values()].join(', ')})이 한꺼번에 제대로 수집되지 않아 게시를 중단했습니다. 네트워크나 차단 여부를 확인해주세요.`;
  }
  const tooOld = substitutedRoasters
    .find((item) => item.ageHours === null || !(item.ageHours * 3600000 <= SUBSTITUTED_ROASTER_MAX_AGE_MS));
  if (tooOld) {
    return `'${tooOld.roasterName}' 자료가 7일 넘게 갱신되지 않아 게시를 중단했습니다(마지막 확인: ${tooOld.observedAt || '알 수 없음'}). 해당 판매처 수집을 고쳐주세요.`;
  }
  return '';
}

function getPublishBlockReason(previousSnapshot, snapshot, collectionRuns = undefined) {
  const previousProducts = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];
  const nextProducts = Array.isArray(snapshot?.products) ? snapshot.products : [];
  const observedCollectionRuns = collectionRuns === undefined
    ? snapshot?.quality?.collectionRuns
    : collectionRuns;
  const collectionBlockReason = getCollectionRunBlockReason(observedCollectionRuns, snapshot?.quality?.substitutedRoasters);
  if (collectionBlockReason) return collectionBlockReason;
  if (previousProducts.length === 0) return '';

  // 전체 상품 수 또는 로스터리 수가 이전의 절반 밑으로 떨어지면 일부 로스터리 수집이 통째로 실패한 것으로 보고 막는다.
  if (previousProducts.length >= COUNT_GUARD_MIN_PREVIOUS) {
    if (nextProducts.length < Math.ceil(previousProducts.length * COUNT_GUARD_MIN_RATIO)) {
      return `상품 수가 이전 ${previousProducts.length}개에서 현재 ${nextProducts.length}개로 절반 이하로 줄어 게시를 중단했습니다. 일부 로스터리 수집이 실패했을 수 있습니다.`;
    }
    const previousRoasters = countDistinctRoasters(previousProducts);
    const nextRoasters = countDistinctRoasters(nextProducts);
    if (previousRoasters >= 2 && nextRoasters < Math.ceil(previousRoasters * COUNT_GUARD_MIN_RATIO)) {
      return `로스터리 수가 이전 ${previousRoasters}곳에서 현재 ${nextRoasters}곳으로 절반 이하로 줄어 게시를 중단했습니다. 일부 로스터리 수집이 실패했을 수 있습니다.`;
    }

    const collapsed = findCollapsedRoaster(previousProducts, nextProducts);
    if (collapsed && !(
      collapsed.name === MOMOS_CATALOG_MIGRATION.sourceName
      && isApprovedMomosCatalogMigration(previousSnapshot, snapshot, previousProducts, nextProducts)
    )) {
      return `'${collapsed.name}' 상품 수가 이전 ${collapsed.previousCount}개에서 현재 ${collapsed.nextCount}개로 절반 이하로 줄어 게시를 중단했습니다. 해당 로스터리 수집이 막혔을 수 있습니다(예: 네이버 차단).`;
    }
  }

  const collapsedOptions = findCollapsedOptionRoaster(previousProducts, nextProducts);
  if (collapsedOptions) {
    return `'${collapsedOptions.name}' 여러 용량 상품이 이전 ${collapsedOptions.previousCount}개 중 ${collapsedOptions.unexplainedCount}개에서 옵션 없이 수집되어 게시를 중단했습니다. 상세 옵션 수집이 실패했을 수 있습니다.`;
  }

  const previousStats = getSmartStoreDiscountStats(previousProducts);
  const nextStats = getSmartStoreDiscountStats(nextProducts);
  if (
    previousStats.discountCount >= SMARTSTORE_DISCOUNT_GUARD_MIN_ROWS
    && nextStats.total >= SMARTSTORE_DISCOUNT_GUARD_MIN_ROWS
    && nextStats.discountCount < Math.ceil(previousStats.discountCount * SMARTSTORE_DISCOUNT_GUARD_MIN_RATIO)
  ) {
    // 할인이 줄어든 것 자체으론 안 막는다 — 그중 "설명 안 되는"(정상가 복귀도 아니고 상품이 사라진) 감소만 문제 삼는다.
    // 월초처럼 여러 로스터리가 동시에 할인을 끝내면 이 값이 커서 정상 통과한다.
    const unexplained = countUnexplainedDiscountLoss(previousProducts, nextProducts);
    if (unexplained >= Math.ceil(previousStats.discountCount * SMARTSTORE_DISCOUNT_GUARD_MIN_RATIO)) {
      return `스마트스토어 정상가/할인 정보가 이전 ${previousStats.discountCount}개에서 현재 ${nextStats.discountCount}개로 크게 줄어 게시를 중단했습니다(원인 불명 ${unexplained}건).`;
    }
  }

  return '';
}

// 수집에 실패해 직전 스냅샷에서 살린 상품은 "방금 전 확인"으로 내보내지 않는다.
// 값 자체는 그대로 둔다. 가격·정상가를 지우면 할인 가드가 수집 실패로 오해한다.
function markPreservedProductFreshness(products, previousSnapshot, publishedAt) {
  // 이월 시각이 안 적힌 상품(화면 보관본)은 직전 게시본에 남은 그 판매처의 마지막 확인 시각을 쓴다.
  const observedByRoaster = new Map();
  for (const product of previousSnapshot?.products || []) {
    const name = normalizeText(product?.roasterName);
    const observedAt = getObservedAt(product, previousSnapshot) || '';
    if (observedAt > (observedByRoaster.get(name) || '')) observedByRoaster.set(name, observedAt);
  }
  const nowMs = new Date(publishedAt).getTime() || Date.now();
  let staleCount = 0;

  const next = products.map((product) => {
    if (!product?.roasterPreservedReason) return product;
    const observedAt = product.roasterPreservedAt
      || observedByRoaster.get(normalizeText(product.roasterName))
      || previousSnapshot?.publishedAt;
    staleCount += 1;
    return markStaleProduct(product, {
      observedAtMs: observedAt ? new Date(observedAt).getTime() : null,
      nowMs,
      reason: product.roasterPreservedReason,
    });
  });

  return { products: next, staleCount };
}

// 같은 상품의 확인된 대표 사진만 보존한다. 가격·옵션·수집 상태는 현재 값 그대로 둔다.
function preservePreviousImages(products, previousSnapshot) {
  const key = (product) => JSON.stringify([product.id, product.productUrl, product.roasterName, product.productName]);
  const previous = new Map();
  for (const product of previousSnapshot?.products || []) {
    if (!product.id || !product.productUrl || !/^https:\/\//i.test(product.imageUrl || '')) continue;
    const identity = key(product);
    previous.set(identity, previous.has(identity) ? '' : product.imageUrl);
  }
  return products.map((product) => {
    if (product.imageUrl || !product.id || !product.productUrl) return product;
    const imageUrl = previous.get(key(product));
    return imageUrl ? { ...product, imageUrl } : product;
  });
}

function buildGithubSnapshot(products, publishedAt = new Date().toISOString(), { previousSnapshot = null, collectionRuns = [] } = {}) {
  const substitution = substituteIncompleteRoasters(products, previousSnapshot, collectionRuns);
  const preservedRoastersResult = preservePreviousCollapsedRoasters(substitution.products, previousSnapshot);
  const substitutedRoasters = describeSubstitutedRoasters(
    preservedRoastersResult.products, substitution.substituted, preservedRoastersResult.preservedRoasters, publishedAt,
  );
  const preservedDiscounts = preservePreviousSmartStoreDiscounts(preservedRoastersResult.products, previousSnapshot);
  const preservedDetails = preservePreviousOfficialDetails(preservedDiscounts.products, previousSnapshot, publishedAt);
  const preservedNotes = preservePreviousTastingNotes(preservedDetails.products, previousSnapshot, publishedAt);
  const staleMarked = markPreservedProductFreshness(preservedNotes.products, previousSnapshot, publishedAt);
  const normalizedProducts = normalizeSmartStoreProductUrls(staleMarked.products);
  const { clean, excluded, flagged, report, optionExcluded } = validateProducts(preservePreviousImages(normalizedProducts, previousSnapshot));

  return {
    publishedAt,
    count: clean.length,
    products: clean,
    quality: {
      ...report,
      excluded,
      flagged,
      optionExcluded,
      preservedRoasters: preservedRoastersResult.preservedRoasters,
      preservedRoasterProductCount: preservedRoastersResult.preservedCount,
      preservedDiscountCount: preservedDiscounts.preservedCount,
      preservedOfficialDetailCount: preservedDetails.preservedCount,
      preservedTastingNoteCount: preservedNotes.preservedCount,
      staleProductCount: staleMarked.staleCount,
      substitutedRoasters,
      collectionRuns: normalizeCollectionRuns(collectionRuns),
    },
  };
}

function githubContentsUrl({ owner = DEFAULT_OWNER, repo = DEFAULT_REPO, path = DEFAULT_PATH, branch = DEFAULT_BRANCH } = {}) {
  const encodedPath = String(path).split('/').map(encodeURIComponent).join('/');
  return `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'BeanPick',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function parseGithubSnapshotContent(content) {
  if (!content) return null;

  try {
    const text = Buffer.from(String(content).replace(/\s+/g, ''), 'base64').toString('utf8');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed?.products) ? parsed : null;
  } catch {
    return null;
  }
}

async function readExistingFile({ fetchImpl, token, owner, repo, path, branch }) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  // 본문 읽기(json/text)까지 타이머 보호 안에 둔다.
  try {
    const response = await fetchImpl(githubContentsUrl({ owner, repo, path, branch }), {
      headers: githubHeaders(token),
      signal: controller.signal,
    });

    if (response.ok) {
      const json = await response.json();
      const sha = json?.sha;
      if (typeof sha !== 'string' || !sha) throw new Error('기존 게시본의 SHA를 확인하지 못했습니다.');
      let snapshot = parseGithubSnapshotContent(json.content);
      // Contents 응답에서 큰 파일의 본문이 빠지면 같은 SHA의 Git blob을 읽는다.
      if (!snapshot && /^[a-f0-9]{40}$/i.test(sha)) {
        const blob = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/git/blobs/${sha}`, {
          headers: githubHeaders(token),
          signal: controller.signal,
        });
        if (!blob.ok) throw new Error(`기존 게시본 본문을 읽지 못했습니다 (${blob.status}).`);
        const data = await blob.json();
        if (data?.encoding === 'base64') snapshot = parseGithubSnapshotContent(data.content);
      }
      if (!snapshot) throw new Error('기존 게시본 본문이 올바르지 않아 게시를 중단했습니다.');
      return { sha, snapshot };
    }

    if (response.status === 404) return { sha: '', snapshot: null };

    const message = await response.text().catch(() => '');
    throw new Error(message || `GitHub 파일 확인 실패 (${response.status})`);
  } finally {
    clearTimeout(timeoutId);
  }
}

function isRetryablePublishStatus(status) {
  // sha 충돌(409/422), 혼잡/한도(429), 일시적 서버 오류(5xx)는 재시도 가치가 있다. 잘못된 토큰·없는 경로는 재시도해도 소용없다.
  return status === 409 || status === 422 || status === 429 || status >= 500;
}

async function publishProductsToGitHub({
  products,
  collectionRuns = [],
  token = process.env.GITHUB_TOKEN || '',
  owner = DEFAULT_OWNER,
  repo = DEFAULT_REPO,
  path = DEFAULT_PATH,
  branch = DEFAULT_BRANCH,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
} = {}) {
  if (!token) {
    return { ok: false, error: 'GitHub 토큰이 없습니다. .env 파일의 GITHUB_TOKEN= 뒤에 토큰을 붙여넣고 앱을 다시 실행해주세요.' };
  }

  try {
    let existing = await readExistingFile({ fetchImpl, token, owner, repo, path, branch });
    let snapshot;
    let json = null;

    // 충돌 뒤에는 최신 게시본을 기준으로 보존과 게시 보호 검사를 다시 한다.
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
      snapshot = buildGithubSnapshot(products, now(), { previousSnapshot: existing.snapshot, collectionRuns });
      const blockReason = getPublishBlockReason(existing.snapshot, snapshot, collectionRuns);
      if (blockReason) {
        return {
          ok: false,
          error: blockReason,
          count: snapshot.count,
          substitutedRoasters: snapshot.quality.substitutedRoasters,
          preservedDiscountCount: snapshot.quality.preservedDiscountCount,
          preservedOfficialDetailCount: snapshot.quality.preservedOfficialDetailCount,
          preservedTastingNoteCount: snapshot.quality.preservedTastingNoteCount,
        };
      }
      const contentBase64 = Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8').toString('base64');
      const body = {
        message: `Update BeanPick iPhone snapshot (${snapshot.count} products)`,
        content: contentBase64,
        branch,
      };
      if (existing.sha) body.sha = existing.sha;

      const controller = new AbortController();
      // products.json(약 1MB) 업로드는 발행의 마지막 단계라 5초로는 위험하다.
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      let response;
      let okJson = null;
      let errMessage = '';
      try {
        response = await fetchImpl(githubContentsUrl({ owner, repo, path, branch }), {
          method: 'PUT',
          headers: githubHeaders(token),
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        // 본문 읽기까지 타이머 보호 안에 둔다.
        if (response.ok) {
          okJson = await response.json();
        } else {
          errMessage = await response.text().catch(() => '');
        }
      } finally {
        clearTimeout(timeoutId);
      }

      if (response.ok) {
        json = okJson;
        break;
      }

      const message = errMessage;
      if (attempt >= MAX_PUBLISH_ATTEMPTS || !isRetryablePublishStatus(response.status)) {
        throw new Error(message || `GitHub 게시 실패 (${response.status})`);
      }
      if (response.status === 409 || response.status === 422) {
        const refreshed = await readExistingFile({ fetchImpl, token, owner, repo, path, branch });
        if (existing.sha && !refreshed.sha) throw new Error('재시도 중 기존 게시본이 사라져 게시를 중단했습니다.');
        existing = refreshed;
      }
    }
    return {
      ok: true,
      count: snapshot.count,
      publishedAt: snapshot.publishedAt,
      path: json?.content?.path || path,
      commitSha: json?.commit?.sha || '',
      excludedCount: snapshot.quality.excludedCount,
      flaggedCount: snapshot.quality.flaggedCount,
      substitutedRoasters: snapshot.quality.substitutedRoasters,
      preservedRoasters: snapshot.quality.preservedRoasters,
      preservedRoasterProductCount: snapshot.quality.preservedRoasterProductCount,
      preservedDiscountCount: snapshot.quality.preservedDiscountCount,
      preservedOfficialDetailCount: snapshot.quality.preservedOfficialDetailCount,
      preservedTastingNoteCount: snapshot.quality.preservedTastingNoteCount,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'GitHub 게시 중 알 수 없는 오류가 발생했습니다.',
    };
  }
}

module.exports = {
  buildGithubSnapshot,
  publishProductsToGitHub,
  preservePreviousCollapsedRoasters,
  // 아래 두 가드는 safety-guards 테스트 전용 노출. 약화·삭제 시 테스트가 실패한다.
  findCollapsedRoaster,
  findCollapsedOptionRoaster,
  getPublishBlockReason,
  getCollectionRunBlockReason,
  preservePreviousOfficialDetails,
  isApprovedMomosCatalogMigration,
};
