export const D1_HARD_DAILY_WRITE_LIMIT = 100_000;
// 預留至少 22,000 筆寫入額度給同 Cloudflare 帳號內其他應用（100,000 - 22,000 = 78,000）
export const D1_DEFAULT_SAFE_WRITE_LIMIT = 78_000;
// companies 資料表含主鍵與 5 個索引，每寫入 1 筆實際計為 7 次 D1 rows_written
export const COMPANIES_WRITES_PER_ROW = 7;
export const D1_QUOTA_ERROR_MESSAGE =
  '今日資料庫額度已用完，明天 08:00 後恢復';

export interface D1QuotaStatus {
  usageDateUtc: string;
  writesCount: number;
  dailyWriteLimit: number;
  hardLimit: number;
  remainingWrites: number;
  resetNote: string;
}

export function getUtcDateString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function isD1QuotaError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message.toLowerCase()
      : String(err || '').toLowerCase();
  return (
    msg.includes('quota') ||
    msg.includes('exceeded') ||
    msg.includes('limit') ||
    msg.includes('sqlite_full') ||
    msg.includes('too many requests') ||
    msg.includes('d1_error') && msg.includes('write')
  );
}

export async function getD1QuotaStatus(
  db: D1Database,
  configuredLimit?: string,
  now: Date = new Date()
): Promise<D1QuotaStatus> {
  const usageDateUtc = getUtcDateString(now);
  const parsed = Number(configuredLimit || '');
  const dailyWriteLimit =
    Number.isFinite(parsed) && parsed > 0
      ? Math.min(parsed, D1_HARD_DAILY_WRITE_LIMIT)
      : D1_DEFAULT_SAFE_WRITE_LIMIT;

  const row = await db
    .prepare('SELECT writes_count FROM d1_daily_usage WHERE usage_date = ?')
    .bind(usageDateUtc)
    .first<{ writes_count: number }>();

  const writesCount = Number(row?.writes_count || 0);
  const remainingWrites = Math.max(0, dailyWriteLimit - writesCount);

  return {
    usageDateUtc,
    writesCount,
    dailyWriteLimit,
    hardLimit: D1_HARD_DAILY_WRITE_LIMIT,
    remainingWrites,
    resetNote: '每日台灣時間 08:00（UTC 00:00）重置',
  };
}

export async function recordD1Writes(
  db: D1Database,
  delta: number,
  now: Date = new Date()
): Promise<void> {
  if (delta <= 0) return;
  const usageDateUtc = getUtcDateString(now);
  const nowIso = now.toISOString();
  await db
    .prepare(
      `INSERT INTO d1_daily_usage (usage_date, writes_count, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(usage_date) DO UPDATE SET
         writes_count = writes_count + excluded.writes_count,
         updated_at = excluded.updated_at`
    )
    .bind(usageDateUtc, delta, nowIso)
    .run();
}
