import { roasteries } from './roasteries.mjs';

export type ChannelType = 'officialMall' | 'selfHosted' | 'smartStore';
export type SourceStatus = 'ready' | 'planned' | 'paused';
export type AdapterKey = 'mockAdapter' | 'officialHtmlAdapter' | 'naverShoppingSearchAdapter';

export type RoasterySource = {
  id: string;
  roasterName: string;
  channelType: ChannelType;
  sourceUrl: string;
  adapterKey: AdapterKey;
  enabled: boolean;
  status: SourceStatus;
  productCount: number;
  lastCheckedAt: string;
  memo: string;
};

export const CHANNEL_LABEL: Record<ChannelType, string> = {
  officialMall: '공식몰',
  selfHosted: '자사몰',
  smartStore: '스마트스토어',
};

export const SOURCE_STATUS_LABEL: Record<SourceStatus, string> = {
  ready: '연동 가능',
  planned: '연동 예정',
  paused: '보류',
};

export const roasterySources: RoasterySource[] = Object.entries(roasteries).map(
  ([id, { roasterName, channelType, sourceUrl, memo }]) => ({
    id,
    roasterName,
    channelType: channelType as ChannelType,
    sourceUrl,
    adapterKey: channelType === 'smartStore' ? 'naverShoppingSearchAdapter' : 'officialHtmlAdapter',
    enabled: true,
    status: 'ready',
    productCount: 0,
    lastCheckedAt: '수동 확인 전',
    memo,
  }),
);
