import type { Cafe24SourceConfig } from './cafe24OfficialAdapter';
import { officialMallInfo } from '../../data/roasteries.mjs';

function productInfo(sourceId: string) {
  const info = officialMallInfo(sourceId);
  return { sourceId, ...info, origin: new URL(info.sourceUrl).origin };
}

export const OFFICIAL_MALL_CONFIGS: Record<string, Cafe24SourceConfig> = {
  fritz: {
    ...productInfo('fritz'),
    defaultWeight: 200,
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    blockedWords: ['드립백', '티백', '캡슐', '콜드브루', '선물', '쇼핑백', '수첩', '굿즈', '꿀꺽꿀꺽', '샷글라스', '퀵커피'],
  },
  namusairo: {
    ...productInfo('namusairo'),
    defaultWeight: 200,
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    blockedWords: ['드립백', '파우치'],
  },
  coffeelibre: {
    ...productInfo('coffeelibre'),
    defaultWeight: 200,
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    // 리브레는 배치마다 상품을 재등록해 상품번호가 며칠 만에 죽는다 → 딥링크 대신 상품명 검색 링크 사용.
    linkByNameSearch: true,
    blockedWords: ['생두'],
  },
  werk: {
    ...productInfo('werk'),
    defaultWeight: 200,
    verifyStockFromDetail: true,
    beanWords: ['럭키 베이비'],
    blockedWords: ['도매전용', '도매', '캡슐', '콜드브루', '인스턴트', '드립백', '기프트'],
  },
  deepbluelake: {
    ...productInfo('deepbluelake'),
    defaultWeight: 200,
    verifyStockFromDetail: true,
    beanWords: ['블랜딩', '블렌딩', 'single origin'],
    blockedWords: ['드립백', '파우더', '유리컵', '컵'],
  },
  hellcafe: {
    ...productInfo('hellcafe'),
    defaultWeight: 200,
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    blockedWords: ['드립백', '콜드브루', '캡슐', '원액', '선물', '세트', '머그', '잔', '컵', '티셔츠', '굿즈'],
  },
  cafedoan: {
    ...productInfo('cafedoan'),
    defaultWeight: 0,
    parser: 'imweb',
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    blockedWords: ['생두', '구독', '샘플러'],
  },
  centercoffee: {
    ...productInfo('centercoffee'),
    defaultWeight: 200,
    parser: 'imweb',
    beanWords: ['블렌드', 'blend', 'geisha'],
    blockedWords: ['콜드브루', '드립백', '인스턴트', '캡슐', '스틱', '액상', '선물세트', '머그', '컵', '텀블러'],
  },
  coffee502: {
    ...productInfo('coffee502'),
    defaultWeight: 200,
    trustCategoryAsBean: true,
    verifyStockFromDetail: true,
    blockedWords: ['드립백', '브루백', '캡슐', '콜드브루', '선물', '굿즈', '머그', '컵', '텀블러', '쇼핑백'],
  },
};
