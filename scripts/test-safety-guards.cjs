// 안전장치 회귀 테스트: 게시 가드(붕괴/급감/할인)와 생명줄 타임아웃 하한을 지킨다.
// 배경: .wiki/wiki/topics/publish-hang-postmortem.md (2026-06 발행 사흘 정지 사건)
// 이 테스트가 실패하면 테스트를 고치지 말고, 가드/타임아웃을 되돌릴 것.
const fs = require('node:fs');
const path = require('node:path');

const publisher = require(path.join(__dirname, '..', 'electron', 'githubPublisher.cjs'));

const failures = [];

function expect(condition, message, details = '') {
  if (!condition) failures.push(`${message}${details ? `: ${details}` : ''}`);
}

// ── Part 1. 게시 가드 ─────────────────────────────────────────────

expect(typeof publisher.findCollapsedRoaster === 'function', 'findCollapsedRoaster 가드가 사라짐 (githubPublisher.cjs exports 확인)');
expect(typeof publisher.getPublishBlockReason === 'function', 'getPublishBlockReason 가드가 사라짐 (githubPublisher.cjs exports 확인)');

function makeRoasterProducts(roasterName, count) {
  return Array.from({ length: count }, (_, i) => ({
    roasterName,
    productName: `${roasterName} 원두 ${i}`,
    productUrl: `https://example-mall.com/${roasterName}/products/${i}`,
    price: 15000,
  }));
}

function makeBaseline(roasters, perRoaster) {
  const products = [];
  for (let r = 1; r <= roasters; r += 1) {
    products.push(...makeRoasterProducts(`로스터리${r}`, perRoaster));
  }
  return products;
}

const baseline = makeBaseline(19, 20); // 실서비스와 비슷한 규모: 19곳 × 20개 = 380개

// 1) 동일 데이터 재게시는 막지 않는다.
expect(
  publisher.getPublishBlockReason({ products: baseline }, { products: baseline }) === '',
  '정상 데이터인데 게시가 차단됨',
);

// 2) 단일 로스터리 붕괴(20→3)를 잡는다. (카페도안 사태 유형)
const collapsedNext = baseline
  .filter((p) => p.roasterName !== '로스터리1')
  .concat(makeRoasterProducts('로스터리1', 3));
const collapsed = publisher.findCollapsedRoaster(baseline, collapsedNext);
expect(collapsed && collapsed.name === '로스터리1', '단일 로스터리 붕괴를 못 잡음', JSON.stringify(collapsed));
const collapseReason = publisher.getPublishBlockReason({ products: baseline }, { products: collapsedNext });
expect(collapseReason.includes('로스터리1'), '붕괴 차단 사유에 로스터리명이 없음', collapseReason);

// 모모스 Imweb 개편 예외는 2026-08-31에 만료되어 제거했다. 이제 모모스도 다른 로스터리처럼 급감 가드가 막는다.
expect(
  !Object.prototype.hasOwnProperty.call(publisher, 'isApprovedMomosCatalogMigration'),
  '만료된 모모스 카탈로그 예외가 다시 노출됨',
);
const momosCurrentIds = [7360, 7357, 7354, 4932, 4876, 4484, 4531, 2486, 2487, 3058, 3658, 4183, 4243, 4775];
const momosMigrationPrevious = [
  ...baseline,
  ...Array.from({ length: 30 }, (_, i) => ({
    id: `momos-${i + 1}`,
    roasterName: '모모스커피',
    productName: `구상품 ${i + 1}`,
    price: 15000,
    weight: 200,
  })),
];
const momosMigrationNext = [
  ...baseline,
  ...momosCurrentIds.map((id) => ({ id: `momos-${id}`, roasterName: '모모스커피', productName: `현재상품 ${id}`, price: 15000, weight: 200 })),
];
const momosCollapseReason = publisher.getPublishBlockReason(
  { publishedAt: '2026-07-17T03:02:11.058Z', products: momosMigrationPrevious },
  { publishedAt: '2026-08-09T00:00:00.000Z', products: momosMigrationNext },
);
expect(
  momosCollapseReason.includes('모모스커피'),
  '모모스 상품 급감이 급감 가드를 우회함',
  momosCollapseReason,
);
const momosMigrationMissingOne = [
  ...baseline,
  ...momosCurrentIds.slice(0, 10).map((id) => ({ id: `momos-${id}`, roasterName: '모모스커피', productName: `현재상품 ${id}`, price: 15000, weight: 200 })),
];
expect(
  publisher.getPublishBlockReason(
    { publishedAt: '2026-07-17T03:02:11.058Z', products: momosMigrationPrevious },
    { publishedAt: '2026-08-09T00:00:00.000Z', products: momosMigrationMissingOne },
  ).includes('모모스커피'),
  '모모스 상품이 더 빠진 경우 급감 가드를 우회함',
);

// 3) 전체 상품 수 반토막을 잡는다.
const halvedReason = publisher.getPublishBlockReason({ products: baseline }, { products: baseline.slice(0, 150) });
expect(halvedReason.includes('상품 수'), '전체 급감을 못 잡음', halvedReason);

// 4) 로스터리 수 반토막(총 상품 수는 유지)을 잡는다.
const fewerRoasters = makeBaseline(9, 45); // 9곳 × 45개 = 405개 (총수는 안 줄었지만 로스터리는 19→9)
const roasterReason = publisher.getPublishBlockReason({ products: baseline }, { products: fewerRoasters });
expect(roasterReason.includes('로스터리 수'), '로스터리 수 급감을 못 잡음', roasterReason);

// 5) 소규모 데이터(이전 20개 미만)에는 급감 가드를 적용하지 않는다.
const tiny = makeRoasterProducts('신규로스터리', 10);
expect(
  publisher.getPublishBlockReason({ products: tiny }, { products: tiny.slice(0, 3) }) === '',
  '소규모 데이터에 급감 가드가 잘못 발동됨',
);

// 6) 여러 용량 옵션이 한 번에 사라지는 수집 실패를 잡는다. 옵션 1개가 명시되면 실제 단일 용량 전환으로 인정한다.
const optionBaseline = Array.from({ length: 30 }, (_, i) => ({
  id: `option-${i}`,
  roasterName: '옵션로스터리',
  productName: `옵션 원두 ${i}`,
  productUrl: `https://example.com/option/${i}`,
  price: 15000,
  weight: 200,
  priceOptions: [
    { id: `${i}-200`, price: 15000, weight: 200 },
    { id: `${i}-500`, price: 30000, weight: 500 },
  ],
}));
const optionCollapsed = optionBaseline.map((product) => ({ ...product, priceOptions: undefined }));
const optionCollapse = publisher.findCollapsedOptionRoaster(optionBaseline, optionCollapsed);
expect(optionCollapse && optionCollapse.unexplainedCount === 30, '다중 용량 옵션 일괄 소실을 못 잡음', JSON.stringify(optionCollapse));
const optionCollapseReason = publisher.getPublishBlockReason(
  { products: optionBaseline },
  { products: optionCollapsed },
);
expect(optionCollapseReason.includes('여러 용량'), '옵션 일괄 소실 게시 차단 사유가 없음', optionCollapseReason);
const confirmedSingles = optionBaseline.map((product) => ({
  ...product,
  priceOptions: [{ id: `${product.id}-200`, price: 15000, weight: 200 }],
  priceOptionsComplete: true,
}));
expect(
  publisher.getPublishBlockReason({ products: optionBaseline }, { products: confirmedSingles }) === '',
  '전체 상세 확인이 표시된 단일 용량 전환을 옵션 소실로 잘못 차단함',
);
const unconfirmedSingles = optionBaseline.map((product) => ({
  ...product,
  priceOptions: [{ id: `${product.id}-200`, price: 15000, weight: 200 }],
}));
expect(
  publisher.getPublishBlockReason({ products: optionBaseline }, { products: unconfirmedSingles }).includes('여러 용량'),
  '상세 확인 표시가 없는 단일 옵션 전환을 부분 소실로 차단하지 못함',
);

// 7) 스마트스토어 할인정보 급감(정상가 소실)을 잡는다.
function makeDiscountProducts(count, withDiscount) {
  return Array.from({ length: count }, (_, i) => ({
    roasterName: '스토어A',
    productName: `할인 원두 ${i}`,
    productUrl: `https://smartstore.naver.com/storea/products/${1000 + i}`,
    price: 18000,
    originalPrice: withDiscount ? 25000 : 0,
  }));
}
const discountReason = publisher.getPublishBlockReason(
  { products: makeDiscountProducts(25, true) },
  { products: makeDiscountProducts(25, false) },
);
expect(discountReason.includes('할인'), '스마트스토어 할인정보 급감을 못 잡음', discountReason);

// 7-a) 상품 수가 절반 이상 남아도 출처 자체가 부분 수집이면 게시를 막는다.
const partialCollectionReason = publisher.getPublishBlockReason(
  { products: baseline },
  { products: baseline, quality: { collectionRuns: [{ sourceId: 'lubia', roasterName: '루비아 커피', status: 'partial', itemCount: 42 }] } },
);
expect(partialCollectionReason.includes('루비아 커피') && partialCollectionReason.includes('부분 수집'), '부분 수집 출처가 게시 가드를 우회함', partialCollectionReason);
expect(
  publisher.getPublishBlockReason(
    { products: baseline },
    { products: baseline },
    [{ sourceId: 'lubia', roasterName: '루비아 커피', status: 'failed', itemCount: 20, usedFallback: true }],
  ) === '',
  '직전 자료로 보존한 실패 출처까지 게시를 잘못 차단함',
);

// 7) 진짜 할인 종료(가격이 정상가로 복귀)는 막지 않는다. (2026-07 필아웃커피 월초 할인종료 오탐 사건)
function makeEndedDiscountProducts(count) {
  return Array.from({ length: count }, (_, i) => ({
    roasterName: '스토어A',
    productName: `할인 원두 ${i}`,
    productUrl: `https://smartstore.naver.com/storea/products/${1000 + i}`,
    price: 25000, // 할인가(18000)가 아니라 이전 정상가로 복귀
    originalPrice: 0,
  }));
}
expect(
  publisher.getPublishBlockReason(
    { products: makeDiscountProducts(25, true) },
    { products: makeEndedDiscountProducts(25) },
  ) === '',
  '정상가로 복귀한 진짜 할인 종료를 수집 실패로 오판해 차단함',
);

// 8) 할인 종료와 수집 실패가 섞이면, "설명 안 되는" 감소만으로 판단한다.
function makeMixedDiscountProducts(count, endedCount) {
  return Array.from({ length: count }, (_, i) => ({
    roasterName: '스토어A',
    productName: `할인 원두 ${i}`,
    productUrl: `https://smartstore.naver.com/storea/products/${1000 + i}`,
    // 앞쪽 endedCount개는 정상가 복귀(설명됨), 나머지는 할인가 그대로에 정상가만 소실(설명 안 됨)
    price: i < endedCount ? 25000 : 18000,
    originalPrice: 0,
  }));
}
// 25개 중 20개는 정상 종료(설명됨), 5개만 수집 실패 → 임계치(13개) 밑돌아 통과해야 함
expect(
  publisher.getPublishBlockReason(
    { products: makeDiscountProducts(25, true) },
    { products: makeMixedDiscountProducts(25, 20) },
  ) === '',
  '대부분 정상 종료인데 소수 수집 실패 때문에 잘못 차단함',
);
// 25개 중 5개만 정상 종료, 20개는 수집 실패 → 임계치 넘어 차단해야 함
const mixedBadReason = publisher.getPublishBlockReason(
  { products: makeDiscountProducts(25, true) },
  { products: makeMixedDiscountProducts(25, 5) },
);
expect(mixedBadReason.includes('원인 불명'), '대부분 수집 실패인데 일부 정상 종료 때문에 차단을 놓침', mixedBadReason);

// 9) 로스터리 수집 실패 시 자가치유(스냅샷 폴백): 특정 로스터리가 0개 또는 붕괴되었을 때 buildGithubSnapshot이 이전 정상 데이터를 보존하여 정상 발행됨
const validBaseline = baseline.map((p) => ({ ...p, weight: 200 }));
const oneRoasterMissing = validBaseline.filter((p) => p.roasterName !== '로스터리1'); // 로스터리1 (20개) 완전히 누락
const healedSnapshot = publisher.buildGithubSnapshot(oneRoasterMissing, '2026-09-07T00:00:00.000Z', {
  previousSnapshot: { publishedAt: '2026-09-06T00:00:00.000Z', products: validBaseline },
});
expect(
  publisher.getPublishBlockReason({ products: validBaseline }, healedSnapshot) === '',
  '수집 누락된 로스터리가 스냅샷에서 자가 치유되지 않아 게시가 차단됨',
);
expect(
  Array.isArray(healedSnapshot.quality.preservedRoasters) && healedSnapshot.quality.preservedRoasters.includes('로스터리1'),
  '품질 리포트에 보존된 로스터리 기록이 없음',
  JSON.stringify(healedSnapshot.quality),
);
expect(
  healedSnapshot.quality.preservedRoasterProductCount === 20,
  '보존된 로스터리 상품 수가 정확하지 않음',
  String(healedSnapshot.quality.preservedRoasterProductCount),
);

// 10) 불완전한 판매처는 직전 게시본의 그 판매처 상품으로 통째로 바꾸고 나머지는 게시한다. (2026-12-23 사용자 승인)
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const at = (hours) => new Date(T0 + hours * HOUR).toISOString();
const failedRun = (roasterName, status = 'partial', extra = {}) => ({ sourceId: roasterName, roasterName, status, itemCount: 1, ...extra });
const goodSnapshot = publisher.buildGithubSnapshot(validBaseline, at(0));
// 가격이 바뀐 수집분을 준다. 불완전한 판매처의 새 값이 섞여 나가면 바로 드러난다.
const recollected = validBaseline.map((p) => ({ ...p, price: 16000 }));
const publishStep = (previousSnapshot, runs, hours, products = recollected) => {
  const snapshot = publisher.buildGithubSnapshot(products, at(hours), { previousSnapshot, collectionRuns: runs });
  return { snapshot, reason: publisher.getPublishBlockReason(previousSnapshot, snapshot, runs) };
};

for (const status of ['partial', 'blocked', 'failed', 'empty']) {
  // 카페도안 유형: 20종 중 12종만 받았다.
  const cut = recollected.filter((p) => p.roasterName !== '로스터리1' || Number(p.productName.split(' ').pop()) < 12);
  const { snapshot, reason } = publishStep(goodSnapshot, [failedRun('로스터리1', status)], 4, cut);
  const replaced = snapshot.products.filter((p) => p.roasterName === '로스터리1');
  expect(reason === '', `한 곳의 ${status} 때문에 전체 게시가 막힘`, reason);
  expect(replaced.length === 20 && replaced.every((p) => p.price === 15000), `${status} 판매처가 마지막 정상본으로 통째로 바뀌지 않음`, `${replaced.length}종`);
  expect(replaced.every((p) => p.isStale && p.lastObservedAt === at(0)), `${status} 판매처의 확인 시각이 실제와 다름`, replaced[0]?.lastObservedAt);
  expect(snapshot.products.filter((p) => p.roasterName === '로스터리2').every((p) => p.price === 16000 && !p.isStale), '정상 판매처의 새 값이 반영되지 않음');
}

// 10-a) 이어서 실패해도 확인 시각이 직전 게시 시각으로 새로 찍히지 않고, 7일을 넘으면 막는다.
let chained = goodSnapshot;
for (let hours = 12; hours <= 168; hours += 12) {
  const { snapshot, reason } = publishStep(chained, [failedRun('로스터리1', 'failed', { usedFallback: true })], hours);
  expect(reason === '', `7일 안인데 게시가 막힘(${hours}시간)`, reason);
  expect(snapshot.products.find((p) => p.roasterName === '로스터리1')?.lastObservedAt === at(0), `연속 실패 중 확인 시각이 새로 찍힘(${hours}시간)`);
  chained = snapshot;
}
expect(publishStep(chained, [failedRun('로스터리1', 'failed', { usedFallback: true })], 169).reason.includes('7일'), '7일 넘게 못 받은 판매처가 있는데 게시됨');
const recovered = publishStep(chained, [], 169);
expect(recovered.reason === '' && !recovered.snapshot.products.some((p) => p.isStale), '다시 정상 수집됐는데 오래된 표시가 남음', recovered.reason);

// 10-b) 2곳까지는 게시하고 3곳부터 막는다. 화면 보관본으로 메운 통째 실패도 센다.
const runsFor = (count, extra) => Array.from({ length: count }, (_, i) => failedRun(`로스터리${i + 1}`, 'failed', extra));
expect(publishStep(goodSnapshot, runsFor(2), 4).reason === '', '2곳 대체인데 게시가 막힘');
expect(publishStep(goodSnapshot, runsFor(3), 4).reason.includes('3곳'), '3곳이 한꺼번에 무너졌는데 게시됨');
expect(publishStep(goodSnapshot, runsFor(3, { usedFallback: true }), 4).reason.includes('3곳'), '보관본으로 메운 통째 실패가 3곳 기준에서 빠짐');
// 상태는 정상인데 상품만 급감해 보존한 곳도 대체로 센다.
expect(
  publishStep(goodSnapshot, runsFor(2), 4, recollected.filter((p) => p.roasterName !== '로스터리3')).reason.includes('3곳'),
  '급감 보존 판매처가 3곳 기준에서 빠짐',
);

// 10-c) 직전 게시본에 정상본이 없으면 막는다. 화면 보관본 표시만으로 통과시키지 않는다.
for (const usedFallback of [false, true]) {
  expect(publishStep(goodSnapshot, [failedRun('새로스터리', 'failed', { usedFallback })], 4).reason.includes('새로스터리'), '정상본이 없는 판매처 실패가 게시됨', `usedFallback=${usedFallback}`);
}
// 10-d) 마지막 확인 시각을 모르는 자료로는 대체 게시하지 않는다.
const unknownAge = { ...goodSnapshot, products: goodSnapshot.products.map((p) => (p.roasterName === '로스터리1' ? { ...p, isStale: true, lastObservedAt: null } : p)) };
expect(publishStep(unknownAge, [failedRun('로스터리1')], 4).reason.includes('알 수 없음'), '확인 시각을 모르는 자료가 대체 게시됨');

// ── Part 2. 생명줄 타임아웃 하한 ──────────────────────────────────
// 사건 교훈: "정상 작업의 실측 소요시간을 재지 않고 타임아웃을 줄이지 말 것".
// 아래 값을 줄이려면 실측 근거와 사용자 승인이 필요하다. 이 테스트를 고쳐 통과시키지 말 것.

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
const naverSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'naverShoppingSearch.cjs'), 'utf8');
const runPublishSource = fs.readFileSync(path.join(__dirname, '..', 'run-publish.ps1'), 'utf8');

function extractNumber(source, regex, label) {
  const match = source.match(regex);
  if (!match) {
    failures.push(`${label}: 코드에서 찾지 못함 — 구조를 바꿨다면 이 테스트도 함께 갱신할 것`);
    return null;
  }
  return Number(match[1]);
}

function expectFloor(value, floor, label) {
  if (value === null) return;
  expect(value >= floor, `${label}이(가) 하한 ${floor}ms 밑으로 줄어듦`, `${value}ms`);
}

// 스마트스토어 카테고리 페이지 로드 (홈 회선에서 5초로는 카페도안이 무너진다)
expectFloor(
  extractNumber(mainSource, /SMARTSTORE_PAGE_LOAD_TIMEOUT_MS\s*=\s*(\d+)/, '스마트스토어 페이지 로드 타임아웃'),
  25000,
  '스마트스토어 페이지 로드 타임아웃',
);

// 공식몰 상세보강 예산 (멈춰도 상품 목록은 반환하는 graceful degradation의 기준)
expectFloor(
  extractNumber(mainSource, /OFFICIAL_ENRICH_BUDGET_MS\s*=\s*(\d+)/, '공식몰 상세보강 예산'),
  90000,
  '공식몰 상세보강 예산',
);

// fetchHtmlPage 하드캡 (CI에서 abort가 안 먹혀도 무조건 빠져나오는 최후 방어선)
expectFloor(
  extractNumber(mainSource, /withTimeout\(fetchHtmlPageRaw\([^)]*\),\s*(\d+)/, 'fetchHtmlPage 하드캡'),
  15000,
  'fetchHtmlPage 하드캡',
);

// Gemini 비전 OCR (정상 소요 ~20초. 5초로 줄이면 컵노트가 잘린다)
const geminiCallIdx = naverSource.indexOf('${GEMINI_API_URL}?key=');
if (geminiCallIdx === -1) {
  failures.push('Gemini OCR 호출부를 찾지 못함 — 구조를 바꿨다면 이 테스트도 함께 갱신할 것');
} else {
  const before = naverSource.slice(Math.max(0, geminiCallIdx - 600), geminiCallIdx);
  const timerMatches = [...before.matchAll(/controller\.abort\(\),\s*(\d+)\)/g)];
  const ocrTimeout = timerMatches.length ? Number(timerMatches[timerMatches.length - 1][1]) : null;
  if (ocrTimeout === null) {
    failures.push('Gemini OCR 타임아웃 타이머를 찾지 못함 — 구조를 바꿨다면 이 테스트도 함께 갱신할 것');
  } else {
    expectFloor(ocrTimeout, 20000, 'Gemini 비전 OCR 타임아웃');
  }
}

// PC 작업 스케줄러 래퍼: 게시 프로세스가 멈춰도 다음 예약을 영원히 막으면 안 된다.
const publishWrapperTimeout = extractNumber(runPublishSource, /\$maxRunSeconds\s*=\s*(\d+)/, 'PC 자동게시 래퍼 최대 실행 시간');
expectFloor(publishWrapperTimeout, 3600, 'PC 자동게시 래퍼 최대 실행 시간');
if (publishWrapperTimeout !== null) {
  expect(
    publishWrapperTimeout <= 7200,
    'PC 자동게시 래퍼 최대 실행 시간이 다음 예약까지 잠금을 붙잡을 만큼 김',
    `${publishWrapperTimeout}s`,
  );
}
expect(
  /auto-publish\.lock\.json/.test(runPublishSource),
  'PC 자동게시 래퍼가 오래된 잠금을 판별할 lock 파일을 남기지 않음',
);
expect(
  /childPid/.test(runPublishSource) && /Get-LiveLockProcessId/.test(runPublishSource),
  'PC 자동게시 래퍼가 래퍼 종료 뒤 남은 npm/Electron 자식 프로세스를 확인하지 않음',
);
expect(
  /Get-ProcessSnapshot/.test(runPublishSource) && /pidCreatedAt/.test(runPublishSource) && /childCommandLine/.test(runPublishSource),
  'PC 자동게시 래퍼가 오래된 lock의 PID 재사용 여부를 확인하지 않음',
);
expect(
  /exitCodeFile/.test(runPublishSource) && /!ERRORLEVEL!/.test(runPublishSource),
  'PC 자동게시 래퍼가 실제 게시 명령 실패 종료코드를 보존하지 않음',
);
expect(
  /taskkill\.exe\s+\/PID[\s\S]*\/T[\s\S]*\/F/.test(runPublishSource),
  'PC 자동게시 래퍼가 멈춘 npm/Electron 프로세스 트리를 강제 종료하지 않음',
);
expect(
  /TIMEOUT: auto-publish exceeded/.test(runPublishSource),
  'PC 자동게시 래퍼가 실행 시간 초과를 로그로 남기지 않음',
);

// ── 결과 ─────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error('[safety-guards:test] 실패');
  failures.forEach((failure) => console.error(` - ${failure}`));
  process.exit(1);
}

console.log('[safety-guards:test] 통과: 게시 가드(붕괴/급감/할인) 작동 + 타임아웃 하한 유지 확인 완료');
