const encoder = new TextEncoder();

export const LEAD_STATUSES = [
  '新名單',
  '待查證',
  '已寄紙本',
  '已聯絡',
  '洽談中',
  '已成交',
  '暫無需求',
  '拒收',
] as const;

export type LeadStatusV1 = (typeof LEAD_STATUSES)[number];

export const ACTIVITY_TYPES = [
  '寄信',
  '寄紙本',
  '電話',
  '回覆',
  '會議',
  '退件',
] as const;
export type ActivityTypeV1 = (typeof ACTIVITY_TYPES)[number];

export const BUSINESS_CENTER_THRESHOLD = 5;

export function extractEmailFromText(text: string): string {
  const m = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(String(text || ''));
  return m ? m[0].trim().toLowerCase() : '';
}

/**
 * 舊版 14 種狀態 -> 新版狀態自動對應；無法對應者一律「待查證」
 */
export const LEGACY_STATUS_MAP: Record<string, LeadStatusV1> = {
  新線索: '新名單',
  待查核: '待查證',
  待核准: '待查證',
  退件: '待查證',
  已寄Email: '已聯絡',
  已寄紙本: '已寄紙本',
  未回覆: '已聯絡',
  有興趣: '洽談中',
  洽談中: '洽談中',
  已報價: '洽談中',
  成交: '已成交',
  未成交: '暫無需求',
  拒絕: '拒收',
  排除: '拒收',
};

export function mapLegacyStatus(oldStatus: string | undefined): LeadStatusV1 {
  if (!oldStatus) return '待查證';
  if ((LEAD_STATUSES as readonly string[]).includes(oldStatus)) {
    return oldStatus as LeadStatusV1;
  }
  return LEGACY_STATUS_MAP[oldStatus] || '待查證';
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function randomToken(byteLength = 20): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function generateTaxIdSignature(
  secret: string,
  taxId: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(taxId));
  return toBase64Url(new Uint8Array(sigBuf)).slice(0, 16);
}

export async function timingSafeEqualStrings(
  a: string,
  b: string
): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = a.length ^ b.length;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

export async function verifyTaxIdSignature(
  secret: string,
  taxId: string,
  sig: string
): Promise<boolean> {
  if (!secret || !taxId || !sig) return false;
  const expected = await generateTaxIdSignature(secret, taxId);
  return timingSafeEqualStrings(expected, sig);
}

/**
 * 台灣時間 (UTC+8) 今日 00:00:00 對應之 UTC ISO 字串
 */
export function getTaiwanTodayStartIso(now: Date = new Date()): string {
  const twOffsetMs = 8 * 60 * 60 * 1000;
  const twTime = new Date(now.getTime() + twOffsetMs);
  const twMidnightUtcMs =
    Date.UTC(
      twTime.getUTCFullYear(),
      twTime.getUTCMonth(),
      twTime.getUTCDate(),
      0,
      0,
      0,
      0
    ) - twOffsetMs;
  return new Date(twMidnightUtcMs).toISOString();
}

/**
 * 台灣時間 (UTC+8) 今日日期 YYYY-MM-DD
 */
export function getTaiwanTodayDateString(now: Date = new Date()): string {
  const twOffsetMs = 8 * 60 * 60 * 1000;
  const twTime = new Date(now.getTime() + twOffsetMs);
  const y = twTime.getUTCFullYear();
  const m = String(twTime.getUTCMonth() + 1).padStart(2, '0');
  const d = String(twTime.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 計算到期時間 = 送出時間的下一個工作日 18:00（台灣時間 UTC+8）
 * 週一~週四 -> 隔日 18:00
 * 週五/週六/週日 -> 下週一 18:00
 */
export function calculateNextBusinessDay1800(
  submittedAt: Date | string = new Date(),
  holidays: string[] = []
): string {
  const baseDate =
    typeof submittedAt === 'string' ? new Date(submittedAt) : submittedAt;
  const twOffsetMs = 8 * 60 * 60 * 1000;
  const twTime = new Date(baseDate.getTime() + twOffsetMs);

  const cursor = new Date(
    Date.UTC(twTime.getUTCFullYear(), twTime.getUTCMonth(), twTime.getUTCDate())
  );
  const holidaySet = new Set(holidays);

  do {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dow = cursor.getUTCDay();
    const dateStr = `${cursor.getUTCFullYear()}-${String(
      cursor.getUTCMonth() + 1
    ).padStart(2, '0')}-${String(cursor.getUTCDate()).padStart(2, '0')}`;
    if (dow !== 0 && dow !== 6 && !holidaySet.has(dateStr)) {
      break;
    }
  } while (true);

  const dueUtcMs =
    Date.UTC(
      cursor.getUTCFullYear(),
      cursor.getUTCMonth(),
      cursor.getUTCDate(),
      18,
      0,
      0,
      0
    ) - twOffsetMs;
  return new Date(dueUtcMs).toISOString();
}

export function escapeHtml(str: string): string {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
