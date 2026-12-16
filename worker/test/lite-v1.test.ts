import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker, {
  calculateNextBusinessDay1800,
  Env,
  mapLegacyStatus,
} from '../src/index';

describe('BizRadar Lite v1 合成資料驗收測試', () => {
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

  const authHeaders = (actor = 'Sam') => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${env.APP_TOKEN}`,
    'X-Actor-Name': encodeURIComponent(actor),
  });

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'lite-v1-test-db' },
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
      'suppressions',
      'survey_responses',
      'send_log',
      'email_events',
      'companies',
      'leads',
      'activities',
      'inquiries',
      'invite_tokens',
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
      COMPANY_ADDRESS: '臺北市信義區測試路1號',
      COMPANY_PHONE: '02-1234-5678',
      COMPANY_WEBSITE: 'https://workmateiia.com',
      DAILY_LIMIT: '20',
      D1_DAILY_WRITE_LIMIT: '80000',
      PWA_BASE_URL: 'https://sampeng0206-web.github.io/bizradar',
      ALLOWED_ORIGINS: 'http://localhost:5173,https://sampeng0206-web.github.io',
      GCIS_URL: 'https://example.com/{taxId}',
      RESEND_API_KEY: 're_test_key',
      APP_TOKEN: 'shared_sales_token_v1',
      LINK_SECRET: 'hmac_test_secret_v1',
      RESEND_WEBHOOK_SECRET: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    };
  });

  it('1. 重複匯入：依統編去重更新基本資料，絕不覆蓋既有的跟進狀態、備註與活動紀錄', async () => {
    // 第一次匯入
    const import1 = await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'job-1',
          fileName: '2026-10.csv',
          totalRows: 1,
          processedSoFar: 0,
          rows: [
            {
              taxId: '20828393',
              name: '沃客測試科技有限公司',
              companyType: '公司',
              city: '臺北市',
              address: '臺北市信義區舊地址1號',
              representative: '王小明',
              capital: 3000000,
              setupDate: '2026-10-15',
              score: 82,
            },
          ],
        }),
      }),
      env
    );
    expect(import1.status).toBe(200);

    // 業務加入跟進、改狀態為洽談中、寫備註與一筆電話活動
    await worker.fetch(
      new Request('https://worker.test/api/leads/20828393', {
        method: 'PATCH',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          status: '洽談中',
          notes: '已聯繫負責人，下週二簡報',
          nextStep: '寄送補助簡報',
          nextStepDate: '2026-12-20',
          ownerName: 'Sam',
        }),
      }),
      env
    );

    await worker.fetch(
      new Request('https://worker.test/api/leads/20828393/activities', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          type: '電話',
          content: '首次電訪順利，對 A1 補助有興趣',
        }),
      }),
      env
    );

    // 第二次重複匯入（地址更新）
    const import2 = await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'job-2',
          fileName: '2026-11.csv',
          totalRows: 1,
          processedSoFar: 0,
          rows: [
            {
              taxId: '20828393',
              name: '沃客測試科技有限公司',
              companyType: '公司',
              city: '臺北市',
              address: '臺北市信義區新地址99號',
              representative: '王小明',
              capital: 5000000,
              setupDate: '2026-10-15',
              score: 85,
            },
          ],
        }),
      }),
      env
    );
    expect(import2.status).toBe(200);

    // 驗證公司基本資料已更新、僅一筆，且跟進紀錄完好無損
    const detailResp = await worker.fetch(
      new Request('https://worker.test/api/leads/20828393', {
        headers: authHeaders('Sam'),
      }),
      env
    );
    const detail = (await detailResp.json()) as {
      company: { address: string; capital: number };
      lead: { status: string; notes: string; ownerName: string };
      activities: Array<{ type: string; content: string }>;
    };

    expect(detail.company.address).toBe('臺北市信義區新地址99號');
    expect(detail.company.capital).toBe(5000000);
    expect(detail.lead.status).toBe('洽談中');
    expect(detail.lead.notes).toBe('已聯繫負責人，下週二簡報');
    expect(detail.lead.ownerName).toBe('Sam');
    expect(detail.activities).toHaveLength(1);
    expect(detail.activities[0].type).toBe('電話');
  });

  it('2. 拒收後重新匯入：點擊不要再聯絡我或改狀態為拒收後，重新匯入仍永久排除於名單與邀請函', async () => {
    // 匯入企業並產生邀請函 token
    await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'j-optout',
          fileName: '2026-11.csv',
          totalRows: 1,
          processedSoFar: 0,
          rows: [
            {
              taxId: '12345678',
              name: '不要聯絡股份有限公司',
              companyType: '公司',
              city: '新北市',
              address: '新北市板橋區中山路1號',
              representative: '陳大明',
              capital: 1000000,
              setupDate: '2026-11-01',
              score: 75,
            },
          ],
        }),
      }),
      env
    );

    const tokenResp = await worker.fetch(
      new Request('https://worker.test/api/invitations/tokens', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({ taxIds: ['12345678'], channel: 'letter' }),
      }),
      env
    );
    const tokenJson = (await tokenResp.json()) as {
      tokens: Record<string, { token: string }>;
    };
    const token = tokenJson.tokens['12345678'].token;

    // 客戶在公開問卷點「不要再聯絡我」（免登入）
    const optOutResp = await worker.fetch(
      new Request(`https://worker.test/api/public/opt-out/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env
    );
    expect(optOutResp.status).toBe(200);

    // 重新匯入同一家企業
    await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'j-reimport',
          fileName: '2026-12.csv',
          totalRows: 1,
          processedSoFar: 0,
          rows: [
            {
              taxId: '12345678',
              name: '不要聯絡股份有限公司',
              companyType: '公司',
              city: '新北市',
              address: '新北市板橋區中山路1號',
              representative: '陳大明',
              capital: 1000000,
              setupDate: '2026-11-01',
              score: 75,
            },
          ],
        }),
      }),
      env
    );

    // 名單查詢必須自動排除
    const listResp = await worker.fetch(
      new Request('https://worker.test/api/companies', {
        headers: authHeaders('Sam'),
      }),
      env
    );
    const listJson = (await listResp.json()) as { items: Array<{ taxId: string }> };
    expect(listJson.items.some((i) => i.taxId === '12345678')).toBe(false);

    // 再次產生邀請函必須自動排除
    const tokenResp2 = await worker.fetch(
      new Request('https://worker.test/api/invitations/tokens', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({ taxIds: ['12345678'], channel: 'letter' }),
      }),
      env
    );
    const tokenJson2 = (await tokenResp2.json()) as {
      tokens: Record<string, unknown>;
      excludedTaxIds: string[];
    };
    expect(tokenJson2.excludedTaxIds).toContain('12345678');
    expect(tokenJson2.tokens['12345678']).toBeUndefined();
  });

  it('3. 公開問卷免登入寫入一筆（不洩漏他筆資料）、兩人同時認領僅一人成功、僅同意本次回覆不轉持續行銷', async () => {
    await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'j-claim',
          fileName: '2026-11.csv',
          totalRows: 1,
          processedSoFar: 0,
          rows: [
            {
              taxId: '88887777',
              name: '搶單測試有限公司',
              companyType: '公司',
              city: '臺中市',
              address: '臺中市西屯區台灣大道1號',
              representative: '林小華',
              capital: 2000000,
              setupDate: '2026-11-10',
              score: 80,
            },
          ],
        }),
      }),
      env
    );

    const tokenResp = await worker.fetch(
      new Request('https://worker.test/api/invitations/tokens', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({ taxIds: ['88887777'], channel: 'letter' }),
      }),
      env
    );
    const { tokens } = (await tokenResp.json()) as {
      tokens: Record<string, { token: string }>;
    };
    const token = tokens['88887777'].token;

    // 免登入驗證 token：不可回傳任何公司名稱或統編
    const checkResp = await worker.fetch(
      new Request(`https://worker.test/api/public/q/${token}`),
      env
    );
    expect(checkResp.status).toBe(200);
    const checkText = await checkResp.text();
    expect(checkText).not.toContain('搶單測試');
    expect(checkText).not.toContain('88887777');

    // 提交問卷（只勾選同意本次回覆，未勾選同意後續聯繫）
    const submitResp = await worker.fetch(
      new Request(`https://worker.test/api/public/q/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestedServices: ['找錢（貸款／補助／募資）'],
          timeline: '近期（1個月內）',
          replyMethod: '電話',
          contactInfo: '林小姐 0911-222-333',
          companyName: '搶單測試有限公司',
          consentThisReply: true,
          consentFollowup: false,
        }),
      }),
      env
    );
    expect(submitResp.status).toBe(200);

    // 同一 token 不可重複寫入第二筆
    const dupResp = await worker.fetch(
      new Request(`https://worker.test/api/public/q/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestedServices: ['App創業陪跑'] }),
      }),
      env
    );
    expect(dupResp.status).toBe(409);

    // 查待回覆清單取得 inquiry id
    const inqResp = await worker.fetch(
      new Request('https://worker.test/api/inquiries?status=pending', {
        headers: authHeaders('Sam'),
      }),
      env
    );
    const inqJson = (await inqResp.json()) as {
      items: Array<{ id: number; consentThisReply: boolean; consentFollowup: boolean }>;
    };
    expect(inqJson.items).toHaveLength(1);
    const inquiryId = inqJson.items[0].id;
    expect(inqJson.items[0].consentThisReply).toBe(true);
    expect(inqJson.items[0].consentFollowup).toBe(false);

    // 兩人同時按「我來回」認領
    const [claimA, claimB] = await Promise.all([
      worker.fetch(
        new Request(`https://worker.test/api/inquiries/${inquiryId}/claim`, {
          method: 'POST',
          headers: authHeaders('Sam'),
          body: JSON.stringify({ salesRep: 'Sam' }),
        }),
        env
      ),
      worker.fetch(
        new Request(`https://worker.test/api/inquiries/${inquiryId}/claim`, {
          method: 'POST',
          headers: authHeaders('業務A'),
          body: JSON.stringify({ salesRep: '業務A' }),
        }),
        env
      ),
    ]);

    const statuses = [claimA.status, claimB.status].sort();
    expect(statuses).toEqual([200, 409]);

    // 登記已回覆後，確認不可自動轉為持續行銷（allowOngoingMarketing = false）
    const replyResp = await worker.fetch(
      new Request(`https://worker.test/api/inquiries/${inquiryId}/reply`, {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({ note: '已電訪回覆貸款資格' }),
      }),
      env
    );
    const replyJson = (await replyResp.json()) as {
      ok: boolean;
      allowOngoingMarketing: boolean;
    };
    expect(replyJson.ok).toBe(true);
    expect(replyJson.allowOngoingMarketing).toBe(false);

    const leadCheck = await db
      .prepare('SELECT marketing_consent FROM leads WHERE tax_id = ?')
      .bind('88887777')
      .first<{ marketing_consent: number }>();
    expect(leadCheck?.marketing_consent).toBe(0);
  });

  it('4. 下一個工作日 18:00 計算與今日待辦逾期標紅', async () => {
    // 週三台灣 10:00 (2026-12-16T02:00:00Z) -> 週四台灣 18:00 (2026-12-17T10:00:00.000Z)
    expect(calculateNextBusinessDay1800('2026-12-16T02:00:00.000Z')).toBe(
      '2026-12-17T10:00:00.000Z'
    );
    // 週五台灣 15:00 (2026-12-18T07:00:00Z) -> 下週一台灣 18:00 (2026-12-21T10:00:00.000Z)
    expect(calculateNextBusinessDay1800('2026-12-18T07:00:00.000Z')).toBe(
      '2026-12-21T10:00:00.000Z'
    );
    // 週六台灣 11:00 (2026-12-19T03:00:00Z) -> 下週一台灣 18:00 (2026-12-21T10:00:00.000Z)
    expect(calculateNextBusinessDay1800('2026-12-19T03:00:00.000Z')).toBe(
      '2026-12-21T10:00:00.000Z'
    );

    // 塞入一筆已逾期 lead 與一筆已逾期 inquiry
    await db
      .prepare(
        "INSERT INTO companies (tax_id, name, company_type, city, address, representative, capital, setup_date, setup_month, score) VALUES ('99990001', '逾期測試企業', '公司', '臺北市', '臺北市大安區1號', '張三', 1000000, '2026-11-01', '2026-11', 88)"
      )
      .run();
    await db
      .prepare(
        "INSERT INTO leads (tax_id, status, next_step, next_step_date, owner_name, created_at, updated_at) VALUES ('99990001', '洽談中', '回撥報價', '2020-01-01', 'Sam', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')"
      )
      .run();
    await db
      .prepare(
        "INSERT INTO inquiries (token, tax_id, company_name, requested_services, timeline, reply_method, contact_info, consent_this_reply, consent_followup, opted_out, submitted_at, due_at) VALUES ('tok_overdue', '99990001', '逾期測試企業', '[\"找錢\"]', '近期', '電話', '0900-000-000', 1, 0, 0, '2020-01-01T00:00:00Z', '2020-01-02T10:00:00Z')"
      )
      .run();

    const todosResp = await worker.fetch(
      new Request('https://worker.test/api/todos/today', {
        headers: authHeaders('Sam'),
      }),
      env
    );
    const todos = (await todosResp.json()) as {
      dueLeads: Array<{ taxId: string; isOverdue: boolean }>;
      pendingInquiries: Array<{ taxId: string; isOverdue: boolean }>;
    };

    expect(todos.dueLeads[0].taxId).toBe('99990001');
    expect(todos.dueLeads[0].isOverdue).toBe(true);
    expect(todos.pendingInquiries[0].taxId).toBe('99990001');
    expect(todos.pendingInquiries[0].isOverdue).toBe(true);
  });

  it('5. D1 每日寫入額度用完回傳中文提示並寫入續傳點，以及舊 14 狀態自動對應 7 狀態', async () => {
    expect(mapLegacyStatus('新線索')).toBe('新名單');
    expect(mapLegacyStatus('待查核')).toBe('待查證');
    expect(mapLegacyStatus('已寄Email')).toBe('已聯絡');
    expect(mapLegacyStatus('有興趣')).toBe('洽談中');
    expect(mapLegacyStatus('成交')).toBe('已成交');
    expect(mapLegacyStatus('未成交')).toBe('暫無需求');
    expect(mapLegacyStatus('拒絕')).toBe('拒收');
    expect(mapLegacyStatus('未知神秘狀態')).toBe('待查證');

    // 模擬 D1 每日上限只剩 5 筆，嘗試匯入 10 筆
    env.D1_DAILY_WRITE_LIMIT = '5';
    const rows = Array.from({ length: 10 }, (_, idx) => ({
      taxId: String(30000000 + idx),
      name: `額度測試公司${idx}`,
      companyType: '公司',
      city: '臺北市',
      address: '臺北市中山區1號',
      representative: '測試員',
      capital: 500000,
      setupDate: '2026-11-01',
      score: 60,
    }));

    const resp = await worker.fetch(
      new Request('https://worker.test/api/import/companies', {
        method: 'POST',
        headers: authHeaders('Sam'),
        body: JSON.stringify({
          jobId: 'job-quota-test',
          fileName: 'big.csv',
          totalRows: 10,
          processedSoFar: 0,
          rows,
        }),
      }),
      env
    );
    expect(resp.status).toBe(429);
    const json = (await resp.json()) as { code: string; error: string };
    expect(json.code).toBe('D1_DAILY_QUOTA_EXCEEDED');
    expect(json.error).toContain('今日資料庫額度已用完，明天 08:00 後恢復');

    const cp = await db
      .prepare('SELECT status FROM import_checkpoints WHERE job_id = ?')
      .bind('job-quota-test')
      .first<{ status: string }>();
    expect(cp?.status).toBe('paused_quota');
  });
});
