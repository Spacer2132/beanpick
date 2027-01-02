const fs = require('node:fs');
const { mapWithConcurrency } = require('../src/services/mapWithConcurrency.js');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const bcrypt = require('bcryptjs');
const { normalizeTastingNotes, createTastingNoteEvidence, extractTastingNoteEvidence, mergeTastingNoteEvidence, reviewTastingNoteEvidence } = require('../src/services/tastingNotes.cjs');

const NAVER_COMMERCE_TOKEN_URL = 'https://api.commerce.naver.com/external/v1/oauth2/token';
const NAVER_COMMERCE_PRODUCT_SEARCH_URL = 'https://api.commerce.naver.com/external/v1/products/search';
const NAVER_COMMERCE_REQUEST_TIMEOUT_MS = 15000;
const NAVER_SHOPPING_API_RETIRED_MESSAGE = '네이버 쇼핑 검색 API가 2026년 7월 31일 종료되어 스마트스토어 카테고리 수집으로 전환되었습니다.';
function getOcrCacheDir(env = process.env, tempDir = os.tmpdir()) {
  if (env.BEANPICK_OCR_CACHE_DIR) return env.BEANPICK_OCR_CACHE_DIR;

  const baseDir = env.LOCALAPPDATA
    || env.XDG_CACHE_HOME
    || (env.HOME ? path.join(env.HOME, '.cache') : '');
  return baseDir ? path.join(baseDir, 'BeanPick', 'ocr-cache') : path.join(tempDir, 'beanpick-ocr-cache');
}

const OCR_CACHE_DIR = getOcrCacheDir();
function getSmartStoreDetailCacheDir(env = process.env, tempDir = os.tmpdir()) {
  if (env.BEANPICK_SMARTSTORE_DETAIL_CACHE_DIR) return env.BEANPICK_SMARTSTORE_DETAIL_CACHE_DIR;

  const baseDir = env.LOCALAPPDATA
    || env.XDG_CACHE_HOME
    || (env.HOME ? path.join(env.HOME, '.cache') : '');
  return baseDir ? path.join(baseDir, 'BeanPick', 'smartstore-detail-cache') : path.join(tempDir, 'beanpick-smartstore-detail-cache');
}

const SMARTSTORE_DETAIL_CACHE_DIR = getSmartStoreDetailCacheDir();
const SMARTSTORE_DETAIL_CACHE_VERSION = 5;
const SMARTSTORE_DETAIL_FAILURE_TTL_MS = 24 * 60 * 60 * 1000;
const SMARTSTORE_DETAIL_OPTION_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SMARTSTORE_DETAIL_OPTION_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const SMARTSTORE_DETAIL_OPTION_PARSER_VERSION = 1;
// 상세 본문 이미지를 앞에서 몇 장까지 모으고 읽을지. 판매자가 공지 이미지를 위에 끼워 넣으면 노트 이미지가 뒤로 밀린다(호커스포커스 2026-11).
const SMARTSTORE_DETAIL_IMAGE_LIMIT = 8;
const OPTION_ONLY_PRICE_MAX = 1000;
const OPTION_ONLY_ORIGINAL_MIN = 10000;
const MIN_BEAN_WEIGHT = 30;
const MAX_BEAN_WEIGHT = 2000;
const NON_BEAN_COFFEE_WORDS = [
  '드립백',
  '드립 백',
  '드립커피',
  '드립 커피',
  '브루백',
  '커피백',
  '티백',
  '캡슐',
  '콜드브루',
  '더치커피',
  '더치 원액',
  '더치원액',
  '인스턴트커피',
  '인스턴트 커피',
  '인스턴트',
  '스틱커피',
  '스틱 커피',
  '커피믹스',
  '믹스커피',
  '파우더커피',
  '파우더 커피',
  '액상커피',
  '액상 커피',
  '원액',
  'rtd',
  'drip bag',
  'dripbag',
  'drip coffee',
  'coffee bag',
  'instant',
  'stick coffee',
  'coffee mix',
  'powder coffee',
  'capsule',
  'cold brew',
  'coldbrew',
  'dutch coffee',
  'concentrate',
  'liquid coffee',
  'tea bag',
  'teabag',
];
const SMARTSTORE_GOODS_PHRASES = [
  '양말',
  '유리컵',
  '유리잔',
  '글라스',
  '언더락',
  '종이컵',
  '컵세트',
  '컵 세트',
  '텀블러',
  '머그',
  '에코백',
  '파우치',
  '포스터',
  '엽서',
  '달력',
  '스티커',
  '키링',
  '티셔츠',
  '앞치마',
  '코스터',
  '굿즈',
  '배지',
  '뱃지',
  '투웨이컵',
  '밀크컵',
  '커핑스푼',
  '장바구니',
  '후드티',
  '후드집업',
  '쿠키',
  '다쿠아즈',
  '정기배송',
];
const SMARTSTORE_GOODS_SET_PHRASES = [
  '기프트세트',
  '기프트 세트',
  '선물세트',
  '선물 세트',
];
// 경계 단어는 이름 안에 독립 토큰으로 있을 때만 제외한다.
// '컵'은 파인컵(등급)·컵노트 같은 합성어를 치지 않고, '드리퍼'는 드리퍼브런치 같은 합성어를 치지 않는다.
const SMARTSTORE_GOODS_BOUNDARY_WORDS = [
  '가방',
  '모자',
  '드리퍼',
  'dripper',
  '컵',
  'cup',
  '스푼',
  'spoon',
  '트레이',
  'tray',
  '바구니',
  'basket',
];
function getPaddleOcrPythonPath(env = process.env) {
  return env.BEANPICK_PADDLE_OCR_PYTHON || 'C:\\Program Files\\Python311\\python.exe';
}

function normalizePaddleOcrLang(lang) {
  const value = String(lang || '').toLowerCase();
  if (!value || value.includes('kor') || value.includes('korean')) return 'korean';
  if (value === 'eng' || value === 'en' || value.includes('english')) return 'en';
  return value;
}

const { roasteries } = require('../src/data/roasteries.mjs');
const SMARTSTORE_SOURCES = {
  roasterick: {
    query: '로스터릭 원두',
    // 원두 카테고리만 직접 크롤링한다. (드립백·더치원액 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/rick/category/c3b6f6dec003425fbf8dc61f9246c9e7?cp=1', // BLEND
      'https://smartstore.naver.com/rick/category/d273d60785d2431a8ab7bab4bd38bb99?cp=1', // 아프리카
      'https://smartstore.naver.com/rick/category/1c0312955b5949ae8c6060b70e9d666d?cp=1', // 중남미 외
      'https://smartstore.naver.com/rick/category/101fb10f7ece49d6a4c0ed870e2a9ffd?cp=1', // 조금 특별한
      'https://smartstore.naver.com/rick/category/16163c66dcde43d68ce7256b4b8e0500?cp=1', // 디카페인
      'https://smartstore.naver.com/rick/category/50f80eff19174d7d87f137987dad2a03?cp=1', // 중강배전
    ],
    mallNames: ['로스터릭'],
  },
  lubia: {
    query: '루비아 원두',
    // 원두 카테고리만 직접 크롤링한다. (캡슐·티백·용품 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/rubiacoffee/category/f39ba6cbad2d4a4cb8ef45c7ce908285?cp=1', // 시그니처
      'https://smartstore.naver.com/rubiacoffee/category/8d2da31680b647b281c1b2eabc3981e1?cp=1', // 싱글 오리진
      'https://smartstore.naver.com/rubiacoffee/category/531d18d126bc49da88ad965ba9551ed5?cp=1', // 가향커피
      'https://smartstore.naver.com/rubiacoffee/category/3f7e21c90a9f454caf735af37eef72d4?cp=1', // 디카페인
      'https://smartstore.naver.com/rubiacoffee/category/5933bc678b094b20a8c9e4c743db59c3?cp=1', // 그란데(대용량)
    ],
    mallNames: ['루비아 커피', '루비아'],
  },
  hitte: {
    query: '히떼 원두',
    // 원두 카테고리만 직접 크롤링한다. (EASY COFFEE·GOODS 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/hytteroastery/category/6eaffefffc54495f86214fae639cf52b?cp=1', // ESPRESSO
      'https://smartstore.naver.com/hytteroastery/category/5bf5ed70b6ad4f738449292b90ec76ab?cp=1', // FILTER
    ],
    mallNames: ['히떼 로스터리'],
  },
  identity: {
    query: '아이덴티티 커피랩 원두',
    categoryUrl: roasteries.identity.sourceUrl,
    mallNames: ['아이덴티티커피랩', '아이덴티티 커피랩', 'identity_coffeelab'],
  },
  toch: {
    query: '토치 커피 원두',
    // 원두 카테고리만 직접 크롤링한다. (이지커피 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/toch/category/046e927a14bc47dcbeb6c41524ff8bb4?cp=1', // 블렌드 3종
      'https://smartstore.naver.com/toch/category/6bd2883247b64b1d868dd3405acc63d1?cp=1', // 싱글오리진
      'https://smartstore.naver.com/toch/category/9ff908ee7a0341fc9e1789b13b68e6d1?cp=1', // 디카페인
    ],
    mallNames: ['토치 커피', '토치커피', 'toch'],
  },
  fillout: {
    query: '필아웃커피 원두',
    // 커피 원두 카테고리만 직접 크롤링한다. (파우더 커피·굿즈 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/filloutcoffee/category/00f832f1c2da4600b90ddda5d6ae6853?cp=1', // 커피 원두
    ],
    // 이 스토어는 여러 용량을 한 상품군으로 묶어 판매하므로, 옵션 없는 성공 캐시도 다음 실행에서 재확인한다.
    retryEmptyOptionCaches: true,
    mallNames: ['필아웃커피', '필아웃 커피', 'fillout'],
  },
  cafedoan: {
    enabled: false,
    query: '도안셀렉트샵 원두',
    categoryUrl: 'https://smartstore.naver.com/doanselectshop/category/6758314878ef4d478904279d7065dfba?cp=1',
    mallNames: ['도안 셀렉트 샵', '도안셀렉트샵', 'doanselectshop'],
  },
  coffeejg: {
    query: '커피정경 원두',
    // 검색 API가 종료되어 스토어 홈에서 상품 목록을 읽는다.
    categoryUrl: roasteries.coffeejg.sourceUrl,
    storeUrl: roasteries.coffeejg.sourceUrl,
    mallNames: ['커피정경'],
  },
  malik: {
    query: '말릭커피 원두',
    categoryUrl: roasteries.malik.sourceUrl,
    mallNames: ['말릭커피'],
  },
  aerycoffee: {
    query: '에어리커피 원두',
    // 원두 전용 카테고리가 없어 전체 상품 카테고리를 읽는다. (공식몰 aerycoffee.com은 달러 가격 영문몰이라 제외)
    categoryUrls: [
      'https://smartstore.naver.com/aerycoffee/category/899d2ca8424443e5a30719e769ec88d8?cp=1', // aLL
    ],
    mallNames: ['에어리커피', '에어리 커피', 'aery coffee', 'aerycoffee'],
  },
  hocuspocus: {
    query: '호커스포커스 원두',
    // 원두 카테고리만 직접 크롤링한다. (공식몰 hocuspocus.co.kr은 싱글오리진 메뉴가 비어 있어 스마트스토어 사용)
    categoryUrls: [
      'https://smartstore.naver.com/hocuspocus_roasters/category/f3cde73217694416b8caf58be088e907?cp=1', // 원두(사용자 제공, 이름 미확인)
    ],
    mallNames: ['호커스포커스 로스터스', '호커스포커스로스터스', '호커스포커스', 'hocuspocus_roasters'],
  },
  bunkercompany: {
    query: '벙커컴퍼니 원두',
    // 원두 카테고리만 직접 크롤링한다. (EASY·BARISTA TOOLS·MD 카테고리는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/bunkercompany/category/d3ee8a9ac2de40ddbad81a89fa74f807?cp=1', // 원두
    ],
    mallNames: ['벙커컴퍼니', '벙커 컴퍼니', '벙커컴퍼니 원두샵', 'bunkercompany'],
  },
  alegriacoffee: {
    query: '알레그리아 커피 원두',
    // 원두 카테고리만 직접 크롤링한다. (정기구독·EASY COFFEE·GOODS·GIFT BOX는 제외)
    categoryUrls: [
      'https://smartstore.naver.com/alegriacoffee/category/6c867b24231b4e3ab54c61b8bbd4c06c?cp=1', // BLEND
      'https://smartstore.naver.com/alegriacoffee/category/0621ebc56c404395bb69054ce248a654?cp=1', // SINGLE ORIGINS
      'https://smartstore.naver.com/alegriacoffee/category/1191322a7f7b41aba6bd6daef10888ca?cp=1', // 대용량
    ],
    mallNames: ['ACR 알레그리아 커피', '알레그리아 커피', '알레그리아커피', 'alegriacoffee'],
  },
  michelecoffee: {
    query: '미켈레커피 원두',
    // 원두 카테고리만 직접 크롤링한다. (정기구독·드립백·상품은 제외, 생두 스토어 michelecoffeegreenbean도 제외)
    categoryUrls: [
      'https://smartstore.naver.com/michelecoffee/category/0920b36235ee46499c7cab88aadcb8e0?cp=1', // 블렌딩
      'https://smartstore.naver.com/michelecoffee/category/6d4180c95a0547eeb88787fbc03e3b18?cp=1', // 싱글오리진
      'https://smartstore.naver.com/michelecoffee/category/94b3522980d3495a900945ac0b970ad3?cp=1', // 상업용 블렌딩
    ],
    mallNames: ['미켈레 커피', '미켈레커피', 'michelecoffee'],
  },
};
for (const [sourceId, source] of Object.entries(SMARTSTORE_SOURCES)) {
  source.sourceId = sourceId;
  source.roasterName = roasteries[sourceId].roasterName;
}


function getSmartStoreListUrl(source, item = {}) {
  return item.categoryUrl
    || source.categoryUrl
    || source.categoryUrls?.[0]
    || source.storeUrl
    || '';
}

function getSmartStoreIdFromUrl(url) {
  const storeId = String(url || '').match(/smartstore\.naver\.com\/([^/?#]+)/i)?.[1] || '';
  return storeId && storeId !== 'main' ? storeId : '';
}

function getSmartStoreId(source, item = {}) {
  return getSmartStoreIdFromUrl(item.productUrl)
    || getSmartStoreIdFromUrl(item.link)
    || getSmartStoreIdFromUrl(item.categoryUrl)
    || getSmartStoreIdFromUrl(source.storeUrl)
    || getSmartStoreIdFromUrl(source.categoryUrl)
    || getSmartStoreIdFromUrl(source.categoryUrls?.[0])
    || '';
}

function normalizeSmartStoreProductUrl(url, source, item = {}) {
  const rawUrl = String(url || '');
  const productId = rawUrl.match(/smartstore\.naver\.com\/main\/products\/(\d+)/i)?.[1];
  const storeId = productId ? getSmartStoreId(source, item) : '';
  return productId && storeId ? `https://smartstore.naver.com/${storeId}/products/${productId}` : rawUrl;
}

function loadLocalEnv(rootDir = path.resolve(__dirname, '..')) {
  const localEnv = {};
  const envDirs = [
    rootDir,
    process.resourcesPath,
    process.execPath ? path.dirname(process.execPath) : '',
  ].filter(Boolean);

  envDirs.forEach((envDir) => {
    ['.env', '.env.local'].forEach((fileName) => {
      const envPath = path.join(envDir, fileName);
      if (!fs.existsSync(envPath)) return;

      fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;

        const separatorIndex = trimmed.indexOf('=');
        if (separatorIndex < 1) return;

        const key = trimmed.slice(0, separatorIndex).trim();
        const rawValue = trimmed.slice(separatorIndex + 1).trim();
        localEnv[key] = rawValue.replace(/^["']|["']$/g, '');
      });
    });
  });

  Object.entries(localEnv).forEach(([key, value]) => {
    if (process.env[key] == null) {
      process.env[key] = value;
    }
  });
}

function readNaverCommerceConfig(env = process.env) {
  return {
    clientId: String(env.NAVER_COMMERCE_CLIENT_ID || '').trim(),
    clientSecret: String(env.NAVER_COMMERCE_CLIENT_SECRET || '').trim(),
    accountId: String(env.NAVER_COMMERCE_ACCOUNT_ID || '').trim(),
  };
}

function isNaverCommerceSecret(value) {
  // 네이버가 발급하는 Secret은 bcrypt salt(29자) 또는 salt+hash(60자)다.
  return /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{22}(?:[./A-Za-z0-9]{31})?$/.test(String(value || ''));
}

function requireNaverCommerceConfig(env = process.env) {
  const config = readNaverCommerceConfig(env);
  if (!config.clientId || !isNaverCommerceSecret(config.clientSecret)) {
    throw new Error('커피정경 수집에는 네이버 커머스 API 앱의 Client ID와 Secret이 필요합니다. 기존 쇼핑 검색 API 키(짧은 Secret)는 사용할 수 없습니다.');
  }
  return config;
}

function createNaverCommerceSignature(clientId, clientSecret, timestamp) {
  if (!isNaverCommerceSecret(clientSecret)) throw new Error('네이버 커머스 API Secret 형식이 올바르지 않습니다.');
  const password = `${clientId}_${timestamp}`;
  const hashed = bcrypt.hashSync(password, clientSecret);
  return Buffer.from(hashed, 'utf8').toString('base64');
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// 네이버 쇼핑 광고형 긴 제목을 다른 카드 톤에 맞춰 정리한다.
function cleanShoppingTitle(rawTitle, roasterName = '') {
  let next = String(rawTitle || '');
  // 1) 별/꾸미기 토큰 제거
  next = next.replace(/★[^★]*★/g, ' ');
  // 2) 선두의 형용사 수식 제거: 최소 2음절, 형용사 어미("한/운/고/진/소") + 공백
  //    예: "달콤하고 부드러운". "달고나"는 뒤에 "나"가 붙어 lookahead로 차단됨.
  if (!(roasterName === '필아웃커피' && /^필브라운(?=\s|$)/.test(next))) {
    next = next.replace(/^(?:[가-힣]+(?:한|운|고|진|소)(?=\s)\s*){1,4}/, '');
  }
  // 3) 용량/개수 표기 제거
  next = next.replace(/[,，]?\s*\d+(?:\.\d+)?\s*(kg|g)\b/gi, ' ');
  next = next.replace(/[,，]?\s*\d+\s*개(?![가-힣A-Za-z])/g, ' ');
  // 4) 포장/형태 후행어 제거
  next = next.replace(/(홀빈|분쇄커피|분쇄|프렌치프레스|에스프레소|드립용|핸드드립)/g, ' ');
  // 5) 로스터 브랜드명 중복 제거 (메타에 이미 표시됨). JS \b가 한글에 안 먹어서 공백/처음/끝 패딩으로 잡는다.
  if (roasterName) {
    const brand = roasterName.replace(/\s*커피$/, '').trim();
    if (brand) {
      next = next.replace(new RegExp(`(^|\\s)${brand}(?=\\s|$)`, 'g'), '$1');
    }
  }
  // 6) 빈 괄호/잔여 공백/쉼표 정리
  next = next.replace(/\(\s*\)|\[\s*\]/g, ' ');
  return next.replace(/[,，]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseWeight(title) {
  const kgMatch = title.match(/(\d+(?:\.\d+)?)\s*kg/i);
  if (kgMatch) return Math.round(Number(kgMatch[1]) * 1000);

  const gramMatch = title.match(/(\d+(?:\.\d+)?)\s*g/i);
  if (gramMatch) return Math.round(Number(gramMatch[1]));

  return 200;
}

function parseExplicitWeight(text) {
  const value = String(text || '');
  const kgMatch = value.match(/(\d+(?:\.\d+)?)\s*kg/i);
  if (kgMatch) return Math.round(Number(kgMatch[1]) * 1000);

  const gramMatch = value.match(/(\d+(?:\.\d+)?)\s*g/i);
  if (gramMatch) return Math.round(Number(gramMatch[1]));

  return 0;
}

function formatPrice(value) {
  const price = Number(value || 0);
  if (!price) return '가격 확인 필요';
  return `${new Intl.NumberFormat('ko-KR').format(price)}원`;
}

function formatWeight(value) {
  const weight = Number(value || 0);
  if (!weight) return '';
  if (weight >= 1000 && weight % 1000 === 0) return `${weight / 1000}kg`;
  return `${weight}g`;
}

function formatPricePer100g(price, weight) {
  const salePrice = Number(price || 0);
  const gram = Number(weight || 0);
  if (!salePrice || !gram) return '';
  return `${new Intl.NumberFormat('ko-KR').format(Math.round((salePrice / gram) * 100))}원/100g`;
}

function parseMoney(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const normalized = String(value || '').replace(/[^\d.-]/g, '');
  return normalized ? Number(normalized) || 0 : 0;
}

function findSmartStoreOptionCombinations(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSmartStoreOptionCombinations(item, seen);
      if (found.length > 0) return found;
    }
    return [];
  }

  if (Array.isArray(value.optionCombinations)) return value.optionCombinations;

  for (const item of Object.values(value)) {
    const found = findSmartStoreOptionCombinations(item, seen);
    if (found.length > 0) return found;
  }

  return [];
}

function getSmartStoreOptionText(option) {
  return [
    option.optionName,
    option.optionName1,
    option.optionName2,
    option.optionName3,
    option.optionValue,
    option.optionValue1,
    option.optionValue2,
    option.optionValue3,
    option.name,
  ].filter(Boolean).join(' ');
}

function getSmartStoreOptionAddPrice(option) {
  return parseMoney(
    option.addPrice
    ?? option.additionalPrice
    ?? option.optionAddPrice
    ?? option.optionPrice
    ?? option.price
    ?? 0,
  );
}

function getSmartStoreOptionOriginalPrice(option) {
  return parseMoney(
    option.originalPrice
    ?? option.optionOriginalPrice
    ?? option.consumerPrice
    ?? option.regularPrice
    ?? 0,
  );
}

function getSmartStoreOptionAbsolutePrice(option) {
  return parseMoney(
    option.absolutePrice
    ?? option.salePrice
    ?? option.discountedSalePrice
    ?? 0,
  );
}

function isSmartStoreOptionUsable(option) {
  if (option.usable === false || option.isUsable === false || option.soldOut === true || option.isSoldOut === true) return false;
  if (option.stockQuantity != null && Number(option.stockQuantity) <= 0) return false;
  return true;
}

function normalizeSmartStoreDetailPriceOption(option) {
  const originalPrice = Number(option.originalPrice || 0);
  return {
    ...option,
    priceLabel: formatPrice(option.price),
    originalPrice: originalPrice > Number(option.price || 0) ? originalPrice : undefined,
    originalPriceLabel: originalPrice > Number(option.price || 0) ? formatPrice(originalPrice) : '',
    unitPriceLabel: formatPricePer100g(option.price, option.weight),
  };
}

function isCollectableBeanWeight(weight) {
  const gram = Number(weight || 0);
  return gram >= MIN_BEAN_WEIGHT && gram <= MAX_BEAN_WEIGHT;
}

function buildSmartStorePriceOptionsFromDetail(detailJson, product = {}) {
  const basePrice = Number(product.price || 0);
  if (!basePrice) return [];

  const optionMap = new Map();
  const optionCombinations = findSmartStoreOptionCombinations(detailJson);

  optionCombinations
    .filter((option) => option && typeof option === 'object')
    .filter(isSmartStoreOptionUsable)
    .forEach((option) => {
      const weight = parseExplicitWeight(getSmartStoreOptionText(option));
      if (!isCollectableBeanWeight(weight)) return;

      const addPrice = getSmartStoreOptionAddPrice(option);
      const absolutePrice = getSmartStoreOptionAbsolutePrice(option);
      const price = absolutePrice || (basePrice + addPrice);
      if (price <= 0) return;

      const weightLabel = formatWeight(weight);
      const explicitOriginalPrice = getSmartStoreOptionOriginalPrice(option);
      const baseOriginalPrice = addPrice === 0 ? Number(product.originalPrice || 0) : 0;
      const originalPrice = explicitOriginalPrice || baseOriginalPrice || undefined;
      const current = optionMap.get(weightLabel);
      const next = normalizeSmartStoreDetailPriceOption({
        id: `${weightLabel}-${price}`,
        price,
        originalPrice,
        weight,
        weightLabel,
        productUrl: normalizeSmartStoreProductUrl(option.productUrl || product.productUrl, {}, option.productUrl ? option : product),
      });

      if (!current || next.price < current.price) optionMap.set(weightLabel, next);
    });

  return [...optionMap.values()].sort((a, b) => a.weight - b.weight || a.price - b.price);
}

function getSmartStorePriceOptionsStatus(detailJson = {}, priceOptions = []) {
  if (!Array.isArray(priceOptions) || priceOptions.length === 0) return 'failed';

  const expectedOptionCount = Number(detailJson.expectedOptionCount || 0);
  const allLinksConfirmed = priceOptions.every((option) => /smartstore\.naver\.com\/[^/?#]+\/products\/\d+/i.test(option.productUrl || ''));
  return detailJson.optionCollectionComplete === true
    && expectedOptionCount > 0
    && priceOptions.length === expectedOptionCount
    && allLinksConfirmed
    ? 'complete'
    : 'partial';
}

// 무게별 별도 상품(예: 커피정경)의 상세는 그룹 전체 옵션을 돌려준다.
// 대표 무게를 priceOptions[0](최소 무게)로 덮어쓰면 다른 용량 상품과 무게 라벨이 충돌해
// 그룹핑에서 그 용량이 통째로 소실된다. 상품 자체 무게가 있으면 목록 값 그대로 유지한다.
function applySmartStoreDetailInfo(product, detailInfo) {
  if (!detailInfo) return product;

  const priceOptions = Array.isArray(detailInfo.priceOptions) ? detailInfo.priceOptions : [];
  if (priceOptions.length === 0) {
    return Array.isArray(product.priceOptions) && product.priceOptions.length > 0
      ? product
      : { ...product, priceOptionsComplete: false, priceOptionsStatus: detailInfo.priceOptionsStatus || 'failed' };
  }

  const priceOptionsStatus = detailInfo.priceOptionsStatus || 'partial';
  const hasOwnWeight = Number(product.weight || 0) > 0;
  const representative = hasOwnWeight ? null : priceOptions[0];
  const baseProduct = representative
    ? {
      ...product,
      price: representative.price,
      originalPrice: representative.originalPrice,
      weight: representative.weight,
      weightLabel: representative.weightLabel,
      priceLabel: representative.priceLabel,
      unitPriceLabel: '',
    }
    : product;

  return {
    ...baseProduct,
    priceOptions,
    priceOptionsComplete: priceOptionsStatus === 'complete',
    priceOptionsStatus,
    weightLabel: priceOptions.map((option) => option.weightLabel).filter(Boolean).join(' / '),
  };
}

function smartStoreDetailCachePath(productNo, product = {}) {
  const fingerprint = crypto.createHash('sha1').update(JSON.stringify({
    version: SMARTSTORE_DETAIL_CACHE_VERSION,
    productNo: String(productNo || ''),
    productName: product.productName || '',
    productUrl: product.productUrl || '',
  })).digest('hex');
  return path.join(SMARTSTORE_DETAIL_CACHE_DIR, `${productNo}-${fingerprint}.json`);
}

function legacySmartStoreDetailCachePath(productNo, product = {}) {
  const fingerprint = crypto.createHash('sha1').update(JSON.stringify({
    version: 4,
    productNo: String(productNo || ''),
    productName: product.productName || '',
    price: product.price || 0,
    originalPrice: product.originalPrice || 0,
    productUrl: product.productUrl || '',
  })).digest('hex');
  return path.join(SMARTSTORE_DETAIL_CACHE_DIR, `${productNo}-${fingerprint}.json`);
}

function hasSmartStoreDetailCacheContent(cache = {}) {
  return Boolean(cache.detailHtml || cache.detailText || cache.detailImageUrls?.length || cache.priceOptions?.length);
}

function isSmartStoreDetailCacheUsable(cache, product = {}, now = Date.now()) {
  if (!cache) return false;
  if (cache.sourcePrice !== undefined && Number(cache.sourcePrice || 0) !== Number(product.price || 0)) return false;
  if (
    cache.sourceOriginalPrice !== undefined
    && Number(cache.sourceOriginalPrice || 0) !== Number(product.originalPrice || 0)
  ) return false;
  // 같은 상품·용량의 정상가가 옵션 판매가로 저장된 캐시는 다시 확인한다.
  if (Number(product.originalPrice) > Number(product.price) && Number(product.price) > 0
    && Number(product.weight) > 0 && product.productUrl
    && cache.priceOptions?.some((option) => Number(option.weight) === Number(product.weight)
      && option.productUrl === product.productUrl
      && Number(option.price) === Number(product.originalPrice))) return false;
  if (
    (!product.tastingNotes || product.tastingNotes.length <= 1)
    && (cache.detailImagesChecked !== true || cache.detailImagesCheckedVersion !== 1)
  ) return false;
  if (cache.status === 'empty' || !hasSmartStoreDetailCacheContent(cache)) {
    const cachedAt = Date.parse(cache.cachedAt || '');
    const age = now - cachedAt;
    return Number.isFinite(cachedAt) && age >= 0 && age < SMARTSTORE_DETAIL_FAILURE_TTL_MS;
  }
  const cachedAt = Date.parse(cache.cachedAt || '');
  const priceOptionsCheckedAt = Date.parse(cache.priceOptionsCheckedAt || cache.cachedAt || '');
  const age = now - (Number.isFinite(priceOptionsCheckedAt) ? priceOptionsCheckedAt : cachedAt);
  if (!Number.isFinite(cachedAt) || age < 0) return false;
  const hasPriceOptions = Array.isArray(cache.priceOptions) && cache.priceOptions.length > 0;
  // 옵션이 없었던 성공 응답은 파서가 개선되거나 상품 옵션이 생길 수 있으므로 24시간마다 재확인한다.
  if (!hasPriceOptions && Number(cache.optionParserVersion || 0) !== SMARTSTORE_DETAIL_OPTION_PARSER_VERSION) return false;
  return age < (hasPriceOptions ? SMARTSTORE_DETAIL_OPTION_CACHE_TTL_MS : SMARTSTORE_DETAIL_FAILURE_TTL_MS);
}

const smartStoreDetailMemoryCache = new Map();
let ensuredDetailCacheDir = '';

function ensureDetailCacheDir() {
  if (ensuredDetailCacheDir === SMARTSTORE_DETAIL_CACHE_DIR) return;
  fs.mkdirSync(SMARTSTORE_DETAIL_CACHE_DIR, { recursive: true });
  ensuredDetailCacheDir = SMARTSTORE_DETAIL_CACHE_DIR;
}

function readJsonFileSyncQuiet(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readSmartStoreDetailCache(productNo, product = {}) {
  try {
    const cachePath = smartStoreDetailCachePath(productNo, product);
    let cached = smartStoreDetailMemoryCache.get(cachePath);
    if (cached === undefined) {
      cached = readJsonFileSyncQuiet(cachePath);
      if (cached) smartStoreDetailMemoryCache.set(cachePath, cached);
    }
    if (cached) {
      return isSmartStoreDetailCacheUsable(cached, product) ? cached : null;
    }

    const legacyCachePath = legacySmartStoreDetailCachePath(productNo, product);
    const legacyCache = readJsonFileSyncQuiet(legacyCachePath);
    if (!legacyCache || !isSmartStoreDetailCacheUsable(legacyCache, product)) return null;
    const migratedCache = {
      ...legacyCache,
      status: hasSmartStoreDetailCacheContent(legacyCache) ? 'success' : 'empty',
      sourcePrice: Number(product.price || 0),
      sourceOriginalPrice: Number(product.originalPrice || 0),
    };
    ensureDetailCacheDir();
    fs.writeFileSync(cachePath, JSON.stringify(migratedCache), 'utf8');
    smartStoreDetailMemoryCache.set(cachePath, migratedCache);
    return migratedCache;
  } catch {
    return null;
  }
}

// 유효기간과 무관하게 마지막으로 확인한 상세 이미지 주소만 읽는다(가격·옵션은 읽지 않는다).
function readCachedSmartStoreDetailImageUrls(productNo, product = {}) {
  try {
    const cachePath = smartStoreDetailCachePath(productNo, product);
    let cached = smartStoreDetailMemoryCache.get(cachePath);
    if (cached === undefined) {
      cached = readJsonFileSyncQuiet(cachePath);
      if (cached) smartStoreDetailMemoryCache.set(cachePath, cached);
    }
    const urls = cached?.detailImageUrls;
    return Array.isArray(urls) ? urls : [];
  } catch {
    return [];
  }
}

// 지금보다 적은 장수까지만 모으던 때의 저장본이 그 상한을 꽉 채웠으면, 못 본 뒤쪽 이미지가 더 있을 수 있다.
function hasUnseenSmartStoreDetailImages(cache) {
  const collectedLimit = Number(cache?.detailImageLimit) || 4;
  return cache?.detailImagesChecked === true
    && collectedLimit < SMARTSTORE_DETAIL_IMAGE_LIMIT
    && (cache.detailImageUrls?.length || 0) >= collectedLimit;
}

// 네이버 상세 페이지 열기는 스토어별 하루 1회(한국 날짜 기준)로 제한한다. 표시 파일에 적힌 날짜가 오늘이면 이미 연 것이다.
function smartStoreDetailDayStamp(storeHomeUrl, now) {
  const key = crypto.createHash('sha1').update(String(storeHomeUrl)).digest('hex').slice(0, 12);
  return {
    file: path.join(SMARTSTORE_DETAIL_CACHE_DIR, `_day-${key}.txt`),
    day: new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10),
  };
}

function hasFetchedSmartStoreDetailsToday(storeHomeUrl, now = Date.now()) {
  const { file, day } = smartStoreDetailDayStamp(storeHomeUrl, now);
  try {
    return fs.readFileSync(file, 'utf8').trim() === day;
  } catch {
    return false;
  }
}

function markSmartStoreDetailsFetchedToday(storeHomeUrl, now = Date.now()) {
  const { file, day } = smartStoreDetailDayStamp(storeHomeUrl, now);
  try {
    fs.mkdirSync(SMARTSTORE_DETAIL_CACHE_DIR, { recursive: true });
    fs.writeFileSync(file, day);
  } catch {
    // 표시를 못 남기면 다음 회차에 한 번 더 열 뿐이다.
  }
}

// 상세 이미지 요청이 막힌 가게를 다음 수집에서 먼저 돌리려고 가게별 마지막 결과를 남긴다.
// { [스토어 주소]: { blocked: 막힌 채 끝났는지, servedAt: 마지막으로 이미지 페이지가 열린 시각 } }
function smartStoreImageOrderPath() {
  return path.join(SMARTSTORE_DETAIL_CACHE_DIR, '_image-order.json');
}

function readSmartStoreImageOrder() {
  try {
    const order = JSON.parse(fs.readFileSync(smartStoreImageOrderPath(), 'utf8'));
    return order && typeof order === 'object' && !Array.isArray(order) ? order : {};
  } catch {
    return {};
  }
}

function recordSmartStoreImageVisit(storeHomeUrl, { served = false, blocked = false } = {}, now = Date.now()) {
  if (!served && !blocked) return;
  try {
    const order = readSmartStoreImageOrder();
    order[storeHomeUrl] = { blocked, servedAt: served ? now : Number(order[storeHomeUrl]?.servedAt) || 0 };
    fs.mkdirSync(SMARTSTORE_DETAIL_CACHE_DIR, { recursive: true });
    fs.writeFileSync(smartStoreImageOrderPath(), JSON.stringify(order, null, 2), 'utf8');
  } catch {
    // 기록을 못 남기면 다음 수집이 원래 순서로 돌 뿐이다.
  }
}

// 막힌 가게 → 이미지를 받은 지 오래된 가게 순. 스마트스토어끼리만 자리를 바꾸고 공식몰 자리는 그대로 둔다.
function orderSourcesByImageNeed(sources, getStoreHomeUrl, order = readSmartStoreImageOrder()) {
  const stores = sources
    .map((source) => ({ source, home: getStoreHomeUrl(source) }))
    .filter(({ home }) => home)
    .map((entry) => ({ ...entry, visit: order[entry.home] || {} }))
    .sort((a, b) => Number(Boolean(b.visit.blocked)) - Number(Boolean(a.visit.blocked))
      || (Number(a.visit.servedAt) || 0) - (Number(b.visit.servedAt) || 0));
  return sources.map((source) => (getStoreHomeUrl(source) ? stores.shift().source : source));
}

function writeSmartStoreDetailCache(productNo, product = {}, detailInfo = {}) {
  try {
    ensureDetailCacheDir();
    const cachePath = smartStoreDetailCachePath(productNo, product);
    const isEmpty = detailInfo.status === 'empty' || !hasSmartStoreDetailCacheContent(detailInfo);
    const previous = smartStoreDetailMemoryCache.get(cachePath) || readJsonFileSyncQuiet(cachePath) || {};
    const incomingPriceOptions = isEmpty ? [] : (Array.isArray(detailInfo.priceOptions) ? detailInfo.priceOptions : []);
    const previousPriceOptions = Array.isArray(previous.priceOptions) ? previous.priceOptions : [];
    const priceOptions = incomingPriceOptions.length > 0 ? incomingPriceOptions : previousPriceOptions;
    const priceOptionsStatus = incomingPriceOptions.length > 0
      ? (detailInfo.priceOptionsStatus || 'partial')
      : (previous.priceOptionsStatus || (previousPriceOptions.length > 0 ? 'partial' : 'failed'));
    const detailHtml = isEmpty ? (previous.detailHtml || '') : (detailInfo.detailHtml || previous.detailHtml || '');
    const detailText = isEmpty ? (previous.detailText || '') : (detailInfo.detailText || previous.detailText || '');
    const detailImageUrls = !isEmpty && detailInfo.detailImageUrls?.length
      ? detailInfo.detailImageUrls
      : (Array.isArray(previous.detailImageUrls) ? previous.detailImageUrls : []);
    const hasContent = Boolean(detailHtml || detailText || detailImageUrls.length || priceOptions.length);
    const now = new Date();
    const optionFingerprint = crypto.createHash('sha1').update(JSON.stringify(priceOptions.map((option) => ({
      weight: option.weight,
      price: option.price,
      originalPrice: option.originalPrice || 0,
    })))).digest('hex');
    const nextCache = {
      status: hasContent ? 'success' : 'empty',
      detailHtml,
      detailText,
      detailImageUrls,
      // 이번에 이미지를 실제로 모았을 때만 그때의 상한을 남긴다(못 모았으면 예전 값 유지 → 다음에 다시 확인).
      detailImageLimit: !isEmpty && detailInfo.detailImagesChecked === true && detailInfo.detailImageUrls?.length
        ? SMARTSTORE_DETAIL_IMAGE_LIMIT
        : previous.detailImageLimit,
      detailImagesChecked: detailInfo.detailImagesChecked === true || previous.detailImagesChecked === true,
      detailImagesCheckedVersion: detailInfo.detailImagesChecked === true || previous.detailImagesChecked === true
        ? 1
        : 0,
      priceOptions,
      priceOptionsStatus,
      optionFingerprint,
      optionParserVersion: SMARTSTORE_DETAIL_OPTION_PARSER_VERSION,
      priceOptionsCheckedAt: incomingPriceOptions.length > 0
        ? now.toISOString()
        : (previous.priceOptionsCheckedAt || previous.cachedAt || ''),
      optionRetryAt: priceOptionsStatus === 'complete'
        ? ''
        : new Date(now.getTime() + SMARTSTORE_DETAIL_OPTION_RETRY_DELAY_MS).toISOString(),
      sourcePrice: Number(product.price || 0),
      sourceOriginalPrice: Number(product.originalPrice || 0),
      cachedAt: now.toISOString(),
    };
    fs.writeFileSync(cachePath, JSON.stringify(nextCache), 'utf8');
    smartStoreDetailMemoryCache.set(cachePath, nextCache);
  } catch {
    // 상세 옵션 캐시는 네이버 호출 수를 줄이기 위한 보조 장치라 실패해도 수집은 계속한다.
  }
}

function planSmartStoreDetailTargets(targets, maxCount = 20) {
  const cachedTargets = targets.filter((target) => target.cached);
  const pendingTargets = targets
    .filter((target) => !target.cached)
    .sort((a, b) => Number(Boolean(a.retryEmptyOptions)) - Number(Boolean(b.retryEmptyOptions))
      || Number(Boolean(a.product?.tastingNotes?.length)) - Number(Boolean(b.product?.tastingNotes?.length))
      || Number(a.lastOptionAttemptAt || 0) - Number(b.lastOptionAttemptAt || 0))
    .slice(0, maxCount);
  return { cachedTargets, pendingTargets };
}

function hasExplicitWeight(title) {
  return /(\d+(?:\.\d+)?)\s*(?:kg|g)\b/i.test(String(title || ''));
}

function isAmbiguousBulkOptionProduct(product) {
  const title = String(product?.productName || product?.title || '');
  return /대용량/i.test(title) && !hasExplicitWeight(title);
}

function isNonBeanCoffeeTitle(title) {
  const text = String(title || '').toLowerCase();
  return NON_BEAN_COFFEE_WORDS.some((word) => text.includes(word));
}

function hasSmartStoreBeanSignal(title) {
  const text = String(title || '').toLowerCase();
  return /원두|홀빈|블렌드|블랜드|싱글오리진|single\s*origin/.test(text);
}

function isSmartStoreGoodsTitle(title) {
  const text = String(title || '').toLowerCase();
  // '가배(珈琲)지화' 같은 원두 이름 속 '배지'는 굿즈(뱃지)로 치지 않는다.
  const phraseText = text.replace(/가배지/g, '');
  if (SMARTSTORE_GOODS_PHRASES.some((word) => phraseText.includes(word))) return true;
  if (!hasSmartStoreBeanSignal(text) && SMARTSTORE_GOODS_SET_PHRASES.some((word) => text.includes(word))) return true;
  // 디저트 이름(정경 파운드)은 치고, 원두 포장 단위(1파운드·1 파운드)는 치지 않는다.
  if (/(^|[^a-z0-9가-힣])파운드(?=$|[^a-z0-9가-힣])/.test(text) && !/\d\s*파운드/.test(text)) return true;
  return SMARTSTORE_GOODS_BOUNDARY_WORDS.some((word) => {
    const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9가-힣])${escapedWord}(?=$|[^a-z0-9가-힣])`, 'i').test(text);
  });
}

function isGroundCoffeeProduct(title) {
  if (!title) return false;
  const lowerText = String(title).toLowerCase();
  const isWholeBeanSignal = /분쇄\s*(?:요청\s*)?불가|분쇄\s*(?:안\s*함|안함|없음)|홀\s*빈|whole\s*beans?/i.test(lowerText)
    || (/\bbeans\b/i.test(lowerText) && !/\b(?:ground|grind)\s+beans\b/i.test(lowerText));
  if (isWholeBeanSignal) {
    return false;
  }
  const isGroundSignal = /분쇄|grind|ground/i.test(lowerText);
  return isGroundSignal;
}

function isCollectableSmartStoreTitle(title) {
  if (isNonBeanCoffeeTitle(title)) return false;
  if (hasExplicitWeight(title) && parseWeight(title) > 1000) return false;
  if (isGroundCoffeeProduct(title)) return false;
  return true;
}

function isCollectableSmartStoreProductTitle(title) {
  return isCollectableSmartStoreTitle(title) && !isSmartStoreGoodsTitle(title);
}

// 상품명에서 사전에 있는 맛 단어만 뽑는다. ("달고나 블랜드" → 달고나)
function getTasteNotes(title) {
  const notes = [];
  addNotesFromText(notes, title);
  return sanitizeTastingNotes(notes);
}

function ocrTextCachePathForImageUrl(imageUrl, options = {}) {
  const fingerprint = `${imageUrl}|${options.engine || 'paddle'}|${options.lang || 'kor+eng'}|${options.psm || '6'}`;
  const hash = crypto.createHash('sha1').update(fingerprint).digest('hex');
  return path.join(OCR_CACHE_DIR, `${hash}.txt`);
}

function cacheLogId(cachePath) {
  return path.basename(cachePath).slice(0, 12);
}

function logOcrCache(event, engine, cachePath, extra = '') {
  const suffix = extra ? ` ${extra}` : '';
  console.log(`[beanpick:ocr-cache] ${engine} ${event} ${cacheLogId(cachePath)}${suffix}`);
}

function cachePathForImageUrl(imageUrl) {
  const urlPath = new URL(imageUrl).pathname;
  const extension = path.extname(urlPath).slice(0, 8) || '.jpg';
  const hash = crypto.createHash('sha1').update(imageUrl).digest('hex');
  return path.join(OCR_CACHE_DIR, `${hash}${extension}`);
}

let ensuredOcrCacheDir = '';
const ocrTextMemoryCache = new Map();
const ocrInFlight = new Map();

function ensureOcrCacheDir() {
  if (ensuredOcrCacheDir === OCR_CACHE_DIR) return;
  fs.mkdirSync(OCR_CACHE_DIR, { recursive: true });
  ensuredOcrCacheDir = OCR_CACHE_DIR;
}

async function readCachedOcrText(textPath, engine) {
  if (ocrTextMemoryCache.has(textPath)) {
    return ocrTextMemoryCache.get(textPath);
  }
  try {
    const cached = await fs.promises.readFile(textPath, 'utf8');
    ocrTextMemoryCache.set(textPath, cached);
    logOcrCache('hit', engine, textPath);
    return cached;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function downloadImageToCache(imageUrl) {
  if (!imageUrl) return '';

  try {
    ensureOcrCacheDir();
    const imagePath = cachePathForImageUrl(imageUrl);
    try {
      await fs.promises.access(imagePath);
      logOcrCache('hit', 'image', imagePath);
      return imagePath;
    } catch {
      // 캐시 미스: 아래에서 다운로드
    }

    logOcrCache('miss', 'image', imagePath);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    let buffer;
    try {
      const response = await fetch(imageUrl, { signal: controller.signal });
      if (!response.ok) {
        logOcrCache('fail', 'image', imagePath, `status=${response.status}`);
        return '';
      }
      // 본문 읽기(arrayBuffer)도 타이머 보호 안에 둔다. 헤더만 오고 본문이 멈추면
      // 여기서 무한 대기하므로 abort 신호가 본문 읽기까지 끊어줘야 한다.
      buffer = Buffer.from(await response.arrayBuffer());
    } finally {
      clearTimeout(timeoutId);
    }

    await fs.promises.writeFile(imagePath, buffer);
    logOcrCache('save', 'image', imagePath, `bytes=${buffer.length}`);
    return imagePath;
  } catch {
    return '';
  }
}

// 이 기기에서 paddle이 제한시간 안에 못 끝나는 상태(모델 로딩 수 분)면, 시도마다 타임아웃만
// 태우고 결과는 없다. 연속으로 실패하면 이 실행에서는 paddle을 건너뛴다.
const PADDLE_MAX_CONSECUTIVE_FAILURES = 3;
let paddleConsecutiveFailures = 0;

async function readOcrTextFromImageUrl(imageUrl, options = {}) {
  if (!imageUrl) return '';

  try {
    const textPath = ocrTextCachePathForImageUrl(imageUrl, options);
    // 텍스트 캐시가 이미 있으면 이미지 확인·다운로드를 건너뛴다.
    const cached = await readCachedOcrText(textPath, 'paddle');
    if (cached !== null) return cached;

    if (ocrInFlight.has(textPath)) return await ocrInFlight.get(textPath);

    const work = (async () => {
      if (paddleConsecutiveFailures >= PADDLE_MAX_CONSECUTIVE_FAILURES) {
        logOcrCache('skip', 'paddle', textPath);
        return '';
      }

      const imagePath = await downloadImageToCache(imageUrl);
      if (!imagePath) return '';

      ensureOcrCacheDir();
      logOcrCache('miss', 'paddle', textPath, `lang=${normalizePaddleOcrLang(options.lang)}`);

      const args = [
        path.join(__dirname, '..', 'scripts', 'paddle_ocr.py'),
        imagePath,
        '--lang',
        normalizePaddleOcrLang(options.lang),
      ];

      const text = await new Promise((resolve) => {
        execFile(options.pythonPath || getPaddleOcrPythonPath(), args, {
          timeout: options.timeout || 20000,
          windowsHide: true,
          env: {
            ...process.env,
            PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT: '0',
            PYTHONIOENCODING: 'utf-8',
          },
        }, (error, stdout) => {
          resolve(error ? null : String(stdout || ''));
        });
      });

      if (text == null) {
        paddleConsecutiveFailures += 1;
        // 실패도 빈 결과로 캐시해, 같은 이미지를 실행마다 제한시간(25초)씩 재시도하지 않는다.
        // 재시도를 되살리려면 캐시의 0바이트 .txt를 지우면 된다.
        await fs.promises.writeFile(textPath, '', 'utf8');
        ocrTextMemoryCache.set(textPath, '');
        logOcrCache('fail', 'paddle', textPath);
        return '';
      }
      paddleConsecutiveFailures = 0;
      await fs.promises.writeFile(textPath, text, 'utf8');
      ocrTextMemoryCache.set(textPath, text);
      logOcrCache('save', 'paddle', textPath, `chars=${text.length}`);
      return text;
    })();

    ocrInFlight.set(textPath, work);
    try {
      return await work;
    } finally {
      ocrInFlight.delete(textPath);
    }
  } catch {
    return '';
  }
}

const GEMINI_MODEL = 'gemini-3.1-flash-lite';
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const GEMINI_NOTE_PROMPT = '이 이미지는 커피 원두 상품 사진 또는 상세페이지입니다. 해당 상품의 명시적인 커핑노트·테이스팅 노트 영역에 실제 적힌 표현만 원문 언어와 세부 표현 그대로 옮기세요. 번역하거나 요약하지 마세요. 백도, 라즈베리잼, White Peach 같은 표현을 단순화하지 마세요. 상품명·브랜드·가공법·일반 설명에서 맛을 추측하지 마세요. 명확한 노트 영역이 없거나 읽을 수 없으면 빈 배열을 반환하세요. 다른 설명 없이 문자열 JSON 배열만 반환하세요.';
const GEMINI_NOTE_PROMPT_VERSION = 'source-notes-v4';
const GEMINI_EVIDENCE_PROMPT = GEMINI_NOTE_PROMPT.replace('문자열 JSON 배열만', 'JSON 배열만') + ' 각 항목은 {"text":"노트 원문 하나","group":"해당 노트의 제품/로스팅 구분 원문 또는 빈 문자열","process":"이미지에 명시된 가공 방식 원문 또는 빈 문자열","scope":"product 또는 component"} 객체로 반환하세요. Split A/B처럼 구분된 노트는 소속을 각각 보존하세요. process는 노트 영역 밖의 상품명·제목에 적힌 Washed, Natural, Honey, 워시드 같은 가공 방식도 이미지 전체에서 그대로 옮기세요. 맛 노트를 상품명에서 추측하지 않는 규칙과 가공 방식 전사는 별개입니다. group과 process는 추측하지 마세요. scope는 제품 대표 노트이면 "product", 블렌드를 구성하는 개별 원두의 노트나 설명이면 "component"로 명시하세요. 상단 대표 노트와 하단 구성 원두 설명을 합치지 마세요. Split A/B처럼 판매 제품 자체를 나눈 노트는 각각 product입니다.';

function guessImageMimeType(imagePath) {
  const extension = path.extname(imagePath).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.gif') return 'image/gif';
  return 'image/jpeg';
}

// Gemini 비전 응답에서 JSON 배열만 뽑아 노트 후보 목록으로 변환
function parseGeminiNoteList(text) {
  const match = String(text || '').match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    return Array.isArray(parsed) ? parsed.map((note) => typeof note === 'string' ? note.trim() : typeof note?.text === 'string' ? note.text.trim() : '').filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function readGeminiTasteNotesFromImageUrl(imageUrl) {
  if (!imageUrl) return '';
  const apiKey = process.env.GEMINI_API_KEY || '';
  if (!apiKey) {
    console.log('[beanpick:ocr-cache] gemini skip api-key-empty');
    return '';
  }

  try {
    const textPath = ocrTextCachePathForImageUrl(imageUrl, { engine: 'gemini', lang: GEMINI_NOTE_PROMPT_VERSION, psm: GEMINI_MODEL });
    // 텍스트 캐시가 이미 있으면 이미지 확인·다운로드를 건너뛴다.
    const cached = await readCachedOcrText(textPath, 'gemini');
    if (cached !== null) return cached;

    if (ocrInFlight.has(textPath)) return await ocrInFlight.get(textPath);

    const work = (async () => {
      const imagePath = await downloadImageToCache(imageUrl);
      if (!imagePath) return '';

      ensureOcrCacheDir();
      logOcrCache('miss', 'gemini', textPath, `model=${GEMINI_MODEL}`);

      const base64Image = (await fs.promises.readFile(imagePath)).toString('base64');
      const controller = new AbortController();
      // 비전 모델 이미지 분석은 5초로는 자주 잘려 노트가 누락된다. 넉넉히 준다.
      const timeoutId = setTimeout(() => controller.abort(), 20000);
      let text;
      try {
        const response = await fetch(`${GEMINI_API_URL}?key=${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: GEMINI_EVIDENCE_PROMPT },
                { inlineData: { mimeType: guessImageMimeType(imagePath), data: base64Image } },
              ],
            }],
            generationConfig: { temperature: 0 },
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          logOcrCache('fail', 'gemini', textPath, `status=${response.status}`);
          return '';
        }
        // 본문 읽기(json)도 타이머 보호 안에 둔다.
        const json = await response.json();
        if (json?.candidates?.[0]?.finishReason && json.candidates[0].finishReason !== 'STOP') {
          logOcrCache('fail', 'gemini', textPath, 'incomplete-response');
          return '';
        }
        text = (json?.candidates?.[0]?.content?.parts || []).filter((part) => !part.thought).map((part) => part.text || '').join('');
      } finally {
        clearTimeout(timeoutId);
      }

      await fs.promises.writeFile(textPath, text, 'utf8');
      ocrTextMemoryCache.set(textPath, text);
      logOcrCache('save', 'gemini', textPath, `chars=${text.length}`);
      return text;
    })();

    ocrInFlight.set(textPath, work);
    try {
      return await work;
    } finally {
      ocrInFlight.delete(textPath);
    }
  } catch (error) {
    logOcrCache('fail', 'gemini', cachePathForImageUrl(imageUrl), error?.name === 'AbortError' ? 'timeout=20000ms' : 'request-or-response-error');
    return '';
  }
}

function cleanOcrText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/([가-힣])\s+(?=[가-힣])/g, '$1')
    .trim();
}

const NON_TASTING_NOTES = new Set([
  '원두',
  '디카페인',
  '블렌드',
  '블랜드',
  '다크',
  '홀빈',
  '분쇄',
  '커피',
  '확인 필요',
]);

const TASTING_NOTE_PATTERNS = [
  // Fruity - Berries (과일향 - 베리류)
  ['블랙커런트', /블랙커런트|blackcurrant/i],
  ['블루베리', /블루베리|blueberry/i],
  ['라즈베리', /라즈베리|raspberry/i],
  ['블랙베리', /검은딸기|blackberry/i],
  ['딸기', /딸기|strawberry/i],
  ['베리', /(?<![가-힣])베리(?:향|류)?(?![가-힣])|\bberr(?:y|ies)\b/i],
  ['까치밥', /까치밥|(?<!black)currant/i],
  ['크랜베리', /크랜베리|cranberry/i],
  ['보이센베리', /보이센베리|boysenberry/i],
  // Fruity - Citrus (과일향 - 시트러스)
  ['오렌지', /오렌지|orange/i],
  ['레몬', /레몬|lemon/i],
  ['라임', /라임|lime/i],
  ['자몽', /자몽|grapefruit/i],
  ['시트러스', /시트러스|citrus/i],
  ['베르가못', /베르가못|베르가뭇|bergamot/i],
  ['유자', /유자|yuzu/i],
  // Fruity - Dried Fruit (과일향 - 말린 과일)
  ['건포도', /건포도|raisin/i],
  ['무화과', /무화과|fig/i],
  ['자두', /자두|plum/i],
  ['대추', /대추|jujube|date/i],
  ['말린살구', /말린살구|dried apricot/i],
  ['말린자두', /푸룬|prune/i],
  // Fruity - Tree Fruit (과일향 - 나무 과일)
  ['사과', /사과|(?<!pine)apple/i],
  ['배', /\bpear\b|서양배/i],
  ['살구', /살구|apricot/i],
  ['복숭아', /복숭아|복승아|peach/i],
  ['체리', /체리|cherry/i],
  // Fruity - Tropical (과일향 - 열대 과일)
  ['열대과일', /열대과일|업대과일|tropical/i],
  ['망고', /망고|mango/i],
  ['파인애플', /파인애플|pineapple/i],
  ['코코넛', /코코넛|coconut/i],
  ['멜론', /멜론|melon/i],
  ['파파야', /파파야|papaya/i],
  ['구아바', /구아바|guava/i],
  ['바나나', /바나나|banana/i],
  ['포도', /포도|grape/i],
  ['청포도', /청포도|greengrape/i],
  ['적포도', /적포도|redgrape/i],
  ['리치', /리치|lychee|litchi/i],
  ['패션프루트', /패션프루트|passionfruit/i],
  // Floral (꽃향)
  ['플로럴', /플로럴|floral/i],
  ['로즈힙', /로즈힙|rosehip/i],
  ['자스민', /자스민|jasmine/i],
  ['장미', /장미|\brose\b(?!hip)/i],
  ['히비스커스', /히비스커스|hibiscus/i],
  ['꿀풀', /꿀풀|honeysuckle/i],
  ['진달래', /진달래|azalea/i],
  ['라벤더', /라벤더|lavender/i],
  // Spices (향신료)
  ['스파이스', /스파이스|spice/i],
  ['계피', /계피|cinnamon/i],
  ['정향', /정향|clove/i],
  ['육두구', /육두구|nutmeg/i],
  ['카다몬', /카다몬|cardamom/i],
  ['검은후추', /검은후추|black pepper/i],
  ['생강', /생강|ginger/i],
  ['회향', /회향|anise/i],
  ['커민', /커민|cumin/i],
  ['오렌지꽃', /오렌지꽃|orange flower/i],
  // Nutty/Cocoa (견과류/코코아)
  ['초콜릿', /초콜릿|쵸콜릿|choco(?:late)?|cacao|카카오|코코아/i],
  ['다크초콜릿', /다크초콜릿|다크쵸콜릿|darkchoco(?:late)?/i],
  ['밀크초콜릿', /밀크초콜릿|밀크쵸콜릿|milkchoco(?:late)?/i],
  ['초코무스', /초코무스|chocomousse/i],
  ['아몬드', /아몬드|almond/i],
  ['헤이즐넛', /헤이즐넛|hazelnut/i],
  ['볶은아몬드', /볶은아몬드|roastedalmond/i],
  ['마카다미아', /마카다미아|macadamia/i],
  ['땅콩', /땅콩|peanut/i],
  ['견과류', /견과류|건과류|nutty|nuts?(?!meg)/i],
  ['호두', /호두|walnut/i],
  ['캐슈넛', /캐슈넛|cashew/i],
  // Sweet (단맛)
  ['꿀', /꿀|honey/i],
  ['캐러멜', /캐러멜|카라멜|caramel/i],
  ['브라운슈가', /브라운슈가|황설탕|갈색설탕|brownsugar/i],
  ['당밀', /당밀|molasses/i],
  ['조청', /조청/i],
  ['시러피', /시러피|syrupy/i],
  ['바닐라', /바닐라|vanilla/i],
  ['달고나', /달고나/i],
  // 단맛·신맛은 신맛↔단맛 축(tasteScale/acidityScore) 라벨이라 향미 노트로 수집하지 않는다.
  ['메이플', /메이플|maple/i],
  // Sour (신맛)
  ['와이니', /와이니|winey|winy|wine/i],
  ['발효', /발효|fermented/i],
  ['식초', /식초|vinegar|acetic/i],
  ['요구르트', /요구르트|yogurt|lactic/i],
  // Roasted (구운 향)
  ['구운빵', /구운빵|토스트|toast/i],
  ['구운향', /구운향|roasted|roasting/i],
  ['태운맛', /태운맛|burnt|charred/i],
  ['재향', /재향|\bash(?:y)?\b/i],
  ['스모키', /스모키|smoky|smoke/i],
  ['보리', /보리|barley|grain|cereal/i],
  ['빵', /빵|bread/i],
  // Green/Vegetative (풀향/채소향)
  ['풀향', /풀향|grassy|grass/i],
  ['허브', /허브|herbal|herb/i],
  ['신선', /신선|fresh|freshen/i],
  ['식초향', /식초향|vinegary|acidy/i],
  ['채소', /채소|vegetable|vegetative/i],
  ['짚', /짚|straw|hay/i],
  ['담배', /담배|tobacco/i],
  ['나뭇잎', /나뭇잎|leaf|leafy/i],
  ['향초', /향초|herbaceous|mint|thyme/i],
  ['올리브', /올리브|olive/i],
  ['크리미', /크리미|creamy/i],
  ['호박', /호박|pumpkin/i],
  ['녹차', /녹차|greentea/i],
  ['홍차', /홍차|blacktea/i],
  ['백차', /백차|whitetea/i],
  ['참깨', /참깨|참께|sesame/i],
  ['미네랄리티', /미네랄리티|minerality/i],
];

function sanitizeTastingNotes(notes, options = {}) {
  return normalizeTastingNotes(
    notes
      .map((note) => String(note || '').trim())
      .filter((note) => note && !NON_TASTING_NOTES.has(note)),
    options,
  );
}

function addNote(notes, note) {
  const cleanNote = String(note || '').trim();
  if (cleanNote && !NON_TASTING_NOTES.has(cleanNote) && !notes.includes(cleanNote)) {
    notes.push(cleanNote);
  }
}

function normalizeNoteText(text) {
  return String(text || '').replace(/\s+/g, '').toLowerCase();
}

function isSuspiciousOptionOnlyPrice(price, originalPrice) {
  const salePrice = Number(price || 0);
  const basePrice = Number(originalPrice || 0);
  return salePrice > 0
    && salePrice <= OPTION_ONLY_PRICE_MAX
    && basePrice >= OPTION_ONLY_ORIGINAL_MIN
    && basePrice / salePrice >= 10;
}

function normalizeSmartStorePrice(price, originalPrice) {
  return isSuspiciousOptionOnlyPrice(price, originalPrice) ? Number(originalPrice) : Number(price || 0);
}

function addNotesFromText(notes, text) {
  const compact = normalizeNoteText(text);

  TASTING_NOTE_PATTERNS.forEach(([note, pattern]) => {
    if (pattern.test(compact)) addNote(notes, note);
  });
}

function exactExplicitNote(text) {
  return normalizeTastingNotes(text, { exactOnly: true, explicitEvidence: true })[0];
}

function extractHashtagNoteTexts(text, explicit = false) {
  const notes = [];

  for (const match of text.matchAll(/#\s*([^#\s]+)/g)) {
    const exact = explicit && exactExplicitNote(match[1]);
    if (exact) addNote(notes, exact);
    else addNotesFromText(notes, match[1]);
  }

  return notes;
}

function extractNoteSection(text) {
  const noteMatch = text.match(/(?:cupping\s*note|tasting\s*note|taste\s*note|cup\s*note|\bnotes?\b|커핑\s*노트|향미|노트)\s*[:：]?\s*([^|]{0,240})/i);
  if (!noteMatch) return '';

  return noteMatch[1]
    .split(/\b(?:origin|composition|blend|altitude|variety|process|roasting\s*point|taste\s*scale)\b|원산지|구성|블렌드|고도|품종|가공/i)[0]
    .trim();
}

function extractOcrTasteNotes(text) {
  const rawText = String(text || '').trim();
  const noteText = extractNoteSection(rawText) || extractNoteSection(cleanOcrText(rawText));
  if (!noteText) return sanitizeTastingNotes(extractHashtagNoteTexts(rawText.replace(/\s+/g, ' ')));

  // 라벨 직후의 해시태그 묶음만 읽고 뒤의 설명문은 제외한다.
  const tags = noteText.match(/^(?:\s*#\s*[^#\s]+)+/)?.[0];
  if (tags) return sanitizeTastingNotes(extractHashtagNoteTexts(tags, true), { explicitEvidence: true });

  const sectionNotes = [];
  const lines = noteText.split('#', 1)[0].split(/[\r\n]+/);
  for (const [index, line] of lines.entries()) {
    const parts = line.trim().replace(/^[-*•]\s+/, '').split(/[,;/·ㆍ•]+/).map((part) => part.trim()).filter(Boolean);
    const exact = parts.map(exactExplicitNote);
    // 다음 줄에 사전에 없는 문구가 나오면 상품 설명으로 보고 멈춘다.
    if (index > 0 && exact.some((note) => !note)) break;
    for (const [position, part] of parts.entries()) {
      if (exact[position]) addNote(sectionNotes, exact[position]);
      else addNotesFromText(sectionNotes, part);
    }
  }
  return sanitizeTastingNotes(sectionNotes, { explicitEvidence: true });
}

function splitDetailTextLines(text) {
  return String(text || '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .split(/\n+/)
    .map((line) => line.replace(/^[*\-•·]\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function findUnlabeledTastingNotesLine(lines) {
  for (const line of lines) {
    if (!/[,/·ㆍ•]/.test(line)) continue;
    const parts = line.split(/[,/·ㆍ•]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length < 2 || parts.length > 10) continue;
    if (/\d|원|배송|주문|택배|결제|수량|고객|반품|교환|카드/i.test(line)) continue;

    let tasteCount = 0;
    for (const part of parts) {
      if (normalizeTastingNotes([part], { limit: Infinity }).length > 0) tasteCount += 1;
    }
    if (tasteCount >= 2 && tasteCount >= parts.length * 0.5) return line;
  }
  return '';
}

function extractLabeledPreloadedNoteText(lines) {
  const labelPattern = '(?:cupping\\s*note|tasting\\s*note|taste\\s*note|cup\\s*note|커핑\\s*노트|컵\\s*노트|향미|노트)';
  const strongLabelPattern = '(?:cupping\\s*note|tasting\\s*note|taste\\s*note|cup\\s*note|커핑\\s*노트|컵\\s*노트)';
  for (const line of lines) {
    const colonMatch = line.match(new RegExp(`${labelPattern}\\s*[:：]\\s*(.{1,240})`, 'i'));
    const inlineMatch = line.match(new RegExp(`(?:^|\\s)${strongLabelPattern}(?:\\s*[:：–—-]\\s*|\\s+)(.{1,240})`, 'i'));
    const startMatch = line.match(new RegExp(`^\\s*${labelPattern}\\s+(.{1,240})`, 'i'));
    const value = (colonMatch?.[1] || inlineMatch?.[1] || startMatch?.[1] || '')
      .split(/\b(?:origin|composition|blend|altitude|variety|process|roasting\s*point|taste\s*scale)\b|원산지|구성|블렌드|고도|품종|가공|로스팅(?:\s*레벨)?|한줄평|지역|생산자|농장/i)[0]
      .trim();
    if (value) return value;
  }
  return '';
}

function extractNotesFromPreloadedDetailText(detailText) {
  const lines = splitDetailTextLines(detailText);
  const labeledText = extractLabeledPreloadedNoteText(lines);
  const labeledNotes = labeledText ? extractOcrTasteNotes(`Tasting Note: ${labeledText}`) : [];
  if (labeledNotes.length > 0) return labeledNotes;

  const noteLine = findUnlabeledTastingNotesLine(lines);
  if (!noteLine) return [];

  return normalizeTastingNotes(
    noteLine.split(/[,/·]+/).map((note) => note.trim()).filter(Boolean),
    { limit: 5 },
  );
}

function countRecognizedTastingNotes(text) {
  return extractNotesFromPreloadedDetailText(text).length;
}

// 썸네일 OCR 전용: "Tasting Note:" 라벨이 없어도 알려진 맛 단어를 전체 글자에서 직접 찾는다.
// 상품 상세설명(HTML)에는 쓰지 않는다 — 긴 마케팅 문구에서 엉뚱한 단어를 줍는 것을 막기 위함이다.
function extractFlavorNotesAnywhere(text) {
  const notes = [];
  addNotesFromText(notes, text);
  return sanitizeTastingNotes(notes).slice(0, 5);
}

function processingFamilies(text) {
  const value = String(text || '').toLowerCase();
  const families = [];
  if (/wet[ -]?hull|giling[ -]?basah|길링\s*바사|웻\s*훌/.test(value)) families.push('wet-hulled');
  if (/\bwashed\b|워시드/.test(value)) families.push('washed');
  if (/\bnatural\b|내추럴|네추럴/.test(value)) families.push('natural');
  if (/\bhoney\b|허니/.test(value)) families.push('honey');
  return families;
}

function hasProcessingConflict(expected, actual) {
  const a = processingFamilies(expected), b = processingFamilies(actual);
  return a.length === 1 && b.length === 1 && a[0] !== b[0];
}

function parseGeminiEvidence(text, imageUrl, productName = '', process = '') {
  const match = String(text || '').match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const isBlend = /blend|블[렌랜][드딩]/i.test(`${productName} ${process}`)
      || parsed.some((entry) => /blend|블[렌랜][드딩]/i.test(entry?.group || ''));
    return reviewTastingNoteEvidence(createTastingNoteEvidence(parsed.map((entry) => {
      // 구성 원두의 노트는 보관하되 블렌드 대표 노트로 합치지 않는다.
      const isComponent = entry?.scope === 'component'
        || (isBlend
          && !/^split\s+[a-z0-9]+\b/i.test(entry?.group || '')
          && entry?.group && processingFamilies(`${entry.group} ${entry.process || ''}`).length > 0
          && !/blend|블[렌랜][드딩]/i.test(entry.group));
      return isComponent ? { ...entry, reviewReason: 'blend-component' } : entry;
    }), imageUrl, 'image-model').map((entry) =>
      entry.reviewReason ? entry : hasProcessingConflict(processingFamilies(productName).length ? productName : process, entry.process) ? { ...entry, reviewReason: 'process-conflict' } : entry), productName);
  } catch { return []; }
}

function normalizeOcrImageUrl(imageUrl) {
  try {
    const url = new URL(String(imageUrl || ''));
    if (/\.pstatic\.net$/i.test(url.hostname) && /^f(?:80_80|140)$/i.test(url.searchParams.get('type') || '')) {
      url.searchParams.set('type', 'f750_750');
    }
    return url.href;
  } catch {
    return String(imageUrl || '');
  }
}

async function getOcrTasteNotes(imageUrl, { onEvidence = () => {}, productName = '', process: productProcess = '', allowUnlabeled = true } = {}, deps = {}) {
  const readableImageUrl = normalizeOcrImageUrl(imageUrl);
  const env = deps.env || process.env;
  const readGeminiText = deps.readGeminiText || readGeminiTasteNotesFromImageUrl;
  const readOcrText = deps.readOcrText || readOcrTextFromImageUrl;
  // CI(깃허브 액션)에는 로컬 OCR이 없어서 Gemini를 먼저 시도하고, 없거나 실패하면 로컬 OCR로 전환
  if (env.GEMINI_API_KEY) {
    const evidence = parseGeminiEvidence(await readGeminiText(readableImageUrl), readableImageUrl, productName, productProcess);
    onEvidence(evidence);
    if (evidence.length > 0) return sanitizeTastingNotes(evidence.filter((entry) => !entry.reviewReason).map((entry) => entry.text), { explicitEvidence: true });
  }

  const ocrText = await readOcrText(readableImageUrl, { lang: 'korean', psm: 6, timeout: 25000 });
  onEvidence(extractTastingNoteEvidence(ocrText, readableImageUrl, 'image-ocr'));
  const anchoredNotes = extractOcrTasteNotes(ocrText);
  if (anchoredNotes.length > 0) return anchoredNotes;
  // 라벨이 없는 썸네일을 위해 전체 글자에서 한 번 더 찾는다.
  return allowUnlabeled ? extractFlavorNotesAnywhere(ocrText) : [];
}

async function readOfficialMallImageText(imageUrl, options = {}, deps = {}) {
  const env = deps.env || process.env;
  const readGeminiText = deps.readGeminiText || readGeminiTasteNotesFromImageUrl;
  const readOcrText = deps.readOcrText || readOcrTextFromImageUrl;

  if (env.GEMINI_API_KEY) {
    const geminiText = await readGeminiText(imageUrl);
    const rawNotes = parseGeminiEvidence(geminiText, imageUrl, options.productName, options.process);
    options.onEvidence?.(rawNotes);
    const geminiNotes = sanitizeTastingNotes(rawNotes.filter((entry) => !entry.reviewReason).map((entry) => entry.text), { explicitEvidence: true });
    if (geminiNotes.length > 0) {
      return `Tasting Note: ${geminiNotes.join(', ')}`;
    }
    if (rawNotes.length > 0) return '';
  }

  const ocrText = await readOcrText(imageUrl, options);
  options.onEvidence?.(extractTastingNoteEvidence(ocrText, imageUrl, 'image-ocr'));
  return ocrText;
}

function isForceGeminiNotesEnabled(env = process.env) {
  return env.BEANPICK_FORCE_GEMINI_NOTES === '1';
}

function shouldRunThumbnailOcr(product, { force = false } = {}) {
  return Boolean(product?.imageUrl) && (force || !product.tastingNotes?.length);
}

function mergeTastingNotes(existingNotes, nextNotes) {
  const merged = [];
  for (const note of sanitizeTastingNotes([...(existingNotes || []), ...(nextNotes || [])])) {
    if (!merged.includes(note)) merged.push(note);
    if (merged.length >= 5) break;
  }
  return merged;
}

// 기본은 노트가 빈 상품만 보강한다. 정밀 수집 모드에서는 기존 노트가 있어도 썸네일을 다시 읽어 합친다.
async function enrichProductsWithThumbnailOcr(products, {
  concurrency = 3,
  force = isForceGeminiNotesEnabled(),
  readNotes = getOcrTasteNotes,
} = {}) {
  return mapWithConcurrency(products, concurrency, async (product) => {
    if (!shouldRunThumbnailOcr(product, { force })) return product;

    try {
      const evidence = [];
      const ocrNotes = await readNotes(product.imageUrl, { productName: product.productName, process: product.process, onEvidence: (entries) => evidence.push(...entries) });
      if (ocrNotes.length === 0 && evidence.length === 0) return product;
      const supportedNotes = new Set(sanitizeTastingNotes(
        evidence.filter((entry) => !entry.reviewReason).map((entry) => entry.text),
        { limit: Infinity, explicitEvidence: true },
      ));
      return {
        ...product,
        tastingNotes: mergeTastingNotes(product.tastingNotes, ocrNotes.filter((note) => supportedNotes.has(note))),
        tastingNoteEvidence: mergeTastingNoteEvidence(product.tastingNoteEvidence || [], evidence),
      };
    } catch {
      return product;
    }
  });
}

function compactTitleKey(title) {
  // "블랜드"(스마트스토어)와 "블렌드"(언스페셜티) 표기 차이로 같은 상품이 안 붙는 것을 막는다.
  return String(title || '').toLowerCase().replace(/블랜/g, '블렌').replace(/[^a-z0-9가-힣]+/g, '');
}

function compactTitleKeyWithoutShortCodes(title) {
  const withoutShortCodes = String(title || '').replace(/(^|[^A-Za-z0-9])([A-Z0-9]{2,4})(?=$|[^A-Za-z0-9])/g, (match, prefix, token) => {
    if (!/[A-Z]/.test(token)) return match;
    return prefix;
  });
  return compactTitleKey(withoutShortCodes);
}

function titleKeysMatch(productKey, candidateKey) {
  return candidateKey.length >= 6 && productKey.length >= 6 && (candidateKey.includes(productKey) || productKey.includes(candidateKey));
}

// 노트 보급원에서 얻은 노트를 제목이 같은(또는 포함 관계인) 상품에 옮겨 붙인다.
function mergeNotesFromMatchedProducts(products, noteProducts) {
  const entries = (noteProducts || []).filter((item) => item.tastingNotes?.length).map((item) => ({
    item, key: compactTitleKey(item.productName), fallbackKey: compactTitleKeyWithoutShortCodes(item.productName),
  }));
  const productKeysByFallback = new Map();
  for (const product of products.filter((item) => !item.tastingNotes?.length)) {
    const key = compactTitleKey(product.productName), fallback = compactTitleKeyWithoutShortCodes(product.productName);
    const keys = productKeysByFallback.get(fallback) || new Set();
    keys.add(key);
    productKeysByFallback.set(fallback, keys);
  }
  return products.map((product) => {
    if (product.tastingNotes?.length) return product;
    const key = compactTitleKey(product.productName), fallback = compactTitleKeyWithoutShortCodes(product.productName);
    const compatible = entries.filter(({ item }) => !hasProcessingConflict(product.productName, item.productName));
    let candidates = compatible.filter((entry) => entry.key === key && key.length >= 6);
    if (!candidates.length) candidates = compatible.filter((entry) => titleKeysMatch(key, entry.key));
    if (!candidates.length && fallback !== key && productKeysByFallback.get(fallback)?.size === 1) {
      candidates = compatible.filter((entry) => [entry.key, entry.fallbackKey].some((candidate) => titleKeysMatch(fallback, candidate)));
    }
    // 서로 다른 후보를 배열 순서로 결정하지 않는다. 동일 카드 중복만 합친다.
    const unique = new Map(candidates.map((entry) => [JSON.stringify([entry.key, [...entry.item.tastingNotes].sort()]), entry.item]));
    if (unique.size !== 1) return product;
    const matched = [...unique.values()][0];
    return { ...product, tastingNotes: matched.tastingNotes,
      ...(matched.tastingNoteEvidence?.length ? { tastingNoteEvidence: mergeTastingNoteEvidence(product.tastingNoteEvidence || [], matched.tastingNoteEvidence) } : {}) };
  });
}

// 검색 API 결과에서 얻은 노트를 제목이 같은(또는 포함 관계인) 상품에 옮겨 붙인다.
function mergeNotesFromSearchResults(products, searchProducts) {
  return mergeNotesFromMatchedProducts(products, searchProducts);
}

function extractSmartStoreDetailImageUrls(html) {
  return [...new Set(
    [...String(html || '').matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/gi)]
      .map((match) => match[1])
      .filter((url) => /^https?:\/\//i.test(url))
      .filter((url) => !/blank\.gif|\.svg|sprite/i.test(url)),
  )];
}

function buildSmartStoreDetailImageUrlsScript() {
  return `
    (() => [...new Set(
      [...document.querySelectorAll('img.se-image-resource')]
        .map((img) => img.getAttribute('data-src') || img.currentSrc || img.src || '')
        .filter((url) => /^https?:\\/\\//i.test(url))
    )].slice(0, ${SMARTSTORE_DETAIL_IMAGE_LIMIT}))()
  `;
}

// 진단 전용: 본문 이미지를 못 얻은 상품 페이지가 어떤 상태였는지 요약한다(수집에는 쓰지 않는다).
function buildSmartStoreDetailProbeScript() {
  return `
    (() => JSON.stringify({
      title: String(document.title || '').slice(0, 60),
      path: String(location.pathname || '').slice(0, 80),
      seImages: document.querySelectorAll('img.se-image-resource').length,
      allImages: document.querySelectorAll('img').length,
      seContainer: Boolean(document.querySelector('.se-main-container')),
      iframes: document.querySelectorAll('iframe').length,
      textLength: String(document.body?.innerText || '').length,
      text: String(document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100),
    }))()
  `;
}

// 스마트스토어 상세 본문에서 노트 추출: 글자(무료)를 먼저 보고, 없으면 본문 이미지 OCR
async function extractNotesFromDetail(detailHtml, { maxImages = 4, imageUrls = [], sourceUrl = '', productName = '', onEvidence = () => {} } = {}, deps = {}) {
  const text = String(detailHtml || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const textNotes = extractOcrTasteNotes(text);
  onEvidence(extractTastingNoteEvidence(detailHtml, sourceUrl));
  if (textNotes.length > 0) return textNotes;

  const detailImageUrls = [...new Set([
    ...(Array.isArray(imageUrls) ? imageUrls : []),
    ...extractSmartStoreDetailImageUrls(detailHtml),
  ].filter((url) => /^https?:\/\//i.test(url)))];
  for (const imageUrl of detailImageUrls.slice(0, maxImages)) {
    const notes = await (deps.getOcrTasteNotes || getOcrTasteNotes)(imageUrl, { onEvidence, productName, allowUnlabeled: false });
    if (notes.length > 0) return notes;
  }

  return [];
}

async function fetchNaverCommerceJson(url, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NAVER_COMMERCE_REQUEST_TIMEOUT_MS);
  let response;
  let body;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
    body = await response.json().catch(() => ({}));
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('네이버 커머스 API 응답 시간이 초과되었습니다.');
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    const code = body?.code || body?.error || '';
    const message = body?.message || body?.error_description || '';
    throw new Error(`네이버 커머스 API 실패 (${response.status})${code ? ` ${code}` : ''}${message ? `: ${message}` : ''}`);
  }

  return body;
}

async function requestNaverCommerceToken(config) {
  const timestamp = Date.now();
  const clientSecretSign = createNaverCommerceSignature(config.clientId, config.clientSecret, timestamp);
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.clientId,
    timestamp: String(timestamp),
    client_secret_sign: clientSecretSign,
    type: config.accountId ? 'SELLER' : 'SELF',
  });
  if (config.accountId) body.set('account_id', config.accountId);

  const tokenResponse = await fetchNaverCommerceJson(NAVER_COMMERCE_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const accessToken = String(tokenResponse.access_token || '').trim();
  if (!accessToken) throw new Error('네이버 커머스 API 인증 토큰을 받지 못했습니다.');
  return accessToken;
}

function extractNaverCommerceChannelProducts(body) {
  const products = [];
  const seenObjects = new Set();
  const seenIds = new Set();

  const visit = (value) => {
    if (!value || typeof value !== 'object' || seenObjects.has(value)) return;
    seenObjects.add(value);
    if (!Array.isArray(value)) {
      const productNo = value.channelProductNo
        ?? value.channelProductNumber
        ?? value.channelProduct?.channelProductNo
        ?? value.channelProduct?.channelProductNumber;
      const name = value.name || value.channelProductName || value.productName || value.title || value.channelProduct?.name;
      if (productNo && name) {
        const key = String(productNo);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          products.push(value);
        }
      }
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else {
      Object.values(value).forEach(visit);
    }
  };

  visit(body);
  return products;
}

function getNaverCommerceProductValue(product, keys = []) {
  for (const key of keys) {
    const value = product?.[key] ?? product?.channelProduct?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function getNaverCommerceImageUrl(product) {
  const candidates = [
    getNaverCommerceProductValue(product, ['representativeImageUrl', 'imageUrl']),
    product?.representativeImage?.url,
    product?.channelProduct?.representativeImage?.url,
    product?.images?.[0]?.url,
    product?.channelProduct?.images?.[0]?.url,
  ];
  return candidates.find((url) => /^https?:\/\//i.test(String(url || ''))) || '';
}

function getNaverCommercePositiveNumber(product, keys = []) {
  for (const key of keys) {
    const value = parseMoney(getNaverCommerceProductValue(product, [key]));
    if (value > 0) return value;
  }
  return 0;
}

function normalizeNaverCommerceProduct(product, source, index) {
  const productNo = getNaverCommerceProductValue(product, ['channelProductNo', 'channelProductNumber'])
    ?? product?.channelProduct?.channelProductNo;
  const rawTitle = stripHtml(getNaverCommerceProductValue(product, ['name', 'channelProductName', 'productName', 'title']) || '');
  const price = getNaverCommercePositiveNumber(product, ['discountedPrice', 'salePrice', 'price', 'consumerPrice']);
  const consumerPrice = getNaverCommercePositiveNumber(product, ['consumerPrice', 'originalPrice', 'regularPrice']);
  const status = String(getNaverCommerceProductValue(product, ['statusType', 'saleStatus', 'productStatusType']) || '').toUpperCase();
  const stock = Number(getNaverCommerceProductValue(product, ['stock', 'stockQuantity']) || 0);
  const normalized = normalizeSmartStoreCategoryItem({
    id: String(productNo || ''),
    title: rawTitle,
    price,
    originalPrice: consumerPrice > price ? consumerPrice : 0,
    productUrl: `https://smartstore.naver.com/${getSmartStoreId(source)}/products/${productNo}`,
    imageUrl: getNaverCommerceImageUrl(product),
    isSoldOut: /OUTOFSTOCK|STOPPED|SUSPEND|REJECT/.test(status) || (stock === 0 && status !== 'SALE'),
  }, source, index);
  return {
    ...normalized,
    // 상품 목록 API는 옵션을 주지 않으므로 제목에 명시된 용량만 사용한다.
    // 상세 옵션은 이후 스마트스토어 상세 보강에서 채운다.
    weight: parseExplicitWeight(rawTitle),
  };
}

async function searchNaverCommerce(sourceId) {
  const source = SMARTSTORE_SOURCES[sourceId];
  if (!source) throw new Error(`지원하지 않는 스마트스토어입니다: ${sourceId}`);

  const config = requireNaverCommerceConfig();
  const accessToken = await requestNaverCommerceToken(config);
  const allProducts = [];
  const pageSize = 100;
  const maxPages = 10;

  for (let page = 1; page <= maxPages; page += 1) {
    const body = await fetchNaverCommerceJson(NAVER_COMMERCE_PRODUCT_SEARCH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ page, size: pageSize, orderType: 'NO' }),
    });
    const pageProducts = extractNaverCommerceChannelProducts(body);
    allProducts.push(...pageProducts);
    const total = Number(body.totalCount ?? body.total ?? body.pagination?.totalCount ?? body.data?.totalCount ?? 0);
    if (pageProducts.length < pageSize || (total > 0 && page * pageSize >= total)) break;
  }

  const products = allProducts
    .map((product, index) => normalizeNaverCommerceProduct(product, source, index))
    .filter((product) => isCollectableSmartStoreProductTitle(product.productName))
    .filter((product) => !isAmbiguousBulkOptionProduct(product));

  return {
    ok: true,
    sourceId,
    sourceUrl: source.storeUrl,
    query: '네이버 커머스 API 상품 목록',
    total: allProducts.length,
    fetchedAt: new Date().toISOString(),
    products,
    warning: products.length === 0 ? `${source.roasterName} 원두 상품을 커머스 API에서 찾지 못했습니다.` : '',
  };
}

function normalizeSmartStoreCategoryItem(item, source, index) {
  const rawTitle = stripHtml(item.title);
  const title = cleanShoppingTitle(rawTitle, source.roasterName) || rawTitle;
  const rawOriginal = Number(item.originalPrice || 0);
  const price = normalizeSmartStorePrice(item.price, rawOriginal);
  const originalPrice = rawOriginal > price ? rawOriginal : undefined;
  const titleNotes = getTasteNotes(rawTitle);

  return {
    id: `${source.sourceId}-${String(item.id || item.productUrl || rawTitle).replace(/[^a-z0-9가-힣]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase()}`,
    roasterName: source.roasterName,
    productName: title,
    origin: '',
    process: '',
    roastLevel: '확인 필요',
    price,
    originalPrice,
    weight: parseWeight(rawTitle),
    score: Math.max(60, 88 - index),
    tastingNotes: sanitizeTastingNotes(titleNotes),
    productUrl: normalizeSmartStoreProductUrl(item.productUrl, source, item),
    storeUrl: getSmartStoreListUrl(source, item),
    imageUrl: item.imageUrl || '',
    isSoldOut: Boolean(item.isSoldOut),
    isNew: index < 2,
    lastCheckedAt: '방금',
    checkedMinutesAgo: index,
  };
}

function normalizeSmartStoreCategoryItems(sourceId, items) {
  const source = SMARTSTORE_SOURCES[sourceId];
  if (!source) {
    throw new Error(`지원하지 않는 스마트스토어입니다: ${sourceId}`);
  }

  return items
    .filter((item) => isCollectableSmartStoreProductTitle(stripHtml(item.title)))
    .map((item, index) => normalizeSmartStoreCategoryItem(item, source, index))
    .filter((product) => !isAmbiguousBulkOptionProduct(product))
    .filter((product) => Number(product.weight || 0) <= 1000);
}

async function searchNaverShopping(sourceId) {
  const source = SMARTSTORE_SOURCES[sourceId];
  if (!source) {
    throw new Error(`지원하지 않는 스마트스토어입니다: ${sourceId}`);
  }

  if (sourceId === 'coffeejg') return searchNaverCommerce(sourceId);
  throw new Error(NAVER_SHOPPING_API_RETIRED_MESSAGE);
}

async function testSmartStoreSearch() {
  const sourceIds = Object.keys(SMARTSTORE_SOURCES).filter((id) => SMARTSTORE_SOURCES[id].enabled !== false);
  const results = await Promise.all(sourceIds.map(async (sourceId) => {
    const source = SMARTSTORE_SOURCES[sourceId];
    if (sourceId !== 'coffeejg') {
      return {
        ok: true,
        sourceId,
        query: '스마트스토어 카테고리',
        total: 0,
        products: [],
        warning: `${source.roasterName}은 스마트스토어 카테고리 수집 경로를 사용합니다.`,
      };
    }

    try {
      return await searchNaverCommerce(sourceId);
    } catch (error) {
      return {
        ok: false,
        sourceId,
        query: '네이버 커머스 API 상품 목록',
        total: 0,
        products: [],
        warning: error instanceof Error ? error.message : String(error || ''),
      };
    }
  }));
  const productCount = results.reduce((sum, result) => sum + result.products.length, 0);
  const warnings = results.filter((result) => result.ok === false).map((result) => result.warning).filter(Boolean);

  return {
    ok: true,
    productCount,
    sources: results.map((result) => ({
      sourceId: result.sourceId,
      query: result.query,
      total: result.total,
      productCount: result.products.length,
      products: result.products.slice(0, 5).map((product) => ({
        productName: product.productName,
        tastingNotes: product.tastingNotes,
      })),
      warning: result.warning,
    })),
    message: warnings.length > 0
      ? `스마트스토어 수집 경로에서 원두 ${productCount}개를 확인했습니다. ${warnings.join(' / ')}`
      : `스마트스토어 수집 경로에서 원두 ${productCount}개를 확인했습니다.`,
  };
}

module.exports = {
  SMARTSTORE_SOURCES,
  _test: {
    cleanShoppingTitle,
    buildSmartStoreDetailImageUrlsScript,
    extractOcrTasteNotes,
    extractFlavorNotesAnywhere,
    getTasteNotes,
    isSuspiciousOptionOnlyPrice,
    isAmbiguousBulkOptionProduct,
    isCollectableSmartStoreTitle,
    isCollectableSmartStoreProductTitle,
    isSmartStoreGoodsTitle,
    compactTitleKeyWithoutShortCodes,
    normalizeSmartStoreCategoryItems,
    normalizeSmartStorePrice,
    parseWeight,
    normalizeTastingNotes,
    getOcrCacheDir,
    parseGeminiNoteList,
    GEMINI_EVIDENCE_PROMPT,
    parseGeminiEvidence,
    getOcrTasteNotes,
    normalizeOcrImageUrl,
    hasProcessingConflict,
    readOfficialMallImageText,
    shouldRunThumbnailOcr,
    mergeTastingNotes,
    extractNotesFromDetail,
    extractNotesFromPreloadedDetailText,
    countRecognizedTastingNotes,
    extractSmartStoreDetailImageUrls,
    buildSmartStoreDetailProbeScript,
    mergeNotesFromMatchedProducts,
    mergeNotesFromSearchResults,
    normalizeSmartStoreProductUrl,
    buildSmartStorePriceOptionsFromDetail,
    getSmartStorePriceOptionsStatus,
    applySmartStoreDetailInfo,
    getSmartStoreDetailCacheDir,
    smartStoreDetailCachePath,
    isSmartStoreDetailCacheUsable,
    readSmartStoreDetailCache,
    readCachedSmartStoreDetailImageUrls,
    hasUnseenSmartStoreDetailImages,
    hasFetchedSmartStoreDetailsToday,
    markSmartStoreDetailsFetchedToday,
    readSmartStoreImageOrder,
    recordSmartStoreImageVisit,
    orderSourcesByImageNeed,
    writeSmartStoreDetailCache,
    planSmartStoreDetailTargets,
    createNaverCommerceSignature,
    extractNaverCommerceChannelProducts,
    normalizeNaverCommerceProduct,
    isNaverCommerceSecret,
  },
  enrichProductsWithThumbnailOcr,
  buildSmartStoreDetailImageUrlsScript,
  buildSmartStoreDetailProbeScript,
  extractNotesFromDetail,
  extractNotesFromPreloadedDetailText,
  countRecognizedTastingNotes,
  mergeTastingNotes,
  buildSmartStorePriceOptionsFromDetail,
  getSmartStorePriceOptionsStatus,
  applySmartStoreDetailInfo,
  readSmartStoreDetailCache,
  SMARTSTORE_DETAIL_IMAGE_LIMIT,
  readCachedSmartStoreDetailImageUrls,
  hasUnseenSmartStoreDetailImages,
  hasFetchedSmartStoreDetailsToday,
  markSmartStoreDetailsFetchedToday,
  recordSmartStoreImageVisit,
  orderSourcesByImageNeed,
  writeSmartStoreDetailCache,
  planSmartStoreDetailTargets,
  mergeNotesFromMatchedProducts,
  mergeNotesFromSearchResults,
  loadLocalEnv,
  readOfficialMallImageText,
  readOcrTextFromImageUrl,
  normalizeSmartStoreCategoryItems,
  searchNaverCommerce,
  searchNaverShopping,
  testSmartStoreSearch,
};
