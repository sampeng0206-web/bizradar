import { Webhook } from 'svix';
import {
  COMPANIES_WRITES_PER_ROW,
  D1_QUOTA_ERROR_MESSAGE,
  getD1QuotaStatus,
  isD1QuotaError,
  recordD1Writes,
} from './d1Quota';
import { getGovSyncState, runGovSyncTick } from './govSync';
import {
  ACTIVITY_TYPES,
  BUSINESS_CENTER_THRESHOLD,
  calculateNextBusinessDay1800,
  escapeHtml,
  extractEmailFromText,
  generateTaxIdSignature,
  getTaiwanTodayDateString,
  getTaiwanTodayStartIso,
  LEAD_STATUSES,
  mapLegacyStatus,
  randomToken,
  safeJsonParse,
  timingSafeEqualStrings,
  verifyTaxIdSignature,
} from './utils';

export {
  calculateNextBusinessDay1800,
  generateTaxIdSignature,
  getTaiwanTodayDateString,
  getTaiwanTodayStartIso,
  mapLegacyStatus,
  timingSafeEqualStrings,
  verifyTaxIdSignature,
};

export interface Env {
  DB: D1Database;
  FROM_EMAIL: string;
  REPLY_TO: string;
  COMPANY_NAME: string;
  COMPANY_ADDRESS: string;
  COMPANY_PHONE: string;
  COMPANY_WEBSITE: string;
  DAILY_LIMIT: string;
  D1_DAILY_WRITE_LIMIT?: string;
  PWA_BASE_URL?: string;
  ALLOWED_ORIGINS: string;
  GCIS_URL: string;
  RESEND_API_KEY: string;
  APP_TOKEN: string;
  LINK_SECRET: string;
  RESEND_WEBHOOK_SECRET: string;
}

const DEFAULT_SALES_REPS = ['Sam', '業務A', '業務B'];
const MISSING_COMPANY_CONTACT_ERROR = '請先到設定頁填寫公司地址與電話';

function isBlankOrPlaceholder(value?: unknown): boolean {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return !trimmed || /^[＿_]+$/.test(trimmed);
}

interface EffectiveCompanyContact {
  companyName: string;
  companyAddress: string;
  companyPhone: string;
  companyWebsite: string;
}

function resolveEffectiveCompanyContact(
  env: Env,
  savedSharedSettings?: Record<string, unknown>
): EffectiveCompanyContact {
  const hasSaved =
    savedSharedSettings && typeof savedSharedSettings === 'object';
  const pick = (key: string, envFallback?: string): string => {
    if (hasSaved && Object.prototype.hasOwnProperty.call(savedSharedSettings, key)) {
      const val = savedSharedSettings[key];
      return typeof val === 'string' ? val.trim() : '';
    }
    return (envFallback || '').trim();
  };

  return {
    companyName: pick('companyName', env.COMPANY_NAME || '沃客買創業投資股份有限公司'),
    companyAddress: pick('companyAddress', env.COMPANY_ADDRESS),
    companyPhone: pick('companyPhone', env.COMPANY_PHONE),
    companyWebsite: pick('companyWebsite', env.COMPANY_WEBSITE || 'https://workmateiia.com'),
  };
}

function isCompanyContactComplete(contact: EffectiveCompanyContact): boolean {
  return (
    !isBlankOrPlaceholder(contact.companyName) &&
    !isBlankOrPlaceholder(contact.companyAddress) &&
    !isBlankOrPlaceholder(contact.companyPhone)
  );
}

function renderCompanyFooterHtml(contact: {
  companyName: string;
  companyAddress: string;
  companyPhone: string;
}): string {
  return `<div style="margin-top:20px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;line-height:1.6;">
      <div>${escapeHtml(contact.companyName)}</div>
      <div>地址：${escapeHtml(contact.companyAddress)}</div>
      <div>電話：${escapeHtml(contact.companyPhone)}</div>
    </div>`;
}

function getCorsHeaders(
  request: Request,
  env: Env
): { allowed: boolean; headers: Record<string, string> } {
  const origin = request.headers.get('Origin') || '';
  const allowedList = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!origin) {
    return {
      allowed: true,
      headers: { Vary: 'Origin' },
    };
  }

  if (allowedList.includes(origin)) {
    return {
      allowed: true,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Actor-Name',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      },
    };
  }

  return { allowed: false, headers: { Vary: 'Origin' } };
}

function jsonResponse(
  body: unknown,
  status = 200,
  corsHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function checkBearerAuth(request: Request, env: Env): Promise<boolean> {
  if (!env.APP_TOKEN) return false;
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  if (!token) return false;
  return timingSafeEqualStrings(token, env.APP_TOKEN);
}

function getActorName(request: Request, fallback = ''): string {
  const raw = request.headers.get('X-Actor-Name') || '';
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw).trim() || fallback;
  } catch {
    return raw.trim() || fallback;
  }
}

async function getConfigJson<T>(
  db: D1Database,
  key: string,
  fallback: T
): Promise<T> {
  const row = await db
    .prepare('SELECT value FROM app_config WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return safeJsonParse<T>(row?.value, fallback);
}

async function addTaxIdToSuppressions(
  db: D1Database,
  taxId: string,
  reason: string,
  source: string,
  nowIso: string,
  extraEmail?: string
): Promise<number> {
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        'INSERT OR REPLACE INTO suppressions (key, type, reason, source, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(taxId, 'taxId', reason, source, nowIso),
    db
      .prepare(
        "UPDATE leads SET status = '拒收', marketing_consent = 0, updated_at = ? WHERE tax_id = ?"
      )
      .bind(nowIso, taxId),
  ];

  const emailsToSuppress = new Set<string>();
  if (extraEmail && extraEmail.trim()) {
    emailsToSuppress.add(extraEmail.trim().toLowerCase());
  }

  const [leadRow, sentRows] = await Promise.all([
    db
      .prepare('SELECT email FROM leads WHERE tax_id = ? LIMIT 1')
      .bind(taxId)
      .first<{ email: string }>(),
    db
      .prepare('SELECT DISTINCT to_email FROM send_log WHERE tax_id = ?')
      .bind(taxId)
      .all<{ to_email: string }>(),
  ]);

  if (leadRow?.email?.trim()) {
    emailsToSuppress.add(leadRow.email.trim().toLowerCase());
  }
  for (const r of sentRows.results || []) {
    if (r.to_email?.trim()) {
      emailsToSuppress.add(r.to_email.trim().toLowerCase());
    }
  }

  for (const em of emailsToSuppress) {
    statements.push(
      db
        .prepare(
          'INSERT OR REPLACE INTO suppressions (key, type, reason, source, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .bind(em, 'email', `${reason}（連帶信箱）`, source, nowIso)
    );
  }

  await db.batch(statements);
  await recordD1Writes(db, statements.length);
  return statements.length;
}

function renderSurveyHtml(params: {
  actionUrl: string;
  optOutUrl: string;
  companyName: string;
  companyAddress: string;
  companyPhone: string;
}): string {
  const { actionUrl, optOutUrl, companyName, companyAddress, companyPhone } = params;
  return `<!doctype html>
<html lang="zh-Hant-TW">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>新設企業需求問卷｜沃客買</title>
  <style>
    body { font-family: 'Microsoft JhengHei', system-ui, sans-serif; background: #f4f6f9; color: #1e293b; margin: 0; padding: 16px; line-height: 1.6; }
    .container { max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #dce1e7; border-radius: 12px; padding: 22px 18px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
    h1 { font-size: 20px; color: #1e3a5f; margin: 0 0 8px; }
    .q-group { margin-bottom: 18px; padding-bottom: 14px; border-bottom: 1px solid #eef2f6; }
    .q-title { font-weight: 700; font-size: 15px; margin-bottom: 8px; display: block; color: #1e3a5f; }
    .opt-label { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 10px; font-size: 15px; cursor: pointer; }
    .opt-label input { margin-top: 4px; width: 18px; height: 18px; flex-shrink: 0; }
    input[type="text"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 15px; box-sizing: border-box; margin-top: 4px; }
    .consent-box { background: #f8fafc; border: 1px solid #cbd5e1; padding: 12px; border-radius: 8px; margin-bottom: 12px; }
    .btn-submit { width: 100%; background: #1e3a5f; color: #fff; border: none; padding: 14px; font-size: 16px; font-weight: 700; border-radius: 8px; cursor: pointer; }
    .btn-optout { width: 100%; background: #fff; color: #b91c1c; border: 1px solid #fca5a5; padding: 12px; font-size: 14px; font-weight: 700; border-radius: 8px; cursor: pointer; margin-top: 12px; }
    .notice { font-size: 12px; color: #64748b; margin-top: 18px; border-top: 1px solid #e2e8f0; padding-top: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>新創資源與營運支援需求問卷</h1>
    <p style="font-size:14px;color:#475569;margin-top:0;">花 1 分鐘勾選貴公司近期想了解的資源，我們的顧問會依您的偏好回覆。</p>
    <form method="POST" action="${escapeHtml(actionUrl)}">
      <div class="q-group">
        <span class="q-title">1. 目前最需要的協助（可複選）</span>
        <label class="opt-label"><input type="checkbox" name="needs" value="找錢（貸款／補助／募資）"><span>找錢（貸款／補助／募資）</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="公司登記地址／商務空間"><span>公司登記地址／商務空間</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="會計記帳與稅務諮詢"><span>會計記帳與稅務諮詢（由合格專業人員提供）</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="一般法律議題諮詢"><span>一般法律議題諮詢及專業轉介</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="App創業陪跑"><span>App創業陪跑</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="線上課程製作與上架"><span>線上課程製作與上架</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="品牌／媒體行銷"><span>品牌／媒體行銷</span></label>
        <label class="opt-label"><input type="checkbox" name="needs" value="暫無需求"><span>暫無需求</span></label>
      </div>

      <div class="q-group">
        <span class="q-title">2. 希望何時了解</span>
        <label class="opt-label"><input type="radio" name="timing" value="近期（1個月內）"><span>近期（1個月內）</span></label>
        <label class="opt-label"><input type="radio" name="timing" value="1–3個月"><span>1–3個月</span></label>
        <label class="opt-label"><input type="radio" name="timing" value="先收資料即可"><span>先收資料即可</span></label>
      </div>

      <div class="q-group">
        <span class="q-title">3. 偏好回覆方式</span>
        <label class="opt-label"><input type="radio" name="contactPref" value="Email"><span>Email</span></label>
        <label class="opt-label"><input type="radio" name="contactPref" value="電話"><span>電話</span></label>
        <label class="opt-label"><input type="radio" name="contactPref" value="LINE"><span>LINE</span></label>
      </div>

      <div class="q-group">
        <span class="q-title">4. 聯絡方式</span>
        <label style="display:block;font-size:13px;margin-bottom:8px;">公司名稱（選填）
          <input type="text" name="company" placeholder="貴公司名稱">
        </label>
        <label style="display:block;font-size:13px;">稱呼與聯絡方式（Email／電話／LINE ID）
          <input type="text" name="contact" placeholder="例如：王先生 0912-345-678 或 email">
        </label>
      </div>

      <div class="consent-box">
        <label class="opt-label" style="margin-bottom:10px;font-weight:600;">
          <input type="checkbox" name="consentThisReply" value="1">
          <span>同意沃客買就「本次詢問」回覆與我聯繫（預設不勾選）</span>
        </label>
        <label class="opt-label" style="margin-bottom:0;font-weight:600;">
          <input type="checkbox" name="consentFollowup" value="1">
          <span>同意沃客買後續提供新創補助、貸款與活動等相關聯繫（預設不勾選）</span>
        </label>
      </div>

      <button type="submit" class="btn-submit">送出問卷</button>
    </form>

    <form method="POST" action="${escapeHtml(optOutUrl)}" onsubmit="return confirm('確定將貴公司加入拒收名單，之後不再收到任何聯繫？');">
      <button type="submit" class="btn-optout">不要再聯絡我（加入拒收名單）</button>
    </form>

    <div class="notice">
      <p style="margin:4px 0;"><strong>個資告知：</strong>若您僅勾選「同意本次回覆」，我們僅會回覆此次詢問，不會將您納入後續行銷名單。</p>
      <p style="margin:4px 0;"><strong>聯絡窗口：</strong>${escapeHtml(companyName)}｜地址：${escapeHtml(companyAddress)}｜電話：${escapeHtml(companyPhone)}</p>
    </div>
  </div>
</body>
</html>`;
}

async function handlePublicInquirySubmit(params: {
  env: Env;
  token: string;
  taxId: string;
  requestedServices: string[];
  timeline: string;
  replyMethod: string;
  contactInfo: string;
  companyName: string;
  consentThisReply: boolean;
  consentFollowup: boolean;
  optedOut: boolean;
}): Promise<{ ok: boolean; status: number; error?: string; dueAt?: string }> {
  const {
    env,
    token,
    taxId,
    requestedServices,
    timeline,
    replyMethod,
    contactInfo,
    companyName,
    consentThisReply,
    consentFollowup,
    optedOut,
  } = params;

  const nowIso = new Date().toISOString();
  const dueAt = calculateNextBusinessDay1800(nowIso);

  // 檢查同 token 是否已寫入過（確保每 token 最多 1 筆）
  const existing = await env.DB.prepare(
    'SELECT id FROM inquiries WHERE token = ? LIMIT 1'
  )
    .bind(token)
    .first<{ id: number }>();

  if (existing) {
    return { ok: false, status: 409, error: '此問卷連結已填寫完成，無須重複送出' };
  }

  const isOptOut = optedOut || replyMethod === '不需要聯繫';

  await env.DB.prepare(
    `INSERT INTO inquiries
     (token, tax_id, company_name, requested_services, timeline, reply_method, contact_info,
      consent_this_reply, consent_followup, opted_out, submitted_at, due_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      token,
      taxId,
      companyName,
      JSON.stringify(requestedServices),
      timeline,
      replyMethod,
      contactInfo,
      consentThisReply ? 1 : 0,
      consentFollowup ? 1 : 0,
      isOptOut ? 1 : 0,
      nowIso,
      dueAt
    )
    .run();

  await env.DB.prepare(
    'UPDATE invite_tokens SET used_at = ? WHERE token = ?'
  )
    .bind(nowIso, token)
    .run();

  // 同步寫入舊表 survey_responses 維持向後相容
  await env.DB.prepare(
    'INSERT INTO survey_responses (tax_id, needs, timing, contact_pref, company, contact, consent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      taxId,
      JSON.stringify(requestedServices),
      timeline,
      replyMethod,
      companyName,
      contactInfo,
      consentThisReply || consentFollowup ? 1 : 0,
      nowIso
    )
    .run();

  await recordD1Writes(env.DB, 3);

  if (isOptOut) {
    await addTaxIdToSuppressions(
      env.DB,
      taxId,
      '問卷選擇不要再聯絡我',
      'survey',
      nowIso
    );
    return { ok: true, status: 200, dueAt };
  }

  // 非拒收：確保 leads 存在並更新狀態（不覆蓋已成交／拒收，且僅在 consentFollowup=true 才允許持續行銷；Email 僅由問卷帶入）
  const surveyEmail = extractEmailFromText(contactInfo);
  const lead = await env.DB.prepare(
    'SELECT tax_id, status, marketing_consent, email FROM leads WHERE tax_id = ? LIMIT 1'
  )
    .bind(taxId)
    .first<{ tax_id: string; status: string; marketing_consent: number; email: string }>();

  const nextMarketingConsent =
    consentFollowup ? 1 : Number(lead?.marketing_consent || 0);
  const nextEmail = surveyEmail || lead?.email || '';

  if (!lead) {
    await env.DB.prepare(
      `INSERT INTO leads
       (tax_id, status, recommended_services, recommended_reasons, pending_decisions,
        next_step, owner_name, notes, email, marketing_consent, created_at, updated_at)
       VALUES (?, '洽談中', '[]', '[]', '[]', ?, '', ?, ?, ?, ?, ?)`
    )
      .bind(
        taxId,
        '客戶已填寫問卷，請儘速認領並回覆',
        `[問卷回覆] 需求：${requestedServices.join('、') || '未填'}｜時程：${timeline || '未填'}｜回覆方式：${replyMethod || '未填'}`,
        nextEmail,
        consentFollowup ? 1 : 0,
        nowIso,
        nowIso
      )
      .run();
  } else if (lead.status !== '拒收' && lead.status !== '已成交') {
    await env.DB.prepare(
      `UPDATE leads
       SET status = CASE WHEN status IN ('新名單', '待查證', '已寄紙本', '已聯絡') THEN '洽談中' ELSE status END,
           email = ?,
           marketing_consent = ?,
           updated_at = ?
       WHERE tax_id = ?`
    )
      .bind(nextEmail, nextMarketingConsent, nowIso, taxId)
      .run();
  }

  await env.DB.prepare(
    `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
     VALUES (?, ?, '回覆', ?, '客戶問卷', ?)`
  )
    .bind(
      taxId,
      nowIso,
      `填寫問卷｜需求：${requestedServices.join('、') || '未填'}｜時程：${timeline || '未填'}｜回覆：${replyMethod || '未填'}｜同意本次：${consentThisReply ? '是' : '否'}｜同意後續：${consentFollowup ? '是' : '否'}`,
      nowIso
    )
    .run();

  await recordD1Writes(env.DB, 2);

  return { ok: true, status: 200, dueAt };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const cors = getCorsHeaders(request, env);

    // CORS Preflight
    if (method === 'OPTIONS') {
      if (!cors.allowed) {
        return new Response('Forbidden Origin', { status: 403 });
      }
      return new Response(null, { status: 204, headers: cors.headers });
    }

    try {
      // ================================================================
      // 一、免登入公開端點（公開問卷 /q/:token、/api/public/*、/s、/u、/resend-webhook）
      // ================================================================

      // 1a. GET /api/public/q/:token -> 僅驗證 token 是否有效且尚未填寫，絕對不回傳任何企業或他人資料
      const publicQMatch = /^\/api\/public\/q\/([^/]+)$/.exec(path);
      if (publicQMatch && method === 'GET') {
        const token = decodeURIComponent(publicQMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, used_at FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; used_at: string | null }>();

        if (!invite) {
          return jsonResponse(
            { ok: false, valid: false, error: '問卷連結無效或不存在' },
            404,
            cors.headers
          );
        }
        if (invite.used_at) {
          return jsonResponse(
            {
              ok: true,
              valid: false,
              alreadySubmitted: true,
              error: '此問卷已填寫或已設定拒收',
            },
            409,
            cors.headers
          );
        }
        const savedShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const senderContact = resolveEffectiveCompanyContact(env, savedShared);
        return jsonResponse(
          {
            ok: true,
            valid: true,
            alreadySubmitted: false,
            senderInfo: {
              companyName: senderContact.companyName,
              companyAddress: senderContact.companyAddress,
              companyPhone: senderContact.companyPhone,
            },
          },
          200,
          cors.headers
        );
      }

      // 1b. POST /api/public/q/:token -> 寫入一筆 inquiry（同 token 僅限一次）
      if (publicQMatch && method === 'POST') {
        const token = decodeURIComponent(publicQMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, tax_id, used_at FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; tax_id: string; used_at: string | null }>();

        if (!invite) {
          return jsonResponse(
            { ok: false, error: '問卷連結無效或不存在' },
            404,
            cors.headers
          );
        }
        if (invite.used_at) {
          return jsonResponse(
            { ok: false, error: '此問卷連結已使用過，無法重複提交' },
            409,
            cors.headers
          );
        }

        const body = (await request.json().catch(() => ({}))) as {
          requestedServices?: string[];
          timeline?: string;
          replyMethod?: string;
          contactInfo?: string;
          companyName?: string;
          consentThisReply?: boolean;
          consentFollowup?: boolean;
        };

        const res = await handlePublicInquirySubmit({
          env,
          token,
          taxId: invite.tax_id,
          requestedServices: Array.isArray(body.requestedServices)
            ? body.requestedServices.map(String)
            : [],
          timeline: String(body.timeline || '').trim(),
          replyMethod: String(body.replyMethod || '').trim(),
          contactInfo: String(body.contactInfo || '').trim(),
          companyName: String(body.companyName || '').trim(),
          consentThisReply: Boolean(body.consentThisReply),
          consentFollowup: Boolean(body.consentFollowup),
          optedOut: false,
        });

        return jsonResponse(
          res.ok ? { ok: true } : { ok: false, error: res.error },
          res.status,
          cors.headers
        );
      }

      // 1c. POST /api/public/opt-out/:token -> 「不要再聯絡我」按鈕
      const publicOptOutMatch = /^\/api\/public\/opt-out\/([^/]+)$/.exec(path);
      if (publicOptOutMatch && method === 'POST') {
        const token = decodeURIComponent(publicOptOutMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, tax_id, used_at FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; tax_id: string; used_at: string | null }>();

        if (!invite) {
          return jsonResponse(
            { ok: false, error: '連結無效' },
            404,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        await addTaxIdToSuppressions(
          env.DB,
          invite.tax_id,
          '問卷點擊不要再聯絡我',
          'survey',
          nowIso
        );
        await env.DB.prepare(
          'UPDATE invite_tokens SET used_at = ? WHERE token = ?'
        )
          .bind(nowIso, token)
          .run();

        // 若尚未寫入 inquiries，補記一筆 opted_out=1
        const existingInq = await env.DB.prepare(
          'SELECT id FROM inquiries WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ id: number }>();
        if (!existingInq) {
          await env.DB.prepare(
            `INSERT INTO inquiries
             (token, tax_id, company_name, requested_services, timeline, reply_method, contact_info,
              consent_this_reply, consent_followup, opted_out, submitted_at, due_at)
             VALUES (?, ?, '', '[]', '', '不要再聯絡我', '', 0, 0, 1, ?, ?)`
          )
            .bind(token, invite.tax_id, nowIso, calculateNextBusinessDay1800(nowIso))
            .run();
        }
        await recordD1Writes(env.DB, 2);

        return jsonResponse({ ok: true }, 200, cors.headers);
      }

      // 1d. Worker 直開行動版 HTML 問卷：GET/POST /q/:token 與 /q/:token/opt-out
      const workerOptOutMatch = /^\/q\/([^/]+)\/opt-out$/.exec(path);
      if (workerOptOutMatch && method === 'POST') {
        const token = decodeURIComponent(workerOptOutMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, tax_id FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; tax_id: string }>();

        if (!invite) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h2>連結無效</h2></body></html>',
            404
          );
        }
        const nowIso = new Date().toISOString();
        await addTaxIdToSuppressions(
          env.DB,
          invite.tax_id,
          '問卷點擊不要再聯絡我',
          'survey',
          nowIso
        );
        await env.DB.prepare(
          'UPDATE invite_tokens SET used_at = ? WHERE token = ?'
        )
          .bind(nowIso, token)
          .run();

        const optOutShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const optOutContact = resolveEffectiveCompanyContact(env, optOutShared);
        return htmlResponse(`<!doctype html>
<html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>已完成拒收｜沃客買</title></head>
<body style="font-family:'Microsoft JhengHei',sans-serif;background:#f4f6f9;display:flex;justify-content:center;align-items:center;min-height:90vh;margin:0;padding:16px;">
  <div style="background:#fff;border:1px solid #dce1e7;border-radius:10px;max-width:440px;width:100%;padding:28px 24px;text-align:center;">
    <h1 style="font-size:20px;color:#0f766e;margin-top:0;">已為您設定不再聯絡</h1>
    <p style="font-size:14px;color:#475569;">我們已將貴公司加入永久拒收名單，不會再打擾您。</p>
    ${renderCompanyFooterHtml(optOutContact)}
  </div>
</body></html>`);
      }

      const workerQMatch = /^\/q\/([^/]+)$/.exec(path);
      if (workerQMatch && method === 'GET') {
        const token = decodeURIComponent(workerQMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, used_at FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; used_at: string | null }>();

        if (!invite) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h2>問卷連結無效或已過期</h2></body></html>',
            404
          );
        }
        if (invite.used_at) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h2>感謝您，此份問卷已完成填寫。</h2></body></html>',
            200
          );
        }
        const surveyShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const surveyContact = resolveEffectiveCompanyContact(env, surveyShared);
        return htmlResponse(
          renderSurveyHtml({
            actionUrl: `/q/${encodeURIComponent(token)}`,
            optOutUrl: `/q/${encodeURIComponent(token)}/opt-out`,
            companyName: surveyContact.companyName || '沃客買創業投資股份有限公司',
            companyAddress: surveyContact.companyAddress || '請見信件聯絡資訊',
            companyPhone: surveyContact.companyPhone || '請見信件聯絡資訊',
          })
        );
      }

      if (workerQMatch && method === 'POST') {
        const token = decodeURIComponent(workerQMatch[1]).trim();
        const invite = await env.DB.prepare(
          'SELECT token, tax_id, used_at FROM invite_tokens WHERE token = ? LIMIT 1'
        )
          .bind(token)
          .first<{ token: string; tax_id: string; used_at: string | null }>();

        if (!invite) {
          return htmlResponse('<h2>問卷連結無效</h2>', 404);
        }
        if (invite.used_at) {
          return htmlResponse('<h2>此份問卷已送出過</h2>', 409);
        }

        const formData = await request.formData().catch(() => null);
        const needs = formData
          ? formData.getAll('needs').map((v) => String(v))
          : [];
        const timing = String(formData?.get('timing') || '');
        const contactPref = String(formData?.get('contactPref') || '');
        const company = String(formData?.get('company') || '');
        const contact = String(formData?.get('contact') || '');
        const consentThisReply = formData?.get('consentThisReply') === '1';
        const consentFollowup = formData?.get('consentFollowup') === '1';

        const res = await handlePublicInquirySubmit({
          env,
          token,
          taxId: invite.tax_id,
          requestedServices: needs,
          timeline: timing,
          replyMethod: contactPref,
          contactInfo: contact,
          companyName: company,
          consentThisReply,
          consentFollowup,
          optedOut: false,
        });

        if (!res.ok) {
          return htmlResponse(`<h2>${escapeHtml(res.error || '送出失敗')}</h2>`, res.status);
        }
        return htmlResponse(`<!doctype html>
<html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>感謝回覆｜沃客買</title></head>
<body style="font-family:'Microsoft JhengHei',sans-serif;background:#f4f6f9;display:flex;justify-content:center;align-items:center;min-height:90vh;margin:0;padding:16px;">
  <div style="background:#fff;border:1px solid #dce1e7;border-radius:10px;max-width:440px;width:100%;padding:28px 24px;text-align:center;">
    <h1 style="font-size:20px;color:#1e3a5f;margin-top:0;">感謝您的回覆！</h1>
    <p style="font-size:14px;color:#475569;">我們已收到您的需求，顧問將於下一個工作日 18:00 前依您指定的方式回覆。</p>
  </div>
</body></html>`);
      }

      // 1e. 既有相容端點：GET/POST /u（拒收確認頁與 RFC 8058 One-Click）
      if (path === '/u' && method === 'GET') {
        const taxId = (url.searchParams.get('id') || '').trim();
        const sig = (url.searchParams.get('sig') || '').trim();
        const valid = await verifyTaxIdSignature(env.LINK_SECRET, taxId, sig);
        if (!valid) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>連結無效</title></head><body style="font-family:sans-serif;padding:24px;text-align:center;"><h2>拒收連結簽章無效或已過期</h2></body></html>',
            400
          );
        }

        const actionUrl = `/u?id=${encodeURIComponent(taxId)}&sig=${encodeURIComponent(sig)}`;
        const uShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const uContact = resolveEffectiveCompanyContact(env, uShared);
        return htmlResponse(`<!doctype html>
<html lang="zh-Hant-TW">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>拒收確認｜沃客買</title>
  <style>
    body { font-family: 'Microsoft JhengHei', sans-serif; background: #f4f6f9; color: #1e293b; display: flex; justify-content: center; align-items: center; min-height: 90vh; margin: 0; padding: 16px; }
    .box { background: #fff; border: 1px solid #dce1e7; border-radius: 10px; max-width: 440px; width: 100%; padding: 28px 24px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.06); }
    h1 { font-size: 20px; color: #1e3a5f; margin-top: 0; }
    p { font-size: 14px; color: #475569; line-height: 1.6; }
    button { background: #b91c1c; color: #fff; border: none; border-radius: 6px; padding: 12px 24px; font-size: 15px; font-weight: 600; cursor: pointer; margin-top: 12px; width: 100%; }
  </style>
</head>
<body>
  <div class="box">
    <h1>確定不再收到沃客買的服務資訊？</h1>
    <p>點擊下方按鈕確認後，我們將立即把貴公司列入永久拒收名單，不再寄送任何相關資訊。</p>
    <form method="POST" action="${actionUrl}">
      <input type="hidden" name="id" value="${escapeHtml(taxId)}">
      <input type="hidden" name="sig" value="${escapeHtml(sig)}">
      <button type="submit">確認拒收</button>
    </form>
    ${renderCompanyFooterHtml(uContact)}
  </div>
</body>
</html>`);
      }

      if (path === '/u' && method === 'POST') {
        let taxId = (url.searchParams.get('id') || '').trim();
        let sig = (url.searchParams.get('sig') || '').trim();

        if (!taxId || !sig) {
          const formData = await request.formData().catch(() => null);
          if (formData) {
            taxId = taxId || String(formData.get('id') || '').trim();
            sig = sig || String(formData.get('sig') || '').trim();
          }
        }

        const valid = await verifyTaxIdSignature(env.LINK_SECRET, taxId, sig);
        if (!valid) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><title>連結無效</title></head><body><h2>拒收連結簽章無效</h2></body></html>',
            400
          );
        }

        const nowIso = new Date().toISOString();
        await addTaxIdToSuppressions(
          env.DB,
          taxId,
          '客戶點擊拒收連結',
          'unsubscribe',
          nowIso
        );

        const postUShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const postUContact = resolveEffectiveCompanyContact(env, postUShared);
        return htmlResponse(`<!doctype html>
<html lang="zh-Hant-TW">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>已完成拒收｜沃客買</title>
  <style>
    body { font-family: 'Microsoft JhengHei', sans-serif; background: #f4f6f9; color: #1e293b; display: flex; justify-content: center; align-items: center; min-height: 90vh; margin: 0; padding: 16px; }
    .box { background: #fff; border: 1px solid #dce1e7; border-radius: 10px; max-width: 440px; width: 100%; padding: 28px 24px; text-align: center; }
    h1 { font-size: 20px; color: #0f766e; margin-top: 0; }
  </style>
</head>
<body>
  <div class="box">
    <h1>已完成拒收</h1>
    <p>我們已將貴公司及相關聯絡信箱自發送名單中永久移除，不會再寄送服務資訊打擾您。</p>
    ${renderCompanyFooterHtml(postUContact)}
  </div>
</body>
</html>`);
      }

      // 1f. 既有相容端點：GET/POST /s?id=&sig=（已升級為雙獨立同意框 + 不要再聯絡我 + 寫入 inquiries）
      if (path === '/s' && method === 'GET') {
        const taxId = (url.searchParams.get('id') || '').trim();
        const sig = (url.searchParams.get('sig') || '').trim();
        const valid = await verifyTaxIdSignature(env.LINK_SECRET, taxId, sig);
        if (!valid) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><title>連結無效</title></head><body><h2>問卷連結簽章無效</h2></body></html>',
            400
          );
        }

        const legacySurveyShared = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const legacySurveyContact = resolveEffectiveCompanyContact(
          env,
          legacySurveyShared
        );
        return htmlResponse(
          renderSurveyHtml({
            actionUrl: `/s?id=${encodeURIComponent(taxId)}&sig=${encodeURIComponent(sig)}`,
            optOutUrl: `/u?id=${encodeURIComponent(taxId)}&sig=${encodeURIComponent(sig)}`,
            companyName:
              legacySurveyContact.companyName || '沃客買創業投資股份有限公司',
            companyAddress:
              legacySurveyContact.companyAddress || '請見信件聯絡資訊',
            companyPhone:
              legacySurveyContact.companyPhone || '請見信件聯絡資訊',
          })
        );
      }

      if (path === '/s' && method === 'POST') {
        const taxId = (url.searchParams.get('id') || '').trim();
        const sig = (url.searchParams.get('sig') || '').trim();
        const valid = await verifyTaxIdSignature(env.LINK_SECRET, taxId, sig);
        if (!valid) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><title>連結無效</title></head><body><h2>問卷連結簽章無效</h2></body></html>',
            400
          );
        }

        const countRow = await env.DB.prepare(
          'SELECT COUNT(*) AS cnt FROM survey_responses WHERE tax_id = ?'
        )
          .bind(taxId)
          .first<{ cnt: number }>();

        if (Number(countRow?.cnt || 0) >= 3) {
          return htmlResponse(
            '<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8"><title>已達填寫上限</title></head><body style="font-family:sans-serif;padding:24px;text-align:center;"><h2>感謝您，同一統一編號問卷回覆最多接受 3 次。</h2></body></html>',
            429
          );
        }

        let needs: string[] = [];
        let timing = '';
        let contactPref = '';
        let company = '';
        let contact = '';
        let consentThisReply = false;
        let consentFollowup = false;

        const contentType = request.headers.get('Content-Type') || '';
        if (contentType.includes('application/json')) {
          const json = (await request.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          needs = Array.isArray(json.needs)
            ? json.needs.map(String)
            : json.needs
              ? [String(json.needs)]
              : [];
          timing = String(json.timing || '');
          contactPref = String(json.contactPref || '');
          company = String(json.company || '');
          contact = String(json.contact || '');
          consentThisReply = Boolean(json.consentThisReply ?? json.consent);
          consentFollowup = Boolean(json.consentFollowup);
        } else {
          const formData = await request.formData().catch(() => null);
          if (formData) {
            needs = formData.getAll('needs').map((v) => String(v));
            timing = String(formData.get('timing') || '');
            contactPref = String(formData.get('contactPref') || '');
            company = String(formData.get('company') || '');
            contact = String(formData.get('contact') || '');
            consentThisReply =
              formData.get('consentThisReply') === '1' ||
              formData.get('consent') === '1';
            consentFollowup = formData.get('consentFollowup') === '1';
          }
        }

        const legacyToken = `s_${taxId}_${randomToken(8)}`;
        await handlePublicInquirySubmit({
          env,
          token: legacyToken,
          taxId,
          requestedServices: needs,
          timeline: timing,
          replyMethod: contactPref,
          contactInfo: contact,
          companyName: company,
          consentThisReply,
          consentFollowup,
          optedOut: contactPref === '不需要聯繫',
        });

        return htmlResponse(`<!doctype html>
<html lang="zh-Hant-TW">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>感謝您的回覆｜沃客買</title>
  <style>
    body { font-family: 'Microsoft JhengHei', sans-serif; background: #f4f6f9; color: #1e293b; display: flex; justify-content: center; align-items: center; min-height: 90vh; margin: 0; padding: 16px; }
    .box { background: #fff; border: 1px solid #dce1e7; border-radius: 10px; max-width: 440px; width: 100%; padding: 28px 24px; text-align: center; }
    h1 { font-size: 20px; color: #1e3a5f; margin-top: 0; }
  </style>
</head>
<body>
  <div class="box">
    <h1>感謝您的回覆！</h1>
    <p>我們已收到您的問卷回覆，將依您的偏好方式處理。</p>
  </div>
</body>
</html>`);
      }

      // 1g. POST /resend-webhook -> svix 驗章
      if (path === '/resend-webhook' && method === 'POST') {
        if (!env.RESEND_WEBHOOK_SECRET) {
          return jsonResponse(
            { ok: false, error: 'Webhook secret not configured' },
            500
          );
        }

        const svixId = request.headers.get('svix-id') || '';
        const svixTimestamp = request.headers.get('svix-timestamp') || '';
        const svixSignature = request.headers.get('svix-signature') || '';
        const rawPayload = await request.text();

        let event: {
          type?: string;
          data?: {
            email_id?: string;
            to?: string | string[];
          };
        };

        try {
          const wh = new Webhook(env.RESEND_WEBHOOK_SECRET);
          event = wh.verify(rawPayload, {
            'svix-id': svixId,
            'svix-timestamp': svixTimestamp,
            'svix-signature': svixSignature,
          }) as typeof event;
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid webhook signature' }, 400);
        }

        const eventType = event.type || 'unknown';
        const resendId = event.data?.email_id || '';
        const rawTo = event.data?.to;
        const email = (
          Array.isArray(rawTo) ? rawTo[0] || '' : rawTo || ''
        )
          .trim()
          .toLowerCase();
        const nowIso = new Date().toISOString();

        await env.DB.prepare(
          'INSERT INTO email_events (resend_id, type, email, created_at) VALUES (?, ?, ?, ?)'
        )
          .bind(resendId, eventType, email, nowIso)
          .run();
        await recordD1Writes(env.DB, 1);

        if (
          email &&
          (eventType === 'email.bounced' || eventType === 'email.complained')
        ) {
          const reason =
            eventType === 'email.bounced' ? 'bounced' : 'complained';
          const source =
            eventType === 'email.bounced' ? 'bounce' : 'complaint';
          await env.DB.prepare(
            'INSERT OR REPLACE INTO suppressions (key, type, reason, source, created_at) VALUES (?, ?, ?, ?, ?)'
          )
            .bind(email, 'email', reason, source, nowIso)
            .run();
          await recordD1Writes(env.DB, 1);
        }

        return jsonResponse({ ok: true });
      }

      // ================================================================
      // 二、共用 APP_TOKEN 驗證閘門（所有 /api/* 與 /send /sign /sync /gcis）
      // ================================================================
      if (!cors.allowed) {
        return jsonResponse(
          { ok: false, error: 'Origin not allowed by CORS' },
          403
        );
      }

      const authorized = await checkBearerAuth(request, env);
      if (!authorized) {
        return jsonResponse(
          { ok: false, error: 'APP_TOKEN 驗證失敗，請重新輸入正確的連線權杖' },
          401,
          cors.headers
        );
      }

      const actorName = getActorName(request, '');

      // 2a. GET /api/bootstrap -> 啟動檢查、取業務名單、額度、待回覆數與各表筆數
      if (path === '/api/bootstrap' && method === 'GET') {
        const [
          salesReps,
          sharedSettings,
          quota,
          pendingInqRow,
          companiesCnt,
          leadsCnt,
          activitiesCnt,
          suppressionsCnt,
          customersCnt,
        ] = await Promise.all([
          getConfigJson<string[]>(env.DB, 'salesReps', DEFAULT_SALES_REPS),
          getConfigJson<Record<string, unknown>>(env.DB, 'sharedSettings', {}),
          getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT),
          env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM inquiries WHERE first_reply_at IS NULL AND opted_out = 0'
          ).first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM companies').first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM leads').first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM activities').first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM suppressions').first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM customers').first<{ cnt: number }>(),
        ]);

        const effectiveContact = resolveEffectiveCompanyContact(env, sharedSettings);
        const mergedSharedSettings = {
          ...effectiveContact,
          ...sharedSettings,
        };

        return jsonResponse(
          {
            ok: true,
            salesReps,
            sharedSettings: mergedSharedSettings,
            quota,
            pendingInquiryCount: Number(pendingInqRow?.cnt || 0),
            counts: {
              companies: Number(companiesCnt?.cnt || 0),
              leads: Number(leadsCnt?.cnt || 0),
              activities: Number(activitiesCnt?.cnt || 0),
              suppressions: Number(suppressionsCnt?.cnt || 0),
              customers: Number(customersCnt?.cnt || 0),
            },
          },
          200,
          cors.headers
        );
      }

      // 2b. GET /api/quota
      if (path === '/api/quota' && method === 'GET') {
        const todayStartIso = getTaiwanTodayStartIso();
        const dailyEmailLimit = Math.max(1, Number(env.DAILY_LIMIT || '20'));
        const [quota, emailCountRow] = await Promise.all([
          getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT),
          env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM send_log WHERE status = 'sent' AND created_at >= ?"
          )
            .bind(todayStartIso)
            .first<{ cnt: number }>(),
        ]);
        const sentEmailsToday = Number(emailCountRow?.cnt || 0);
        return jsonResponse(
          {
            ok: true,
            d1: quota,
            email: {
              sentToday: sentEmailsToday,
              dailyLimit: dailyEmailLimit,
              remainingToday: Math.max(0, dailyEmailLimit - sentEmailsToday),
            },
          },
          200,
          cors.headers
        );
      }

      // 2c. GET /api/todos/today -> 今日待辦（今天到期＋逾期下一步 + 待回覆問卷）
      if (path === '/api/todos/today' && method === 'GET') {
        const todayStr = getTaiwanTodayDateString();
        const nowIso = new Date().toISOString();
        const ownerFilter = (url.searchParams.get('owner') || '').trim();

        const leadSql = ownerFilter
          ? `SELECT l.tax_id, c.name, c.city, c.company_type, c.score,
                    l.status, l.next_step, l.next_step_date, l.owner_name, l.recommended_services
             FROM leads l
             LEFT JOIN companies c ON c.tax_id = l.tax_id
             WHERE l.next_step_date IS NOT NULL
               AND l.next_step_date != ''
               AND l.next_step_date <= ?
               AND l.status NOT IN ('已成交', '暫無需求', '拒收')
               AND l.owner_name = ?
             ORDER BY l.next_step_date ASC
             LIMIT 100`
          : `SELECT l.tax_id, c.name, c.city, c.company_type, c.score,
                    l.status, l.next_step, l.next_step_date, l.owner_name, l.recommended_services
             FROM leads l
             LEFT JOIN companies c ON c.tax_id = l.tax_id
             WHERE l.next_step_date IS NOT NULL
               AND l.next_step_date != ''
               AND l.next_step_date <= ?
               AND l.status NOT IN ('已成交', '暫無需求', '拒收')
             ORDER BY l.next_step_date ASC
             LIMIT 100`;

        const leadStmt = ownerFilter
          ? env.DB.prepare(leadSql).bind(todayStr, ownerFilter)
          : env.DB.prepare(leadSql).bind(todayStr);

        const [dueLeadsRes, pendingInqRes] = await Promise.all([
          leadStmt.all<{
            tax_id: string;
            name: string | null;
            city: string | null;
            company_type: string | null;
            score: number | null;
            status: string;
            next_step: string;
            next_step_date: string;
            owner_name: string;
            recommended_services: string;
          }>(),
          env.DB.prepare(
            `SELECT i.id, i.tax_id, COALESCE(NULLIF(i.company_name, ''), c.name, i.tax_id) AS company_name,
                    i.requested_services, i.timeline, i.reply_method, i.contact_info,
                    i.consent_this_reply, i.consent_followup, i.submitted_at, i.due_at,
                    i.claimed_by, i.claimed_at
             FROM inquiries i
             LEFT JOIN companies c ON c.tax_id = i.tax_id
             WHERE i.first_reply_at IS NULL AND i.opted_out = 0
             ORDER BY i.due_at ASC
             LIMIT 100`
          ).all<{
            id: number;
            tax_id: string;
            company_name: string;
            requested_services: string;
            timeline: string;
            reply_method: string;
            contact_info: string;
            consent_this_reply: number;
            consent_followup: number;
            submitted_at: string;
            due_at: string;
            claimed_by: string | null;
            claimed_at: string | null;
          }>(),
        ]);

        const dueLeads = (dueLeadsRes.results || []).map((r) => ({
          taxId: r.tax_id,
          name: r.name || r.tax_id,
          city: r.city || '',
          companyType: r.company_type || '公司',
          score: Number(r.score || 0),
          status: r.status,
          nextStep: r.next_step,
          nextStepDate: r.next_step_date,
          ownerName: r.owner_name,
          recommendedServices: safeJsonParse<string[]>(r.recommended_services, []),
          isOverdue: r.next_step_date < todayStr,
        }));

        const pendingInquiries = (pendingInqRes.results || []).map((r) => ({
          id: r.id,
          taxId: r.tax_id,
          companyName: r.company_name,
          requestedServices: safeJsonParse<string[]>(r.requested_services, []),
          timeline: r.timeline,
          replyMethod: r.reply_method,
          contactInfo: r.contact_info,
          consentThisReply: Boolean(r.consent_this_reply),
          consentFollowup: Boolean(r.consent_followup),
          submittedAt: r.submitted_at,
          dueAt: r.due_at,
          claimedBy: r.claimed_by,
          claimedAt: r.claimed_at,
          isOverdue: nowIso > r.due_at,
        }));

        return jsonResponse(
          {
            ok: true,
            today: todayStr,
            dueLeads,
            pendingInquiries,
          },
          200,
          cors.headers
        );
      }

      // 2d. GET /api/companies -> 名單篩選（預設最新三個月、分數高到低、排除拒收與既有客戶；自動計算同址家數）
      if (path === '/api/companies' && method === 'GET') {
        const city = (url.searchParams.get('city') || '').trim();
        const companyType = (url.searchParams.get('companyType') || '').trim();
        const setupMonth = (url.searchParams.get('setupMonth') || 'recent3').trim();
        const statusFilter = (url.searchParams.get('status') || '').trim();
        const businessCenter = (url.searchParams.get('businessCenter') || 'all').trim();
        const keyword = (url.searchParams.get('keyword') || '').trim();
        const minScore = Number(url.searchParams.get('minScore') || '0');
        const onlyFollowed = url.searchParams.get('onlyFollowed') === '1';
        const sort = (url.searchParams.get('sort') || 'score_desc').trim();
        const page = Math.max(1, Number(url.searchParams.get('page') || '1'));
        const pageSize = Math.min(
          100,
          Math.max(10, Number(url.searchParams.get('pageSize') || '50'))
        );
        const offset = (page - 1) * pageSize;

        const monthsRes = await env.DB.prepare(
          "SELECT DISTINCT setup_month FROM companies WHERE setup_month != '' ORDER BY setup_month DESC LIMIT 24"
        ).all<{ setup_month: string }>();
        const availableMonths = (monthsRes.results || []).map((m) => m.setup_month);
        const latestThreeMonths = availableMonths.slice(0, 3);

        const whereClauses: string[] = [
          's.key IS NULL',
          'cust.tax_id IS NULL',
          "(l.status IS NULL OR l.status != '拒收')",
        ];
        const binds: unknown[] = [];

        if (city && city !== 'all') {
          whereClauses.push('c.city = ?');
          binds.push(city);
        }
        if (companyType && companyType !== 'all') {
          whereClauses.push('c.company_type = ?');
          binds.push(companyType);
        }
        if (setupMonth === 'recent3') {
          if (latestThreeMonths.length > 0) {
            whereClauses.push(
              `c.setup_month IN (${latestThreeMonths.map(() => '?').join(',')})`
            );
            binds.push(...latestThreeMonths);
          }
        } else if (setupMonth && setupMonth !== 'all') {
          whereClauses.push('c.setup_month = ?');
          binds.push(setupMonth);
        }
        if (minScore > 0 && Number.isFinite(minScore)) {
          whereClauses.push('c.score >= ?');
          binds.push(minScore);
        }
        if (onlyFollowed) {
          whereClauses.push('l.tax_id IS NOT NULL');
        }
        if (statusFilter && statusFilter !== 'all') {
          if (statusFilter === '未加入') {
            whereClauses.push('l.tax_id IS NULL');
          } else if (statusFilter === '退件') {
            whereClauses.push(
              "act_mail.last_bounce_at IS NOT NULL AND (act_mail.last_letter_at IS NULL OR act_mail.last_bounce_at >= act_mail.last_letter_at)"
            );
          } else {
            whereClauses.push('l.status = ?');
            binds.push(statusFilter);
          }
        }
        if (businessCenter === 'only') {
          whereClauses.push(`COALESCE(ac.addr_cnt, 1) >= ${BUSINESS_CENTER_THRESHOLD}`);
        } else if (businessCenter === 'exclude') {
          whereClauses.push(`COALESCE(ac.addr_cnt, 1) < ${BUSINESS_CENTER_THRESHOLD}`);
        }
        if (keyword) {
          whereClauses.push('(c.name LIKE ? OR c.tax_id LIKE ? OR c.address LIKE ?)');
          const kwPattern = `%${keyword}%`;
          binds.push(kwPattern, kwPattern, kwPattern);
        }

        const whereSql = whereClauses.join(' AND ');
        const orderBySql =
          sort === 'date_desc'
            ? 'c.setup_date DESC, c.score DESC'
            : 'c.score DESC, c.setup_date DESC';

        const cteSql = `
          WITH addr_counts AS (
            SELECT address, COUNT(*) AS addr_cnt
            FROM companies
            WHERE address != ''
            GROUP BY address
          ),
          act_mail AS (
            SELECT tax_id,
                   MAX(CASE WHEN type = '寄紙本' THEN activity_date END) AS last_letter_at,
                   MAX(CASE WHEN type = '退件' THEN activity_date END) AS last_bounce_at
            FROM activities
            WHERE type IN ('寄紙本', '退件')
            GROUP BY tax_id
          )
        `;

        const baseFrom = `
          FROM companies c
          LEFT JOIN suppressions s ON s.key = c.tax_id
          LEFT JOIN customers cust ON cust.tax_id = c.tax_id
          LEFT JOIN leads l ON l.tax_id = c.tax_id
          LEFT JOIN addr_counts ac ON ac.address = c.address
          LEFT JOIN act_mail ON act_mail.tax_id = c.tax_id
          WHERE ${whereSql}
        `;

        const [countRow, listRes] = await Promise.all([
          env.DB.prepare(`${cteSql} SELECT COUNT(*) AS total ${baseFrom}`)
            .bind(...binds)
            .first<{ total: number }>(),
          env.DB.prepare(
            `${cteSql}
             SELECT c.tax_id, c.name, c.company_type, c.city, c.address,
                    c.representative, c.capital, c.setup_date, c.setup_month, c.score,
                    COALESCE(ac.addr_cnt, 1) AS same_address_count,
                    l.status AS lead_status, l.owner_name, l.next_step, l.next_step_date,
                    l.email, l.phone, l.website, l.recommended_services,
                    act_mail.last_letter_at, act_mail.last_bounce_at
             ${baseFrom}
             ORDER BY ${orderBySql}
             LIMIT ? OFFSET ?`
          )
            .bind(...binds, pageSize, offset)
            .all<{
              tax_id: string;
              name: string;
              company_type: string;
              city: string;
              address: string;
              representative: string;
              capital: number;
              setup_date: string;
              setup_month: string;
              score: number;
              same_address_count: number;
              lead_status: string | null;
              owner_name: string | null;
              next_step: string | null;
              next_step_date: string | null;
              email: string | null;
              phone: string | null;
              website: string | null;
              recommended_services: string | null;
              last_letter_at: string | null;
              last_bounce_at: string | null;
            }>(),
        ]);

        const items = (listRes.results || []).map((r) => {
          const sameAddressCount = Number(r.same_address_count || 1);
          const isLetterBounced = Boolean(
            r.last_bounce_at &&
              (!r.last_letter_at || r.last_bounce_at >= r.last_letter_at)
          );
          return {
            taxId: r.tax_id,
            name: r.name,
            companyType: r.company_type as '公司' | '行號',
            city: r.city,
            address: r.address,
            representative: r.representative,
            capital: Number(r.capital || 0),
            setupDate: r.setup_date,
            setupMonth: r.setup_month,
            score: Number(r.score || 0),
            sameAddressCount,
            isLikelyBusinessCenter: sameAddressCount >= BUSINESS_CENTER_THRESHOLD,
            inLeads: r.lead_status !== null,
            leadStatus: r.lead_status,
            ownerName: r.owner_name || '',
            nextStep: r.next_step || '',
            nextStepDate: r.next_step_date || '',
            email: r.email || '',
            phone: r.phone || '',
            website: r.website || '',
            letterSentDate: r.last_letter_at ? r.last_letter_at.slice(0, 10) : '',
            isLetterBounced,
            recommendedServices: safeJsonParse<string[]>(r.recommended_services, []),
          };
        });

        return jsonResponse(
          {
            ok: true,
            total: Number(countRow?.total || 0),
            page,
            pageSize,
            items,
            availableMonths,
            latestThreeMonths,
          },
          200,
          cors.headers
        );
      }

      // 2e. POST /api/leads/follow -> 一鍵「加入跟進」（單筆或批次，不覆蓋既有跟進紀錄，跳過拒收與既有客戶）
      if (path === '/api/leads/follow' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          items?: Array<{
            taxId: string;
            recommendedServices?: string[];
            recommendedReasons?: string[];
            pendingDecisions?: string[];
            nextStep?: string;
            status?: string;
            ownerName?: string;
          }>;
        };

        const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
        if (items.length === 0) {
          return jsonResponse(
            { ok: false, error: '請至少選擇一家企業' },
            400,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        const quota = await getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT);
        if (quota.remainingWrites < items.length) {
          return jsonResponse(
            { ok: false, code: 'D1_DAILY_QUOTA_EXCEEDED', error: D1_QUOTA_ERROR_MESSAGE },
            429,
            cors.headers
          );
        }

        // 查出目前已在 suppressions 或 customers 的統編
        const taxIds = items.map((i) => String(i.taxId || '').trim()).filter(Boolean);
        const placeholders = taxIds.map(() => '?').join(',');
        const [supRes, custRes] = await Promise.all([
          env.DB.prepare(
            `SELECT key FROM suppressions WHERE key IN (${placeholders})`
          )
            .bind(...taxIds)
            .all<{ key: string }>(),
          env.DB.prepare(
            `SELECT tax_id FROM customers WHERE tax_id IN (${placeholders})`
          )
            .bind(...taxIds)
            .all<{ tax_id: string }>(),
        ]);

        const blockedSet = new Set<string>([
          ...(supRes.results || []).map((r) => r.key),
          ...(custRes.results || []).map((r) => r.tax_id),
        ]);

        const stmts: D1PreparedStatement[] = [];
        let skippedBlocked = 0;

        for (const item of items) {
          const taxId = String(item.taxId || '').trim();
          if (!taxId) continue;
          if (blockedSet.has(taxId)) {
            skippedBlocked++;
            continue;
          }
          const initialStatus =
            item.status && (LEAD_STATUSES as readonly string[]).includes(item.status)
              ? item.status
              : '待查證';
          const owner = (item.ownerName || actorName || '').trim();
          stmts.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO leads
               (tax_id, status, recommended_services, recommended_reasons, pending_decisions,
                next_step, owner_name, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              taxId,
              initialStatus,
              JSON.stringify(item.recommendedServices || []),
              JSON.stringify(item.recommendedReasons || []),
              JSON.stringify(item.pendingDecisions || []),
              item.nextStep || '查詢公開官網與聯絡方式',
              owner,
              nowIso,
              nowIso
            )
          );
        }

        if (stmts.length > 0) {
          // 單次 batch 最多 40 筆保持在 D1 每次執行 50 查詢限制內
          for (let i = 0; i < stmts.length; i += 40) {
            await env.DB.batch(stmts.slice(i, i + 40));
          }
          await recordD1Writes(env.DB, stmts.length);
        }

        return jsonResponse(
          {
            ok: true,
            addedCount: stmts.length,
            skippedBlocked,
          },
          200,
          cors.headers
        );
      }

      // 2f. GET /api/leads -> 取得所有跟進中的客戶（供邀請函、看板等使用）
      if (path === '/api/leads' && method === 'GET') {
        const excludeOptOut = url.searchParams.get('excludeOptOut') === '1';
        const statusFilter = (url.searchParams.get('status') || '').trim();
        const ownerFilter = (url.searchParams.get('owner') || '').trim();

        const whereClauses: string[] = ['1=1'];
        const binds: unknown[] = [];
        if (excludeOptOut) {
          whereClauses.push("l.status != '拒收'");
          whereClauses.push('s.key IS NULL');
          whereClauses.push('cust.tax_id IS NULL');
        }
        if (statusFilter && statusFilter !== 'all') {
          whereClauses.push('l.status = ?');
          binds.push(statusFilter);
        }
        if (ownerFilter && ownerFilter !== 'all') {
          whereClauses.push('l.owner_name = ?');
          binds.push(ownerFilter);
        }

        const res = await env.DB.prepare(
          `WITH addr_counts AS (
             SELECT address, COUNT(*) AS addr_cnt
             FROM companies
             WHERE address != ''
             GROUP BY address
           ),
           act_mail AS (
             SELECT tax_id,
                    MAX(CASE WHEN type = '寄紙本' THEN activity_date END) AS last_letter_at,
                    MAX(CASE WHEN type = '退件' THEN activity_date END) AS last_bounce_at
             FROM activities
             WHERE type IN ('寄紙本', '退件')
             GROUP BY tax_id
           )
           SELECT l.tax_id, l.status, l.recommended_services, l.recommended_reasons,
                  l.pending_decisions, l.next_step, l.next_step_date, l.owner_name,
                  l.notes, l.email, l.phone, l.website, l.contact_count, l.last_contact_at,
                  l.marketing_consent, l.updated_at,
                  c.name, c.company_type, c.city, c.address, c.representative,
                  c.capital, c.setup_date, c.score,
                  COALESCE(ac.addr_cnt, 1) AS same_address_count,
                  act_mail.last_letter_at, act_mail.last_bounce_at
           FROM leads l
           LEFT JOIN companies c ON c.tax_id = l.tax_id
           LEFT JOIN suppressions s ON s.key = l.tax_id
           LEFT JOIN customers cust ON cust.tax_id = l.tax_id
           LEFT JOIN addr_counts ac ON ac.address = c.address
           LEFT JOIN act_mail ON act_mail.tax_id = l.tax_id
           WHERE ${whereClauses.join(' AND ')}
           ORDER BY c.score DESC, l.updated_at DESC
           LIMIT 500`
        )
          .bind(...binds)
          .all<{
            tax_id: string;
            status: string;
            recommended_services: string;
            recommended_reasons: string;
            pending_decisions: string;
            next_step: string;
            next_step_date: string | null;
            owner_name: string;
            notes: string;
            email: string;
            phone: string;
            website: string;
            contact_count: number;
            last_contact_at: string | null;
            marketing_consent: number;
            updated_at: string;
            name: string | null;
            company_type: string | null;
            city: string | null;
            address: string | null;
            representative: string | null;
            capital: number | null;
            setup_date: string | null;
            score: number | null;
            same_address_count: number | null;
            last_letter_at: string | null;
            last_bounce_at: string | null;
          }>();

        const todayStr = getTaiwanTodayDateString();
        const items = (res.results || []).map((r) => {
          const sameAddressCount = Number(r.same_address_count || 1);
          const isLetterBounced = Boolean(
            r.last_bounce_at &&
              (!r.last_letter_at || r.last_bounce_at >= r.last_letter_at)
          );
          return {
            taxId: r.tax_id,
            name: r.name || r.tax_id,
            companyType: r.company_type || '公司',
            city: r.city || '',
            address: r.address || '',
            representative: r.representative || '',
            capital: Number(r.capital || 0),
            setupDate: r.setup_date || '',
            score: Number(r.score || 0),
            sameAddressCount,
            isLikelyBusinessCenter: sameAddressCount >= BUSINESS_CENTER_THRESHOLD,
            status: r.status,
            recommendedServices: safeJsonParse<string[]>(r.recommended_services, []),
            recommendedReasons: safeJsonParse<string[]>(r.recommended_reasons, []),
            pendingDecisions: safeJsonParse<string[]>(r.pending_decisions, []),
            nextStep: r.next_step,
            nextStepDate: r.next_step_date || '',
            ownerName: r.owner_name,
            notes: r.notes,
            email: r.email,
            phone: r.phone,
            website: r.website,
            contactCount: Number(r.contact_count || 0),
            lastContactAt: r.last_contact_at || '',
            letterSentDate: r.last_letter_at ? r.last_letter_at.slice(0, 10) : '',
            isLetterBounced,
            marketingConsent: Boolean(r.marketing_consent),
            updatedAt: r.updated_at,
            isOverdue: Boolean(
              r.next_step_date &&
                r.next_step_date < todayStr &&
                !['已成交', '暫無需求', '拒收'].includes(r.status)
            ),
          };
        });

        return jsonResponse({ ok: true, items }, 200, cors.headers);
      }

      // 2g. GET /api/leads/:taxId -> 客戶頁完整資料
      const leadDetailMatch = /^\/api\/leads\/(\d{8})$/.exec(path);
      if (leadDetailMatch && method === 'GET') {
        const taxId = leadDetailMatch[1];
        const [company, lead, activitiesRes, inquiriesRes, sup, cust] =
          await Promise.all([
            env.DB.prepare('SELECT * FROM companies WHERE tax_id = ? LIMIT 1')
              .bind(taxId)
              .first<{
                tax_id: string;
                name: string;
                company_type: string;
                city: string;
                address: string;
                representative: string;
                capital: number;
                setup_date: string;
                setup_month: string;
                score: number;
              }>(),
            env.DB.prepare('SELECT * FROM leads WHERE tax_id = ? LIMIT 1')
              .bind(taxId)
              .first<{
                tax_id: string;
                status: string;
                recommended_services: string;
                recommended_reasons: string;
                pending_decisions: string;
                next_step: string;
                next_step_date: string | null;
                owner_name: string;
                notes: string;
                email: string;
                phone: string;
                website: string;
                business_items: string;
                company_status: string;
                enriched_at: string | null;
                demand_found: number;
                contact_count: number;
                last_contact_at: string | null;
                marketing_consent: number;
                created_at: string;
                updated_at: string;
              }>(),
            env.DB.prepare(
              'SELECT id, tax_id, activity_date, type, content, owner_name, created_at FROM activities WHERE tax_id = ? ORDER BY activity_date DESC, id DESC LIMIT 100'
            )
              .bind(taxId)
              .all(),
            env.DB.prepare(
              'SELECT * FROM inquiries WHERE tax_id = ? ORDER BY submitted_at DESC LIMIT 20'
            )
              .bind(taxId)
              .all(),
            env.DB.prepare('SELECT key, reason FROM suppressions WHERE key = ? LIMIT 1')
              .bind(taxId)
              .first<{ key: string; reason: string }>(),
            env.DB.prepare('SELECT tax_id FROM customers WHERE tax_id = ? LIMIT 1')
              .bind(taxId)
              .first<{ tax_id: string }>(),
          ]);

        if (!company && !lead) {
          return jsonResponse(
            { ok: false, error: '找不到此企業資料' },
            404,
            cors.headers
          );
        }

        let sameAddressCount = 1;
        if (company?.address?.trim()) {
          const sameRow = await env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM companies WHERE address = ?'
          )
            .bind(company.address.trim())
            .first<{ cnt: number }>();
          sameAddressCount = Math.max(1, Number(sameRow?.cnt || 1));
        }

        const activitiesList = (activitiesRes.results || []).map(
          (a: Record<string, unknown>) => ({
            id: a.id,
            taxId: a.tax_id,
            activityDate: String(a.activity_date || ''),
            type: String(a.type || ''),
            content: String(a.content || ''),
            ownerName: String(a.owner_name || ''),
            createdAt: String(a.created_at || ''),
          })
        );
        const latestLetterAct = activitiesList.find((a) => a.type === '寄紙本');
        const latestBounceAct = activitiesList.find((a) => a.type === '退件');
        const isLetterBounced = Boolean(
          latestBounceAct &&
            (!latestLetterAct ||
              latestBounceAct.activityDate >= latestLetterAct.activityDate)
        );

        return jsonResponse(
          {
            ok: true,
            company: company
              ? {
                  taxId: company.tax_id,
                  name: company.name,
                  companyType: company.company_type,
                  city: company.city,
                  address: company.address,
                  representative: company.representative,
                  capital: Number(company.capital || 0),
                  setupDate: company.setup_date,
                  setupMonth: company.setup_month,
                  score: Number(company.score || 0),
                  sameAddressCount,
                  isLikelyBusinessCenter:
                    sameAddressCount >= BUSINESS_CENTER_THRESHOLD,
                }
              : null,
            lead: lead
              ? {
                  taxId: lead.tax_id,
                  status: lead.status,
                  recommendedServices: safeJsonParse<string[]>(
                    lead.recommended_services,
                    []
                  ),
                  recommendedReasons: safeJsonParse<string[]>(
                    lead.recommended_reasons,
                    []
                  ),
                  pendingDecisions: safeJsonParse<string[]>(
                    lead.pending_decisions,
                    []
                  ),
                  nextStep: lead.next_step,
                  nextStepDate: lead.next_step_date || '',
                  ownerName: lead.owner_name,
                  notes: lead.notes,
                  email: lead.email,
                  phone: lead.phone,
                  website: lead.website,
                  businessItems: safeJsonParse<Array<{ code: string; desc: string }>>(
                    lead.business_items,
                    []
                  ),
                  companyStatus: lead.company_status,
                  enrichedAt: lead.enriched_at || '',
                  demandFound: Boolean(lead.demand_found),
                  contactCount: Number(lead.contact_count || 0),
                  lastContactAt: lead.last_contact_at || '',
                  letterSentDate: latestLetterAct
                    ? latestLetterAct.activityDate.slice(0, 10)
                    : '',
                  isLetterBounced,
                  marketingConsent: Boolean(lead.marketing_consent),
                  createdAt: lead.created_at,
                  updatedAt: lead.updated_at,
                }
              : null,
            activities: activitiesList,
            inquiries: (inquiriesRes.results || []).map((i: Record<string, unknown>) => ({
              id: i.id,
              taxId: i.tax_id,
              requestedServices: safeJsonParse<string[]>(
                String(i.requested_services || '[]'),
                []
              ),
              timeline: i.timeline,
              replyMethod: i.reply_method,
              contactInfo: i.contact_info,
              consentThisReply: Boolean(i.consent_this_reply),
              consentFollowup: Boolean(i.consent_followup),
              optedOut: Boolean(i.opted_out),
              submittedAt: i.submitted_at,
              dueAt: i.due_at,
              claimedBy: i.claimed_by,
              firstReplyAt: i.first_reply_at,
              firstReplyNote: i.first_reply_note,
            })),
            isSuppressed: Boolean(sup),
            suppressionReason: sup?.reason || '',
            isCustomer: Boolean(cust),
          },
          200,
          cors.headers
        );
      }

      // 2h. PATCH /api/leads/:taxId -> 一鍵改狀態、下一步、日期、聯絡資訊、負責人
      if (leadDetailMatch && method === 'PATCH') {
        const taxId = leadDetailMatch[1];
        const body = (await request.json().catch(() => ({}))) as {
          status?: string;
          recommendedServices?: string[];
          recommendedReasons?: string[];
          pendingDecisions?: string[];
          nextStep?: string;
          nextStepDate?: string | null;
          ownerName?: string;
          notes?: string;
          email?: string;
          phone?: string;
          website?: string;
          businessItems?: Array<{ code: string; desc: string }>;
          companyStatus?: string;
          enrichedAt?: string;
          demandFound?: boolean;
          score?: number;
        };

        if (
          body.status !== undefined &&
          !(LEAD_STATUSES as readonly string[]).includes(body.status)
        ) {
          return jsonResponse(
            { ok: false, error: `無效的狀態：${body.status}` },
            400,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        const existing = await env.DB.prepare(
          'SELECT * FROM leads WHERE tax_id = ? LIMIT 1'
        )
          .bind(taxId)
          .first<Record<string, unknown>>();

        const nextStatus = body.status ?? String(existing?.status || '待查證');
        const nextServices =
          body.recommendedServices !== undefined
            ? JSON.stringify(body.recommendedServices)
            : String(existing?.recommended_services || '[]');
        const nextReasons =
          body.recommendedReasons !== undefined
            ? JSON.stringify(body.recommendedReasons)
            : String(existing?.recommended_reasons || '[]');
        const nextPending =
          body.pendingDecisions !== undefined
            ? JSON.stringify(body.pendingDecisions)
            : String(existing?.pending_decisions || '[]');
        const nextStep =
          body.nextStep !== undefined
            ? body.nextStep
            : String(existing?.next_step || '');
        const nextStepDate =
          body.nextStepDate !== undefined
            ? body.nextStepDate || null
            : (existing?.next_step_date as string | null) ?? null;
        const ownerName =
          body.ownerName !== undefined
            ? body.ownerName
            : String(existing?.owner_name || actorName || '');
        const notes =
          body.notes !== undefined ? body.notes : String(existing?.notes || '');
        const email =
          body.email !== undefined
            ? body.email.trim()
            : String(existing?.email || '');
        const phone =
          body.phone !== undefined
            ? body.phone.trim()
            : String(existing?.phone || '');
        const website =
          body.website !== undefined
            ? body.website.trim()
            : String(existing?.website || '');
        const businessItems =
          body.businessItems !== undefined
            ? JSON.stringify(body.businessItems)
            : String(existing?.business_items || '[]');
        const companyStatus =
          body.companyStatus !== undefined
            ? body.companyStatus
            : String(existing?.company_status || '');
        const enrichedAt =
          body.enrichedAt !== undefined
            ? body.enrichedAt
            : (existing?.enriched_at as string | null) ?? null;
        const demandFound =
          body.demandFound !== undefined
            ? body.demandFound
              ? 1
              : 0
            : Number(existing?.demand_found || 0);

        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `INSERT INTO leads
             (tax_id, status, recommended_services, recommended_reasons, pending_decisions,
              next_step, next_step_date, owner_name, notes, email, phone, website,
              business_items, company_status, enriched_at, demand_found, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(tax_id) DO UPDATE SET
               status = excluded.status,
               recommended_services = excluded.recommended_services,
               recommended_reasons = excluded.recommended_reasons,
               pending_decisions = excluded.pending_decisions,
               next_step = excluded.next_step,
               next_step_date = excluded.next_step_date,
               owner_name = excluded.owner_name,
               notes = excluded.notes,
               email = excluded.email,
               phone = excluded.phone,
               website = excluded.website,
               business_items = excluded.business_items,
               company_status = excluded.company_status,
               enriched_at = excluded.enriched_at,
               demand_found = excluded.demand_found,
               updated_at = excluded.updated_at`
          ).bind(
            taxId,
            nextStatus,
            nextServices,
            nextReasons,
            nextPending,
            nextStep,
            nextStepDate,
            ownerName,
            notes,
            email,
            phone,
            website,
            businessItems,
            companyStatus,
            enrichedAt,
            demandFound,
            nowIso,
            nowIso
          ),
        ];

        if (typeof body.score === 'number' && Number.isFinite(body.score)) {
          stmts.push(
            env.DB.prepare('UPDATE companies SET score = ? WHERE tax_id = ?').bind(
              Math.round(body.score),
              taxId
            )
          );
        }

        if (nextStatus === '已成交') {
          const comp = await env.DB.prepare(
            'SELECT name FROM companies WHERE tax_id = ? LIMIT 1'
          )
            .bind(taxId)
            .first<{ name: string }>();
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO customers (tax_id, name, created_at) VALUES (?, ?, ?)'
            ).bind(taxId, comp?.name || '', nowIso)
          );
        }

        await env.DB.batch(stmts);
        await recordD1Writes(env.DB, stmts.length);

        if (nextStatus === '拒收') {
          await addTaxIdToSuppressions(
            env.DB,
            taxId,
            `業務（${actorName || ownerName || '未知'}）標記拒收`,
            'status',
            nowIso,
            email
          );
        }

        return jsonResponse({ ok: true, taxId, status: nextStatus }, 200, cors.headers);
      }

      // 2i. POST /api/leads/:taxId/activities -> 一鍵新增跟進活動
      const activityMatch = /^\/api\/leads\/(\d{8})\/activities$/.exec(path);
      if (activityMatch && method === 'POST') {
        const taxId = activityMatch[1];
        const body = (await request.json().catch(() => ({}))) as {
          type?: string;
          content?: string;
          activityDate?: string;
          ownerName?: string;
        };

        const type = (body.type || '').trim();
        if (!(ACTIVITY_TYPES as readonly string[]).includes(type)) {
          return jsonResponse(
            {
              ok: false,
              error: `活動類型必須為：${ACTIVITY_TYPES.join('、')}`,
            },
            400,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        const activityDate = (body.activityDate || nowIso).trim();
        const content = (body.content || '').trim();
        const owner = (body.ownerName || actorName || '').trim();

        const res = await env.DB.prepare(
          'INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
          .bind(taxId, activityDate, type, content, owner, nowIso)
          .run();

        // 若尚未建立 lead，一併建立以免活動孤立
        await env.DB.prepare(
          `INSERT OR IGNORE INTO leads
           (tax_id, status, owner_name, created_at, updated_at)
           VALUES (?, '已聯絡', ?, ?, ?)`
        )
          .bind(taxId, owner, nowIso, nowIso)
          .run();

        await recordD1Writes(env.DB, 2);

        return jsonResponse(
          {
            ok: true,
            activity: {
              id: res.meta.last_row_id,
              taxId,
              activityDate,
              type,
              content,
              ownerName: owner,
              createdAt: nowIso,
            },
          },
          201,
          cors.headers
        );
      }

      // 2j. GET /api/inquiries -> 待回覆清單
      if (path === '/api/inquiries' && method === 'GET') {
        const statusParam = (url.searchParams.get('status') || 'pending').trim();
        const nowIso = new Date().toISOString();

        let where = 'i.opted_out = 0';
        if (statusParam === 'pending') {
          where = 'i.opted_out = 0 AND i.first_reply_at IS NULL';
        } else if (statusParam === 'replied') {
          where = 'i.opted_out = 0 AND i.first_reply_at IS NOT NULL';
        } else if (statusParam === 'all') {
          where = '1=1';
        }

        const res = await env.DB.prepare(
          `SELECT i.id, i.token, i.tax_id,
                  COALESCE(NULLIF(i.company_name, ''), c.name, i.tax_id) AS company_name,
                  i.requested_services, i.timeline, i.reply_method, i.contact_info,
                  i.consent_this_reply, i.consent_followup, i.opted_out,
                  i.submitted_at, i.due_at, i.claimed_by, i.claimed_at,
                  i.first_reply_at, i.first_reply_note,
                  l.status AS lead_status, l.marketing_consent
           FROM inquiries i
           LEFT JOIN companies c ON c.tax_id = i.tax_id
           LEFT JOIN leads l ON l.tax_id = i.tax_id
           WHERE ${where}
           ORDER BY i.first_reply_at IS NOT NULL ASC, i.due_at ASC
           LIMIT 200`
        ).all<Record<string, unknown>>();

        const items = (res.results || []).map((r) => ({
          id: Number(r.id),
          taxId: String(r.tax_id),
          companyName: String(r.company_name || r.tax_id),
          requestedServices: safeJsonParse<string[]>(
            String(r.requested_services || '[]'),
            []
          ),
          timeline: String(r.timeline || ''),
          replyMethod: String(r.reply_method || ''),
          contactInfo: String(r.contact_info || ''),
          consentThisReply: Boolean(r.consent_this_reply),
          consentFollowup: Boolean(r.consent_followup),
          optedOut: Boolean(r.opted_out),
          submittedAt: String(r.submitted_at),
          dueAt: String(r.due_at),
          claimedBy: (r.claimed_by as string | null) ?? null,
          claimedAt: (r.claimed_at as string | null) ?? null,
          firstReplyAt: (r.first_reply_at as string | null) ?? null,
          firstReplyNote: String(r.first_reply_note || ''),
          leadStatus: (r.lead_status as string | null) ?? null,
          marketingConsent: Boolean(r.marketing_consent),
          isOverdue: !r.first_reply_at && !r.opted_out && nowIso > String(r.due_at),
        }));

        return jsonResponse({ ok: true, items }, 200, cors.headers);
      }

      // 2k. POST /api/inquiries/:id/claim -> 「我來回」原子認領（兩人同時按只有一人成功）
      const claimMatch = /^\/api\/inquiries\/(\d+)\/claim$/.exec(path);
      if (claimMatch && method === 'POST') {
        const inquiryId = Number(claimMatch[1]);
        const body = (await request.json().catch(() => ({}))) as {
          salesRep?: string;
        };
        const repName = (body.salesRep || actorName || '').trim();
        if (!repName) {
          return jsonResponse(
            { ok: false, error: '請先選擇您的業務名字再認領' },
            400,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        const updateRes = await env.DB.prepare(
          'UPDATE inquiries SET claimed_by = ?, claimed_at = ? WHERE id = ? AND claimed_by IS NULL'
        )
          .bind(repName, nowIso, inquiryId)
          .run();

        if (Number(updateRes.meta.changes || 0) === 1) {
          // 同時若對應 lead 尚無負責人，自動指派給認領業務
          const inq = await env.DB.prepare(
            'SELECT tax_id FROM inquiries WHERE id = ? LIMIT 1'
          )
            .bind(inquiryId)
            .first<{ tax_id: string }>();
          if (inq?.tax_id) {
            await env.DB.prepare(
              "UPDATE leads SET owner_name = ? WHERE tax_id = ? AND (owner_name IS NULL OR owner_name = '')"
            )
              .bind(repName, inq.tax_id)
              .run();
          }
          await recordD1Writes(env.DB, 2);
          return jsonResponse(
            { ok: true, id: inquiryId, claimedBy: repName, claimedAt: nowIso },
            200,
            cors.headers
          );
        }

        const current = await env.DB.prepare(
          'SELECT id, claimed_by, claimed_at FROM inquiries WHERE id = ? LIMIT 1'
        )
          .bind(inquiryId)
          .first<{ id: number; claimed_by: string | null; claimed_at: string | null }>();

        if (!current) {
          return jsonResponse(
            { ok: false, error: '找不到此筆問卷詢問' },
            404,
            cors.headers
          );
        }

        if (current.claimed_by === repName) {
          return jsonResponse(
            {
              ok: true,
              id: inquiryId,
              claimedBy: current.claimed_by,
              claimedAt: current.claimed_at,
            },
            200,
            cors.headers
          );
        }

        return jsonResponse(
          {
            ok: false,
            code: 'ALREADY_CLAIMED',
            error: `已被「${current.claimed_by}」搶先認領`,
            claimedBy: current.claimed_by,
          },
          409,
          cors.headers
        );
      }

      // 2l. POST /api/inquiries/:id/reply -> 登記已回覆（首答時間 + 寫入活動紀錄 + 嚴守持續行銷同意規則）
      const replyMatch = /^\/api\/inquiries\/(\d+)\/reply$/.exec(path);
      if (replyMatch && method === 'POST') {
        const inquiryId = Number(replyMatch[1]);
        const body = (await request.json().catch(() => ({}))) as {
          note?: string;
          salesRep?: string;
        };
        const repName = (body.salesRep || actorName || '').trim();
        const note = (body.note || '').trim();
        const nowIso = new Date().toISOString();

        const inq = await env.DB.prepare(
          'SELECT id, tax_id, claimed_by, consent_this_reply, consent_followup FROM inquiries WHERE id = ? LIMIT 1'
        )
          .bind(inquiryId)
          .first<{
            id: number;
            tax_id: string;
            claimed_by: string | null;
            consent_this_reply: number;
            consent_followup: number;
          }>();

        if (!inq) {
          return jsonResponse(
            { ok: false, error: '找不到此筆詢問' },
            404,
            cors.headers
          );
        }

        const effectiveOwner = inq.claimed_by || repName || '業務';
        const marketingWarning =
          Number(inq.consent_followup) === 0
            ? '（僅同意本次回覆，不可轉持續行銷）'
            : '';

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE inquiries
             SET first_reply_at = COALESCE(first_reply_at, ?),
                 first_reply_note = ?,
                 claimed_by = COALESCE(claimed_by, ?),
                 claimed_at = COALESCE(claimed_at, ?)
             WHERE id = ?`
          ).bind(nowIso, note, effectiveOwner, nowIso, inquiryId),
          env.DB.prepare(
            `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
             VALUES (?, ?, '回覆', ?, ?, ?)`
          ).bind(
            inq.tax_id,
            nowIso,
            `完成問卷首次回覆${note ? `：${note}` : ''}${marketingWarning}`,
            effectiveOwner,
            nowIso
          ),
        ]);
        await recordD1Writes(env.DB, 2);

        return jsonResponse(
          {
            ok: true,
            id: inquiryId,
            firstReplyAt: nowIso,
            claimedBy: effectiveOwner,
            allowOngoingMarketing: Boolean(inq.consent_followup),
          },
          200,
          cors.headers
        );
      }

      // 2m. POST /api/invitations/tokens -> 產生多家企業邀請函專屬問卷與拒收 QR 連結（自動排除拒收與既有客戶）
      if (path === '/api/invitations/tokens' && method === 'POST') {
        const savedSharedForInv = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const contactForInv = resolveEffectiveCompanyContact(env, savedSharedForInv);
        if (!isCompanyContactComplete(contactForInv)) {
          return jsonResponse(
            { ok: false, error: MISSING_COMPANY_CONTACT_ERROR },
            400,
            cors.headers
          );
        }

        const body = (await request.json().catch(() => ({}))) as {
          taxIds?: string[];
          channel?: 'letter' | 'email';
          pwaBaseUrl?: string;
        };
        const taxIds = Array.isArray(body.taxIds)
          ? Array.from(new Set(body.taxIds.map((t) => String(t || '').trim()).filter(Boolean)))
          : [];

        if (taxIds.length === 0 || taxIds.length > 200) {
          return jsonResponse(
            { ok: false, error: '單批請選擇 1～200 家企業' },
            400,
            cors.headers
          );
        }

        const placeholders = taxIds.map(() => '?').join(',');
        const [supRes, custRes, optOutLeadsRes] = await Promise.all([
          env.DB.prepare(
            `SELECT key FROM suppressions WHERE key IN (${placeholders})`
          )
            .bind(...taxIds)
            .all<{ key: string }>(),
          env.DB.prepare(
            `SELECT tax_id FROM customers WHERE tax_id IN (${placeholders})`
          )
            .bind(...taxIds)
            .all<{ tax_id: string }>(),
          env.DB.prepare(
            `SELECT tax_id FROM leads WHERE tax_id IN (${placeholders}) AND status = '拒收'`
          )
            .bind(...taxIds)
            .all<{ tax_id: string }>(),
        ]);

        const excludedSet = new Set<string>([
          ...(supRes.results || []).map((r) => r.key),
          ...(custRes.results || []).map((r) => r.tax_id),
          ...(optOutLeadsRes.results || []).map((r) => r.tax_id),
        ]);

        const workerBaseUrl = `${url.protocol}//${url.host}`;
        const pwaBase = (body.pwaBaseUrl || env.PWA_BASE_URL || '')
          .trim()
          .replace(/\/+$/, '');
        const channel = body.channel === 'email' ? 'email' : 'letter';
        const nowIso = new Date().toISOString();

        const tokens: Record<
          string,
          { token: string; surveyUrl: string; workerSurveyUrl: string; unsubscribeUrl: string }
        > = {};
        const stmts: D1PreparedStatement[] = [];

        for (const taxId of taxIds) {
          if (excludedSet.has(taxId)) continue;
          const token = randomToken(16);
          const sig = await generateTaxIdSignature(env.LINK_SECRET, taxId);
          const workerSurveyUrl = `${workerBaseUrl}/q/${encodeURIComponent(token)}`;
          const surveyUrl = pwaBase
            ? `${pwaBase}/#/q/${encodeURIComponent(token)}`
            : workerSurveyUrl;
          const unsubscribeUrl = `${workerBaseUrl}/u?id=${encodeURIComponent(taxId)}&sig=${encodeURIComponent(sig)}`;

          tokens[taxId] = { token, surveyUrl, workerSurveyUrl, unsubscribeUrl };
          stmts.push(
            env.DB.prepare(
              'INSERT INTO invite_tokens (token, tax_id, channel, created_at) VALUES (?, ?, ?, ?)'
            ).bind(token, taxId, channel, nowIso)
          );
        }

        for (let i = 0; i < stmts.length; i += 40) {
          await env.DB.batch(stmts.slice(i, i + 40));
        }
        await recordD1Writes(env.DB, stmts.length);

        return jsonResponse(
          {
            ok: true,
            tokens,
            excludedTaxIds: Array.from(excludedSet),
          },
          200,
          cors.headers
        );
      }

      // 2n. POST /api/invitations/mark-letter-sent -> 紙本邀請函一鍵標記「已寄紙本」並記錄寄出日期
      if (path === '/api/invitations/mark-letter-sent' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          taxIds?: string[];
          sentDate?: string;
        };
        const taxIds = Array.isArray(body.taxIds)
          ? Array.from(new Set(body.taxIds.map((t) => String(t || '').trim()).filter(Boolean)))
          : [];
        if (taxIds.length === 0) {
          return jsonResponse({ ok: false, error: '未提供統編' }, 400, cors.headers);
        }

        const nowIso = new Date().toISOString();
        const sentDate =
          body.sentDate && /^\d{4}-\d{2}-\d{2}$/.test(body.sentDate.trim())
            ? body.sentDate.trim()
            : getTaiwanTodayDateString();
        const activityDateIso =
          sentDate === getTaiwanTodayDateString()
            ? nowIso
            : `${sentDate}T09:00:00.000Z`;

        const stmts: D1PreparedStatement[] = [];
        for (const taxId of taxIds.slice(0, 100)) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO leads
               (tax_id, status, owner_name, contact_count, last_contact_at, created_at, updated_at)
               VALUES (?, '已寄紙本', ?, 1, ?, ?, ?)
               ON CONFLICT(tax_id) DO UPDATE SET
                 status = CASE WHEN status IN ('已成交', '拒收') THEN status ELSE '已寄紙本' END,
                 contact_count = contact_count + 1,
                 last_contact_at = excluded.last_contact_at,
                 updated_at = excluded.updated_at`
            ).bind(taxId, actorName || '', activityDateIso, nowIso, nowIso),
            env.DB.prepare(
              `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
               VALUES (?, ?, '寄紙本', ?, ?, ?)`
            ).bind(
              taxId,
              activityDateIso,
              `已寄出紙本邀請函（寄出日期：${sentDate}，含問卷與拒收 QR 碼）`,
              actorName || '業務',
              nowIso
            )
          );
        }

        for (let i = 0; i < stmts.length; i += 40) {
          await env.DB.batch(stmts.slice(i, i + 40));
        }
        await recordD1Writes(env.DB, stmts.length * 2);

        return jsonResponse(
          { ok: true, count: taxIds.length, sentDate },
          200,
          cors.headers
        );
      }

      // 2n-2. POST /api/invitations/mark-letter-bounced -> 登記紙本退件（自動標示退件並移至「待查證」）
      if (path === '/api/invitations/mark-letter-bounced' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          taxIds?: string[];
          reason?: string;
          bouncedDate?: string;
        };
        const taxIds = Array.isArray(body.taxIds)
          ? Array.from(new Set(body.taxIds.map((t) => String(t || '').trim()).filter(Boolean)))
          : [];
        if (taxIds.length === 0) {
          return jsonResponse({ ok: false, error: '未提供統編' }, 400, cors.headers);
        }

        const nowIso = new Date().toISOString();
        const bouncedDate =
          body.bouncedDate && /^\d{4}-\d{2}-\d{2}$/.test(body.bouncedDate.trim())
            ? body.bouncedDate.trim()
            : getTaiwanTodayDateString();
        const reason = String(body.reason || '').trim();
        const actContent = `紙本邀請函退件（退件日期：${bouncedDate}${
          reason ? `｜原因：${reason}` : ''
        }），已自動標示退件並移至「待查證」`;

        const stmts: D1PreparedStatement[] = [];
        for (const taxId of taxIds.slice(0, 100)) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO leads
               (tax_id, status, next_step, owner_name, notes, created_at, updated_at)
               VALUES (?, '待查證', '紙本退件：查證新地址或公司電話', ?, ?, ?, ?)
               ON CONFLICT(tax_id) DO UPDATE SET
                 status = CASE WHEN status IN ('已成交', '拒收') THEN status ELSE '待查證' END,
                 next_step = '紙本退件：查證新地址或公司電話',
                 notes = CASE
                   WHEN notes = '' THEN excluded.notes
                   WHEN instr(notes, excluded.notes) > 0 THEN notes
                   ELSE excluded.notes || char(10) || notes
                 END,
                 updated_at = excluded.updated_at`
            ).bind(
              taxId,
              actorName || '',
              `[紙本退件 ${bouncedDate}]${reason ? ` ${reason}` : ''}`,
              nowIso,
              nowIso
            ),
            env.DB.prepare(
              `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
               VALUES (?, ?, '退件', ?, ?, ?)`
            ).bind(taxId, nowIso, actContent, actorName || '業務', nowIso)
          );
        }

        for (let i = 0; i < stmts.length; i += 40) {
          await env.DB.batch(stmts.slice(i, i + 40));
        }
        await recordD1Writes(env.DB, stmts.length * 2);

        return jsonResponse(
          { ok: true, count: taxIds.length, bouncedDate },
          200,
          cors.headers
        );
      }

      // 2o. POST /api/import/companies -> 分批匯入公司/行號名單（嚴守 D1 免費額度、自動續傳、絕不覆蓋 leads）
      if (path === '/api/import/companies' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          jobId?: string;
          fileName?: string;
          totalRows?: number;
          processedSoFar?: number;
          rows?: Array<{
            taxId: string;
            name: string;
            companyType: string;
            city: string;
            address: string;
            representative: string;
            capital: number;
            setupDate: string;
            score: number;
          }>;
        };

        const rows = Array.isArray(body.rows) ? body.rows : [];
        if (rows.length === 0) {
          return jsonResponse({ ok: true, processed: 0 }, 200, cors.headers);
        }
        if (rows.length > 250) {
          return jsonResponse(
            { ok: false, error: '單批最多 250 筆以符合 D1 每次執行查詢限制' },
            400,
            cors.headers
          );
        }

        const quota = await getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT);
        const estimatedWrites = rows.length * COMPANIES_WRITES_PER_ROW + 4;
        const nowIso = new Date().toISOString();

        if (quota.remainingWrites < estimatedWrites) {
          if (body.jobId) {
            await env.DB.prepare(
              `INSERT INTO import_checkpoints
               (job_id, file_name, total_rows, processed_rows, status, updated_at)
               VALUES (?, ?, ?, ?, 'paused_quota', ?)
               ON CONFLICT(job_id) DO UPDATE SET
                 processed_rows = excluded.processed_rows,
                 status = 'paused_quota',
                 updated_at = excluded.updated_at`
            )
              .bind(
                body.jobId,
                body.fileName || 'gov-csv',
                Number(body.totalRows || rows.length),
                Number(body.processedSoFar || 0),
                nowIso
              )
              .run();
          }
          return jsonResponse(
            {
              ok: false,
              code: 'D1_DAILY_QUOTA_EXCEEDED',
              error: D1_QUOTA_ERROR_MESSAGE,
              quota,
            },
            429,
            cors.headers
          );
        }

        // 多列 INSERT：每條 SQL 9 筆 × 10 欄位 = 90 bind params (<= 100)，最多 28 條 SQL (<= 50)
        const CHUNK_SIZE = 9;
        const stmts: D1PreparedStatement[] = [];
        for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
          const chunk = rows.slice(i, i + CHUNK_SIZE);
          const valuePlaceholders = chunk
            .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .join(', ');
          const params: unknown[] = [];
          for (const r of chunk) {
            const setupDate = String(r.setupDate || '').trim();
            const setupMonth = setupDate.length >= 7 ? setupDate.slice(0, 7) : '';
            params.push(
              String(r.taxId || '').trim(),
              String(r.name || '').trim(),
              r.companyType === '行號' ? '行號' : '公司',
              String(r.city || '未知縣市').trim(),
              String(r.address || '').trim(),
              String(r.representative || '').trim(),
              Math.round(Number(r.capital || 0)),
              setupDate,
              setupMonth,
              Math.round(Number(r.score || 0))
            );
          }

          stmts.push(
            env.DB.prepare(
              `INSERT INTO companies
               (tax_id, name, company_type, city, address, representative, capital, setup_date, setup_month, score)
               VALUES ${valuePlaceholders}
               ON CONFLICT(tax_id) DO UPDATE SET
                 name = excluded.name,
                 company_type = excluded.company_type,
                 city = excluded.city,
                 address = excluded.address,
                 representative = excluded.representative,
                 capital = excluded.capital,
                 setup_date = excluded.setup_date,
                 setup_month = excluded.setup_month,
                 score = excluded.score`
            ).bind(...params)
          );
        }

        const nextProcessed = Number(body.processedSoFar || 0) + rows.length;
        const totalRows = Number(body.totalRows || nextProcessed);
        const checkpointStatus =
          nextProcessed >= totalRows ? 'completed' : 'in_progress';

        if (body.jobId) {
          stmts.push(
            env.DB.prepare(
              `INSERT INTO import_checkpoints
               (job_id, file_name, total_rows, processed_rows, status, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(job_id) DO UPDATE SET
                 processed_rows = excluded.processed_rows,
                 total_rows = excluded.total_rows,
                 status = excluded.status,
                 updated_at = excluded.updated_at`
            ).bind(
              body.jobId,
              body.fileName || 'gov-csv',
              totalRows,
              nextProcessed,
              checkpointStatus,
              nowIso
            )
          );
        }

        const batchResults = await env.DB.batch(stmts);
        let measuredWrites = 0;
        for (const r of batchResults) {
          measuredWrites += Number(
            (r.meta as { rows_written?: number } | undefined)?.rows_written || 0
          );
        }
        const actualWrites = Math.max(
          measuredWrites,
          rows.length * COMPANIES_WRITES_PER_ROW + (body.jobId ? 2 : 0)
        );
        await recordD1Writes(env.DB, actualWrites);
        const nextQuota = await getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT);

        return jsonResponse(
          {
            ok: true,
            processed: rows.length,
            processedSoFar: nextProcessed,
            status: checkpointStatus,
            quota: nextQuota,
          },
          200,
          cors.headers
        );
      }

      // 2p. GET /api/import/checkpoints
      if (path === '/api/import/checkpoints' && method === 'GET') {
        const res = await env.DB.prepare(
          'SELECT * FROM import_checkpoints ORDER BY updated_at DESC LIMIT 30'
        ).all();
        return jsonResponse(
          { ok: true, checkpoints: res.results || [] },
          200,
          cors.headers
        );
      }

      // 2p-2. GET /api/import/sync-status -> 查詢政府最新月份自動同步狀態
      if (path === '/api/import/sync-status' && method === 'GET') {
        const [syncState, quota] = await Promise.all([
          getGovSyncState(env.DB),
          getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT),
        ]);
        return jsonResponse(
          { ok: true, syncState, quota },
          200,
          cors.headers
        );
      }

      // 2p-3. POST /api/import/sync-latest -> 一鍵同步政府最新月份（6047 公司＋6668 商業）
      if (path === '/api/import/sync-latest' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          forceCheck?: boolean;
          maxRows?: number;
        };
        const result = await runGovSyncTick({
          db: env.DB,
          configuredWriteLimit: env.D1_DAILY_WRITE_LIMIT,
          forceCheck: body.forceCheck !== false,
          maxRows: body.maxRows || 252,
        });
        const status = result.action === 'paused_quota' ? 429 : result.ok ? 200 : 502;
        return jsonResponse(
          {
            ...result,
            code: result.action === 'paused_quota' ? 'D1_DAILY_QUOTA_EXCEEDED' : undefined,
            error: result.action === 'paused_quota' ? result.message : undefined,
          },
          status,
          cors.headers
        );
      }

      // 2q. POST /api/import/legacy -> 舊版 IndexedDB / JSON 備份分批自動搬遷至 D1
      if (path === '/api/import/legacy' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          companies?: Array<{
            taxId: string;
            name: string;
            companyType?: string;
            city?: string;
            address?: string;
            representative?: string;
            capital?: number;
            setupDate?: string;
            score?: number;
          }>;
          leads?: Array<{
            taxId: string;
            oldStatus?: string;
            status?: string;
            recommendedServices?: string[];
            recommendedReasons?: string[];
            pendingDecisions?: string[];
            nextStep?: string;
            nextStepDate?: string;
            ownerName?: string;
            notes?: string;
            email?: string;
            phone?: string;
            website?: string;
            businessItems?: Array<{ code: string; desc: string }>;
            companyStatus?: string;
            enrichedAt?: string;
            demandFound?: boolean;
            contactCount?: number;
            lastContactAt?: string;
          }>;
          activities?: Array<{
            taxId: string;
            activityDate: string;
            type: string;
            content: string;
            ownerName?: string;
          }>;
          suppressions?: Array<{
            key: string;
            type: 'taxId' | 'email';
            reason?: string;
            source?: string;
            at?: string;
          }>;
          customers?: Array<{
            taxId: string;
            name?: string;
            at?: string;
          }>;
        };

        const companies = Array.isArray(body.companies) ? body.companies : [];
        const leads = Array.isArray(body.leads) ? body.leads : [];
        const activities = Array.isArray(body.activities) ? body.activities : [];
        const suppressions = Array.isArray(body.suppressions) ? body.suppressions : [];
        const customers = Array.isArray(body.customers) ? body.customers : [];

        const totalWrites =
          companies.length +
          leads.length +
          activities.length +
          suppressions.length +
          customers.length;

        const quota = await getD1QuotaStatus(env.DB, env.D1_DAILY_WRITE_LIMIT);
        if (quota.remainingWrites < totalWrites) {
          return jsonResponse(
            {
              ok: false,
              code: 'D1_DAILY_QUOTA_EXCEEDED',
              error: D1_QUOTA_ERROR_MESSAGE,
              quota,
            },
            429,
            cors.headers
          );
        }

        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];

        // 1. Companies (9 rows per multi-row INSERT)
        for (let i = 0; i < companies.length; i += 9) {
          const chunk = companies.slice(i, i + 9);
          const ph = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
          const params: unknown[] = [];
          for (const c of chunk) {
            const sd = String(c.setupDate || '').trim();
            params.push(
              String(c.taxId || '').trim(),
              String(c.name || '').trim(),
              c.companyType === '行號' ? '行號' : '公司',
              String(c.city || '未知縣市').trim(),
              String(c.address || '').trim(),
              String(c.representative || '').trim(),
              Math.round(Number(c.capital || 0)),
              sd,
              sd.length >= 7 ? sd.slice(0, 7) : '',
              Math.round(Number(c.score || 0))
            );
          }
          stmts.push(
            env.DB.prepare(
              `INSERT INTO companies
               (tax_id, name, company_type, city, address, representative, capital, setup_date, setup_month, score)
               VALUES ${ph}
               ON CONFLICT(tax_id) DO UPDATE SET
                 name = excluded.name,
                 company_type = excluded.company_type,
                 city = excluded.city,
                 address = excluded.address,
                 representative = excluded.representative,
                 capital = excluded.capital,
                 setup_date = excluded.setup_date,
                 setup_month = excluded.setup_month,
                 score = excluded.score`
            ).bind(...params)
          );
        }

        // 2. Leads (auto map 14 -> 7, fallback 待查證; 不覆蓋 D1 已有紀錄)
        for (const l of leads) {
          const taxId = String(l.taxId || '').trim();
          if (!taxId) continue;
          const mappedStatus = mapLegacyStatus(l.status || l.oldStatus);
          stmts.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO leads
               (tax_id, status, recommended_services, recommended_reasons, pending_decisions,
                next_step, next_step_date, owner_name, notes, email, phone, website,
                business_items, company_status, enriched_at, demand_found,
                contact_count, last_contact_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              taxId,
              mappedStatus,
              JSON.stringify(l.recommendedServices || []),
              JSON.stringify(l.recommendedReasons || []),
              JSON.stringify(l.pendingDecisions || []),
              String(l.nextStep || ''),
              l.nextStepDate || null,
              String(l.ownerName || actorName || ''),
              String(l.notes || ''),
              String(l.email || ''),
              String(l.phone || ''),
              String(l.website || ''),
              JSON.stringify(l.businessItems || []),
              String(l.companyStatus || ''),
              l.enrichedAt || null,
              l.demandFound ? 1 : 0,
              Number(l.contactCount || 0),
              l.lastContactAt || null,
              nowIso,
              nowIso
            )
          );
        }

        // 3. Activities
        for (const a of activities) {
          const taxId = String(a.taxId || '').trim();
          if (!taxId) continue;
          const type = (ACTIVITY_TYPES as readonly string[]).includes(a.type)
            ? a.type
            : '回覆';
          stmts.push(
            env.DB.prepare(
              `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            ).bind(
              taxId,
              String(a.activityDate || nowIso),
              type,
              String(a.content || ''),
              String(a.ownerName || actorName || '舊資料搬遷'),
              nowIso
            )
          );
        }

        // 4. Suppressions
        for (const s of suppressions) {
          const key = String(s.key || '').trim();
          if (!key) continue;
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO suppressions (key, type, reason, source, created_at) VALUES (?, ?, ?, ?, ?)'
            ).bind(
              s.type === 'email' ? key.toLowerCase() : key,
              s.type === 'email' ? 'email' : 'taxId',
              String(s.reason || '舊資料搬遷拒收'),
              String(s.source || 'manual'),
              String(s.at || nowIso)
            )
          );
        }

        // 5. Customers
        for (const c of customers) {
          const taxId = String(c.taxId || '').trim();
          if (!taxId) continue;
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO customers (tax_id, name, created_at) VALUES (?, ?, ?)'
            ).bind(taxId, String(c.name || ''), String(c.at || nowIso))
          );
        }

        // 每次 batch 最多 35 條 SQL（保持在 50 限制內）
        for (let i = 0; i < stmts.length; i += 35) {
          await env.DB.batch(stmts.slice(i, i + 35));
        }
        await recordD1Writes(env.DB, totalWrites);

        return jsonResponse(
          {
            ok: true,
            migrated: {
              companies: companies.length,
              leads: leads.length,
              activities: activities.length,
              suppressions: suppressions.length,
              customers: customers.length,
            },
          },
          200,
          cors.headers
        );
      }

      // 2r. GET / PUT /api/settings（含業務名單 salesReps）
      if (path === '/api/settings' && method === 'GET') {
        const [salesReps, sharedSettings, supCnt, custCnt] = await Promise.all([
          getConfigJson<string[]>(env.DB, 'salesReps', DEFAULT_SALES_REPS),
          getConfigJson<Record<string, unknown>>(env.DB, 'sharedSettings', {}),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM suppressions').first<{ cnt: number }>(),
          env.DB.prepare('SELECT COUNT(*) AS cnt FROM customers').first<{ cnt: number }>(),
        ]);

        const effectiveContact = resolveEffectiveCompanyContact(env, sharedSettings);
        const mergedSharedSettings = {
          ...effectiveContact,
          ...sharedSettings,
        };

        return jsonResponse(
          {
            ok: true,
            salesReps,
            sharedSettings: mergedSharedSettings,
            counts: {
              suppressions: Number(supCnt?.cnt || 0),
              customers: Number(custCnt?.cnt || 0),
            },
          },
          200,
          cors.headers
        );
      }

      if (path === '/api/settings' && method === 'PUT') {
        const body = (await request.json().catch(() => ({}))) as {
          salesReps?: string[];
          sharedSettings?: Record<string, unknown>;
        };
        const stmts: D1PreparedStatement[] = [];

        if (Array.isArray(body.salesReps)) {
          const cleaned = Array.from(
            new Set(body.salesReps.map((s) => String(s || '').trim()).filter(Boolean))
          );
          if (cleaned.length > 0) {
            stmts.push(
              env.DB.prepare(
                'INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)'
              ).bind('salesReps', JSON.stringify(cleaned))
            );
          }
        }
        if (body.sharedSettings && typeof body.sharedSettings === 'object') {
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)'
            ).bind('sharedSettings', JSON.stringify(body.sharedSettings))
          );
        }

        if (stmts.length > 0) {
          await env.DB.batch(stmts);
          await recordD1Writes(env.DB, stmts.length);
        }

        const [salesReps, sharedSettings] = await Promise.all([
          getConfigJson<string[]>(env.DB, 'salesReps', DEFAULT_SALES_REPS),
          getConfigJson<Record<string, unknown>>(env.DB, 'sharedSettings', {}),
        ]);

        return jsonResponse(
          { ok: true, salesReps, sharedSettings },
          200,
          cors.headers
        );
      }

      // 2s. POST /api/suppressions/bulk & POST /api/customers/bulk
      if (path === '/api/suppressions/bulk' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          items?: string[];
        };
        const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        for (const raw of items) {
          const val = String(raw || '').trim();
          if (!val) continue;
          const isEmail = val.includes('@');
          const key = isEmail ? val.toLowerCase() : val.padStart(8, '0');
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO suppressions (key, type, reason, source, created_at) VALUES (?, ?, ?, ?, ?)'
            ).bind(key, isEmail ? 'email' : 'taxId', '手動批次匯入拒收', 'manual', nowIso)
          );
          if (!isEmail) {
            stmts.push(
              env.DB.prepare(
                "UPDATE leads SET status = '拒收', marketing_consent = 0, updated_at = ? WHERE tax_id = ?"
              ).bind(nowIso, key)
            );
          }
        }
        for (let i = 0; i < stmts.length; i += 35) {
          await env.DB.batch(stmts.slice(i, i + 35));
        }
        await recordD1Writes(env.DB, stmts.length);
        return jsonResponse({ ok: true, count: items.length }, 200, cors.headers);
      }

      if (path === '/api/customers/bulk' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          taxIds?: string[];
        };
        const taxIds = Array.isArray(body.taxIds) ? body.taxIds.slice(0, 200) : [];
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        for (const raw of taxIds) {
          const cleaned = String(raw || '').trim();
          if (!/^\d{7,8}$/.test(cleaned)) continue;
          const taxId = cleaned.padStart(8, '0');
          stmts.push(
            env.DB.prepare(
              'INSERT OR REPLACE INTO customers (tax_id, name, created_at) VALUES (?, ?, ?)'
            ).bind(taxId, '', nowIso)
          );
        }
        for (let i = 0; i < stmts.length; i += 35) {
          await env.DB.batch(stmts.slice(i, i + 35));
        }
        await recordD1Writes(env.DB, stmts.length);
        return jsonResponse({ ok: true, count: stmts.length }, 200, cors.headers);
      }

      // ================================================================
      // 三、既有相容端點：/send、/sign、/sync、/gcis
      // ================================================================

      // POST /send {taxId,to,subject,text}
      if (path === '/send' && method === 'POST') {
        const savedSharedForSend = await getConfigJson<Record<string, unknown>>(
          env.DB,
          'sharedSettings',
          {}
        );
        const contactForSend = resolveEffectiveCompanyContact(env, savedSharedForSend);
        if (!isCompanyContactComplete(contactForSend)) {
          return jsonResponse(
            { ok: false, error: MISSING_COMPANY_CONTACT_ERROR },
            400,
            cors.headers
          );
        }

        const body = (await request.json().catch(() => null)) as {
          taxId?: string;
          to?: string;
          subject?: string;
          text?: string;
        } | null;

        const taxId = (body?.taxId || '').trim();
        const toEmail = (body?.to || '').trim().toLowerCase();
        const subject = (body?.subject || '').trim();
        const rawText = body?.text || '';

        if (!taxId || !toEmail || !subject || !rawText) {
          return jsonResponse(
            { ok: false, error: 'Missing required fields (taxId, to, subject, text)' },
            400,
            cors.headers
          );
        }

        const suppressed = await env.DB.prepare(
          'SELECT key, reason FROM suppressions WHERE key = ? OR key = ? LIMIT 1'
        )
          .bind(taxId, toEmail)
          .first<{ key: string; reason: string }>();

        if (suppressed) {
          return jsonResponse(
            {
              ok: false,
              error: `Target is suppressed (${suppressed.key}: ${suppressed.reason})`,
            },
            409,
            cors.headers
          );
        }

        const dailyLimit = Math.max(1, Number(env.DAILY_LIMIT || '20'));
        const todayStartIso = getTaiwanTodayStartIso();
        const countRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM send_log WHERE status = 'sent' AND created_at >= ?"
        )
          .bind(todayStartIso)
          .first<{ cnt: number }>();

        const sentToday = Number(countRow?.cnt || 0);
        if (sentToday >= dailyLimit) {
          return jsonResponse(
            {
              ok: false,
              error: '今日已達上限',
              remainingToday: 0,
            },
            429,
            cors.headers
          );
        }

        const sig = await generateTaxIdSignature(env.LINK_SECRET, taxId);
        const token = randomToken(16);
        const nowIso = new Date().toISOString();
        const baseUrl = `${url.protocol}//${url.host}`;
        const pwaBase = (env.PWA_BASE_URL || '').trim().replace(/\/+$/, '');
        const surveyUrl = pwaBase
          ? `${pwaBase}/#/q/${encodeURIComponent(token)}`
          : `${baseUrl}/q/${encodeURIComponent(token)}`;
        const unsubUrl = `${baseUrl}/u?id=${encodeURIComponent(taxId)}&sig=${encodeURIComponent(sig)}`;

        await env.DB.prepare(
          'INSERT INTO invite_tokens (token, tax_id, channel, created_at) VALUES (?, ?, ?, ?)'
        )
          .bind(token, taxId, 'email', nowIso)
          .run();

        const finalText = rawText
          .replace(/\{\{問卷連結\}\}/g, surveyUrl)
          .replace(/\{\{拒收連結\}\}/g, unsubUrl)
          .replace(/\{\{公司全名\}\}/g, contactForSend.companyName)
          .replace(/\{\{地址\}\}/g, contactForSend.companyAddress)
          .replace(/\{\{電話\}\}/g, contactForSend.companyPhone)
          .replace(/\{\{官網\}\}/g, contactForSend.companyWebsite);

        const resendResp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: env.FROM_EMAIL,
            to: toEmail,
            subject,
            text: finalText,
            reply_to: env.REPLY_TO,
            headers: {
              'List-Unsubscribe': `<${unsubUrl}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          }),
        });

        if (!resendResp.ok) {
          const errText = await resendResp.text().catch(() => 'Resend error');
          await env.DB.prepare(
            'INSERT INTO send_log (tax_id, to_email, resend_id, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
            .bind(taxId, toEmail, '', 'failed', errText, nowIso)
            .run();
          await recordD1Writes(env.DB, 2);

          return jsonResponse(
            {
              ok: false,
              error: errText,
              remainingToday: Math.max(0, dailyLimit - sentToday),
            },
            502,
            cors.headers
          );
        }

        const resendData = (await resendResp.json().catch(() => ({}))) as {
          id?: string;
        };
        const resendId = resendData.id || '';

        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO send_log (tax_id, to_email, resend_id, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(taxId, toEmail, resendId, 'sent', '', nowIso),
          env.DB.prepare(
            `UPDATE leads
             SET status = CASE WHEN status IN ('新名單', '待查證') THEN '已聯絡' ELSE status END,
                 contact_count = contact_count + 1,
                 last_contact_at = ?,
                 updated_at = ?
             WHERE tax_id = ? AND status != '拒收'`
          ).bind(nowIso, nowIso, taxId),
          env.DB.prepare(
            `INSERT INTO activities (tax_id, activity_date, type, content, owner_name, created_at)
             VALUES (?, ?, '寄信', ?, ?, ?)`
          ).bind(
            taxId,
            nowIso,
            `已寄出開發信至 ${toEmail}（主旨：${subject}）`,
            actorName || '業務',
            nowIso
          ),
        ]);
        await recordD1Writes(env.DB, 4);

        return jsonResponse(
          {
            ok: true,
            resendId,
            remainingToday: Math.max(0, dailyLimit - (sentToday + 1)),
          },
          200,
          cors.headers
        );
      }

      // POST /sign {taxIds:[]}
      if (path === '/sign' && method === 'POST') {
        const body = (await request.json().catch(() => null)) as {
          taxIds?: string[];
        } | null;
        const taxIds = Array.isArray(body?.taxIds) ? body!.taxIds : [];
        if (taxIds.length > 500) {
          return jsonResponse(
            { ok: false, error: 'Batch limit exceeded (max 500 taxIds)' },
            400,
            cors.headers
          );
        }

        const baseUrl = `${url.protocol}//${url.host}`;
        const result: Record<string, { survey: string; unsubscribe: string }> = {};

        for (const rawId of taxIds) {
          const id = String(rawId || '').trim();
          if (!id) continue;
          const sig = await generateTaxIdSignature(env.LINK_SECRET, id);
          result[id] = {
            survey: `${baseUrl}/s?id=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`,
            unsubscribe: `${baseUrl}/u?id=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`,
          };
        }

        return jsonResponse(result, 200, cors.headers);
      }

      // GET /sync?since=ISO
      if (path === '/sync' && method === 'GET') {
        const since = (url.searchParams.get('since') || '').trim();
        const sinceParam = since || '1970-01-01T00:00:00.000Z';

        const [suppressionsRes, surveysRes, eventsRes] = await Promise.all([
          env.DB.prepare(
            'SELECT key, type, reason, source, created_at FROM suppressions WHERE created_at > ? ORDER BY created_at ASC'
          )
            .bind(sinceParam)
            .all(),
          env.DB.prepare(
            'SELECT id, tax_id, needs, timing, contact_pref, company, contact, consent, created_at FROM survey_responses WHERE created_at > ? ORDER BY created_at ASC'
          )
            .bind(sinceParam)
            .all(),
          env.DB.prepare(
            'SELECT id, resend_id, type, email, created_at FROM email_events WHERE created_at > ? ORDER BY created_at ASC'
          )
            .bind(sinceParam)
            .all(),
        ]);

        return jsonResponse(
          {
            suppressions: suppressionsRes.results || [],
            survey_responses: surveysRes.results || [],
            email_events: eventsRes.results || [],
            serverTime: new Date().toISOString(),
          },
          200,
          cors.headers
        );
      }

      // GET /gcis?taxId=
      if (path === '/gcis' && method === 'GET') {
        const taxId = (url.searchParams.get('taxId') || '').trim();
        if (!/^\d{8}$/.test(taxId)) {
          return jsonResponse(
            { ok: false, error: 'Invalid taxId (must be 8 digits)' },
            400,
            cors.headers
          );
        }

        const targetUrl = (env.GCIS_URL || '').replace(
          '{taxId}',
          encodeURIComponent(taxId)
        );
        const upstream = await fetch(targetUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });
        const rawText = await upstream.text();
        return new Response(rawText, {
          status: upstream.status,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...cors.headers,
          },
        });
      }

      return jsonResponse({ ok: false, error: 'Not Found' }, 404, cors.headers);
    } catch (err) {
      if (isD1QuotaError(err)) {
        return jsonResponse(
          {
            ok: false,
            code: 'D1_DAILY_QUOTA_EXCEEDED',
            error: D1_QUOTA_ERROR_MESSAGE,
          },
          429,
          cors.headers
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(
        { ok: false, error: `伺服器處理失敗：${message}` },
        500,
        cors.headers
      );
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      runGovSyncTick({
        db: env.DB,
        configuredWriteLimit: env.D1_DAILY_WRITE_LIMIT,
        forceCheck: false,
        maxRows: 324,
      })
    );
  },
};
