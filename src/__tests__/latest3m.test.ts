import { describe, expect, it } from 'vitest';
import { autoMapHeaders, parseCsvTextWithMapping } from '../lib/csvParser';

describe('商業清冊「商業所在地」欄名自動對應測試', () => {
  it('可正確自動對應經濟部 6668 商業設立登記清冊表頭（含商業所在地）', () => {
    const headers = [
      '序號',
      '縣市名稱',
      '統一編號',
      '商業名稱',
      '商業所在地',
      '資本額',
      '組織型態',
      '負責人',
      '設立日期',
      '核准文號',
    ];
    const { mapping, missingRequired } = autoMapHeaders(headers);

    expect(missingRequired).toEqual([]);
    expect(mapping.taxId).toBe('統一編號');
    expect(mapping.name).toBe('商業名稱');
    expect(mapping.address).toBe('商業所在地');
    expect(mapping.setupDate).toBe('設立日期');
    expect(mapping.representative).toBe('負責人');
    expect(mapping.capital).toBe('資本額');
    expect(mapping.orgType).toBe('組織型態');

    const csvText = `序號,縣市名稱,統一編號,商業名稱,商業所在地,資本額,組織型態,負責人,設立日期,核准文號
1,臺北市,00571644,峰源商行,臺北市士林區延平北路6段43號1樓,200000,獨資,李昇峰,1151001,1154113813`;
    const parsed = parseCsvTextWithMapping({
      csvText,
      fileName: 'business_6668_2026-10.csv',
      mapping,
      referenceDate: '2026-12-17',
    });

    expect(parsed.errors).toHaveLength(0);
    const lead = parsed.leadsMap.get('00571644');
    expect(lead).toBeDefined();
    expect(lead?.city).toBe('臺北市');
    expect(lead?.address).toBe('臺北市士林區延平北路6段43號1樓');
    expect(lead?.setupDate).toBe('2026-10-01');
  });
});
