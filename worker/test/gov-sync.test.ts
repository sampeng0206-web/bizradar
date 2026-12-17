import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker, { Env } from '../src/index';
import { extractYmKey, runGovSyncTick } from '../src/govSync';

describe('最新三個月預設篩選、78,000 安全額度與 Cron 自動同步測試', () => {
  let mf: Miniflare;
  let db: D1Database;
  let env: Env;

  const sql1 = fs.readFileSync(
    path.resolve(__dirname, '../migrations/0001_init.sql'),
    'utf-8'
  );
  const sql2 = fs.readFileSync(
    path.resolve(__dirname, '../migrations/0002_lite_v1.sql'),
    'utf-8'
  );

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${env.APP_TOKEN}`,
    'X-Actor-Name': 'Sam',
  });

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'gov-sync-test-db' },
    });
    db = await mf.getD1Database('DB');

    const clean = (s: string) =>
      s
        .split('\n')
        .map((line) => line.replace(/--.*$/, ''))
        .join('\n');

    const stmts = `${clean(sql1)};\n${clean(sql2)}`
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of stmts) {
      await db.prepare(stmt).run();
    }
  });

  afterAll(async () => {
    if (mf) await mf.dispose();
  });

  beforeEach(async () => {
    const tables = [
      'companies',
      'leads',
      'activities',
      'suppressions',
      'customers',
      'app_config',
      'd1_daily_usage',
      'import_checkpoints',
    ];
    for (const t of tables) {
      await db.prepare(`DELETE FROM ${t}`).run();
    }

    env = {
      DB: db,
      FROM_EMAIL: '沃客買 <hello@mail.workmateiia.com>',
      REPLY_TO: 'sampeng0206@gmail.com',
      COMPANY_NAME: '沃客買創業投資股份有限公司',
      COMPANY_ADDRESS: '221新北市汐止區新台五路一段99號19樓之10',
      COMPANY_PHONE: '02-2697-1176',
      COMPANY_WEBSITE: 'https://workmateiia.com',
      DAILY_LIMIT: '20',
      D1_DAILY_WRITE_LIMIT: '78000',
      PWA_BASE_URL: 'https://sampeng0206-web.github.io/bizradar',
      ALLOWED_ORIGINS: 'http://localhost:5173,https://sampeng0206-web.github.io',
      GCIS_URL: 'https://example.com/{taxId}',
      RESEND_API_KEY: 'test_api_key',
      APP_TOKEN: 'shared_sales_token_v1',
      LINK_SECRET: 'hmac_test_secret_v1',
      RESEND_WEBHOOK_SECRET: 'test_webhook_secret',
    };
  });

  it('extractYmKey 可正確解析 10/11/12 月，不會誤判為 01 月', () => {
    expect(extractYmKey('2026年10月')).toBe('2026-10');
    expect(extractYmKey('2026年11月')).toBe('2026-11');
    expect(extractYmKey('2026年12月')).toBe('2026-12');
    expect(extractYmKey('115年10月')).toBe('2026-10');
    expect(extractYmKey('115年9月')).toBe('2026-09');
  });

  it('GET /api/companies 預設僅顯示最新三個月，不刪除舊月份資料，setupMonth=all 仍可查全部', async () => {
    const samples = [
      ['10000007', '七月舊公司', '2026-07-15', '2026-07', 90],
      ['10000008', '八月公司', '2026-08-15', '2026-08', 70],
      ['10000009', '九月公司', '2026-09-15', '2026-09', 75],
      ['10000010', '十月新公司', '2026-10-15', '2026-10', 80],
    ];
    for (const [taxId, name, setupDate, setupMonth, score] of samples) {
      await db
        .prepare(
          "INSERT INTO companies (tax_id, name, company_type, city, address, representative, capital, setup_date, setup_month, score) VALUES (?, ?, '公司', '臺北市', '臺北市信義區1號', '測試', 1000000, ?, ?, ?)"
        )
        .bind(taxId, name, setupDate, setupMonth, score)
        .run();
    }

    // 預設（不帶 setupMonth）只回傳最新三個月 2026-08, 2026-09, 2026-10
    const resDefault = await worker.fetch(
      new Request('https://worker.test/api/companies', { headers: authHeaders() }),
      env
    );
    const jsonDefault = (await resDefault.json()) as {
      total: number;
      items: Array<{ taxId: string }>;
      latestThreeMonths: string[];
      availableMonths: string[];
    };
    expect(jsonDefault.latestThreeMonths).toEqual(['2026-10', '2026-09', '2026-08']);
    expect(jsonDefault.availableMonths).toEqual(['2026-10', '2026-09', '2026-08', '2026-07']);
    expect(jsonDefault.total).toBe(3);
    expect(jsonDefault.items.map((i) => i.taxId)).toEqual(['10000010', '10000009', '10000008']);

    // setupMonth=all 仍可查到未刪除的 2026-07 資料
    const resAll = await worker.fetch(
      new Request('https://worker.test/api/companies?setupMonth=all', {
        headers: authHeaders(),
      }),
      env
    );
    const jsonAll = (await resAll.json()) as { total: number };
    expect(jsonAll.total).toBe(4);
  });

  it('runGovSyncTick 優先同步政府最新月份（6047+6668），再續傳待補分片並清理暫存鍵', async () => {
    // 預先排入一個 2026-08 待補分片
    await db
      .prepare("INSERT INTO app_config (key, value) VALUES ('pending_3m_chunk_01', ?)")
      .bind(
        JSON.stringify([
          ['20260801', '八月續傳科技股份有限公司', '公司', '臺北市', '臺北市大安區1號', '王大明', 1000000, '2026-08-05', 65],
        ])
      )
      .run();
    await db
      .prepare("INSERT INTO app_config (key, value) VALUES ('govSyncState', ?)")
      .bind(
        JSON.stringify({
          lastCheckedDate: '',
          lastCheckedAt: '',
          latestPublishedYm: '2026-10',
          datasets: {},
          queuedBackfill: {
            label: '2026-08 剩餘待補名單',
            month: '2026-08',
            chunkKeys: ['pending_3m_chunk_01'],
            chunkOffset: 0,
            totalRows: 1,
            processedRows: 0,
            status: 'paused_quota',
            updatedAt: '2026-12-17T00:00:00Z',
          },
        })
      )
      .run();

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/dataset/6047')) {
        return new Response(
          JSON.stringify({
            result: {
              distribution: [
                {
                  resourceFormat: 'CSV',
                  resourceDescription: '2026年10月',
                  resourceDownloadUrl: 'https://mock.gcis/6047.csv',
                },
              ],
            },
          })
        );
      }
      if (url.includes('/dataset/6668')) {
        return new Response(
          JSON.stringify({
            result: {
              distribution: [
                {
                  resourceFormat: 'CSV',
                  resourceDescription: '2026年10月',
                  resourceDownloadUrl: 'https://mock.gcis/6668.csv',
                },
              ],
            },
          })
        );
      }
      if (url.includes('6047.csv')) {
        return new Response(
          `"序號","統一編號","公司名稱","公司所在地","代表人","資本額","核准設立日期"\n"1","20261001","十月測試科技有限公司","臺北市信義區松仁路1號","陳小美","2000000","1151010"`
        );
      }
      if (url.includes('6668.csv')) {
        return new Response(
          `"序號","縣市名稱","統一編號","商業名稱","商業所在地","資本額","組織型態","負責人","設立日期","核准文號"\n"1","臺北市","20261002","十月咖啡工作室","臺北市中山區南京東路1號","100000","獨資","林小明","1151012","1150001"`
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const now = new Date('2026-12-18T00:05:00.000Z');
    // Tick 1: 同步 6047 (2026-10)
    const t1 = await runGovSyncTick({
      db,
      configuredWriteLimit: '78000',
      now,
      fetchImpl: mockFetch,
    });
    expect(t1.action).toBe('synced_gov');
    expect(t1.processedInTick).toBe(1);
    expect(t1.hasMoreWork).toBe(true);

    // Tick 2: 同步 6668 (2026-10)
    const t2 = await runGovSyncTick({
      db,
      configuredWriteLimit: '78000',
      now,
      fetchImpl: mockFetch,
    });
    expect(t2.action).toBe('synced_gov');
    expect(t2.processedInTick).toBe(1);
    expect(t2.hasMoreWork).toBe(true);

    // Tick 3: 最新月份完成後，續傳 2026-08 分片並刪除暫存鍵
    const t3 = await runGovSyncTick({
      db,
      configuredWriteLimit: '78000',
      now,
      fetchImpl: mockFetch,
    });
    expect(t3.action).toBe('synced_backfill');
    expect(t3.processedInTick).toBe(1);
    expect(t3.hasMoreWork).toBe(false);

    // Tick 4: 全部完成 -> 快速 noop
    const t4 = await runGovSyncTick({
      db,
      configuredWriteLimit: '78000',
      now,
      fetchImpl: mockFetch,
    });
    expect(t4.action).toBe('noop');

    const cnt = await db
      .prepare('SELECT COUNT(*) AS c FROM companies')
      .first<{ c: number }>();
    expect(cnt?.c).toBe(3);

    const chunkLeft = await db
      .prepare("SELECT value FROM app_config WHERE key = 'pending_3m_chunk_01'")
      .first();
    expect(chunkLeft).toBeNull();
  });
});
