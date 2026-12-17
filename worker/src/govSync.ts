import {
  COMPANIES_WRITES_PER_ROW,
  D1_QUOTA_ERROR_MESSAGE,
  D1QuotaStatus,
  getD1QuotaStatus,
  getUtcDateString,
  recordD1Writes,
} from './d1Quota';
import { safeJsonParse } from './utils';

const DATASETS = [
  { id: '6047', companyType: '公司' as const, label: '公司設立登記清冊(6047)' },
  { id: '6668', companyType: '行號' as const, label: '商業設立登記清冊(6668)' },
];

const TAIWAN_CITIES = [
  '臺北市',
  '新北市',
  '基隆市',
  '桃園市',
  '新竹市',
  '新竹縣',
  '宜蘭縣',
  '苗栗縣',
  '臺中市',
  '彰化縣',
  '南投縣',
  '雲林縣',
  '嘉義市',
  '嘉義縣',
  '臺南市',
  '高雄市',
  '屏東縣',
  '花蓮縣',
  '臺東縣',
  '澎湖縣',
  '金門縣',
  '連江縣',
];

const TECH_KEYWORDS_REGEX =
  /科技|資訊|數位|軟體|網路|智能|智慧|AI|雲端|生技|生醫|醫材|能源|綠能|創新|電商|電子商務|平台/i;
const FOOD_RETAIL_KEYWORDS_REGEX =
  /餐飲|餐廳|美食|咖啡|烘焙|小吃|飲料|茶|食品|商行|工作室|美容|美髮|服飾/;
const CULT_MEDIA_KEYWORDS_REGEX =
  /文創|設計|影音|影像|教育|補習|文化|顧問|行銷|傳播|媒體|出版/;
const NEGATIVE_KEYWORDS_REGEX = /控股|投資|建設|營造|不動產|開發/;

export interface CompanyUpsertRow {
  taxId: string;
  name: string;
  companyType: '公司' | '行號';
  city: string;
  address: string;
  representative: string;
  capital: number;
  setupDate: string;
  score: number;
}

export interface DatasetSyncState {
  ym: string;
  url: string;
  description: string;
  offset: number;
  totalRows: number;
  status: 'in_progress' | 'paused_quota' | 'completed';
  updatedAt: string;
}

export interface QueuedBackfillState {
  label: string;
  month: string;
  chunkKeys: string[];
  chunkOffset: number; // 目前處理到第幾個 chunkKey 內的第幾筆
  totalRows: number;
  processedRows: number;
  status: 'in_progress' | 'paused_quota' | 'completed';
  updatedAt: string;
}

export interface GovSyncState {
  lastCheckedDate: string;
  lastCheckedAt: string;
  latestPublishedYm: string;
  datasets: Record<string, DatasetSyncState>;
  queuedBackfill?: QueuedBackfillState | null;
}

export interface GovSyncTickResult {
  ok: boolean;
  action: 'noop' | 'synced_gov' | 'synced_backfill' | 'paused_quota' | 'error';
  message: string;
  processedInTick: number;
  rowsWrittenInTick: number;
  hasMoreWork: boolean;
  state: GovSyncState;
  quota: D1QuotaStatus;
}

export function extractYmKey(text: string): string {
  const s = String(text || '');
  const adMatch = /(20\d{2})\s*[-_/年]?\s*(1[0-2]|0?[1-9])\s*月?/.exec(s);
  if (adMatch) {
    return `${adMatch[1]}-${String(Number(adMatch[2])).padStart(2, '0')}`;
  }
  const rocMatch = /(1\d{2})\s*[年\-_/]?\s*(1[0-2]|0?[1-9])\s*月?/.exec(s);
  if (rocMatch) {
    const year = Number(rocMatch[1]) + 1911;
    return `${year}-${String(Number(rocMatch[2])).padStart(2, '0')}`;
  }
  return '0000-00';
}

export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}

function normalizeHeader(raw: string): string {
  return (raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（(].*?[)）]/g, '')
    .trim();
}

function parseTaxId(raw: string): string | null {
  const cleaned = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!cleaned || !/^\d{1,8}$/.test(cleaned)) return null;
  const padded = cleaned.padStart(8, '0');
  return /^\d{8}$/.test(padded) ? padded : null;
}

function parseTaiwanDate(raw: string): string | null {
  const str = String(raw || '').trim();
  if (!str) return null;
  let year = 0;
  let month = 0;
  let day = 0;
  const sep = /^(\d{2,4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(str);
  if (sep) {
    const y = Number(sep[1]);
    year = y < 1900 ? y + 1911 : y;
    month = Number(sep[2]);
    day = Number(sep[3]);
  } else if (/^\d{6,8}$/.test(str)) {
    if (str.length === 8) {
      year = Number(str.slice(0, 4));
      month = Number(str.slice(4, 6));
      day = Number(str.slice(6, 8));
    } else if (str.length === 7) {
      year = Number(str.slice(0, 3)) + 1911;
      month = Number(str.slice(3, 5));
      day = Number(str.slice(5, 7));
    } else {
      year = Number(str.slice(0, 2)) + 1911;
      month = Number(str.slice(2, 4));
      day = Number(str.slice(4, 6));
    }
  } else {
    return null;
  }
  if (year < 1912 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseCapital(raw: string): number {
  const cleaned = String(raw || '').replace(/[,，\s元$NT＄]/gi, '').trim();
  if (!cleaned) return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
}

function parseAddress(rawAddress: string): { normalized: string; city: string } {
  let addr = (rawAddress || '').trim();
  addr = addr.replace(/^[０-９]+/, (m) =>
    Array.from(m)
      .map((ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .join('')
  );
  addr = addr.replace(/台/g, '臺');
  let prev = '';
  while (addr !== prev) {
    prev = addr;
    addr = addr
      .replace(/^\s*\d{3,6}\s*/, '')
      .replace(/^\s*(?:中華民國|臺灣省|福建省)\s*/, '');
  }
  for (const city of TAIWAN_CITIES) {
    if (addr.startsWith(city)) {
      return { normalized: addr, city };
    }
  }
  return { normalized: addr, city: '未知縣市' };
}

export function scoreCompanyRow(
  input: {
    name: string;
    address: string;
    capital: number;
    setupDate: string;
    orgType: string;
  },
  now: Date = new Date()
): number {
  let rawFit = 0;
  const name = input.name || '';
  if (TECH_KEYWORDS_REGEX.test(name)) rawFit += 15;
  if (FOOD_RETAIL_KEYWORDS_REGEX.test(name)) rawFit += 12;
  if (CULT_MEDIA_KEYWORDS_REGEX.test(name)) rawFit += 10;
  if (NEGATIVE_KEYWORDS_REGEX.test(name)) rawFit -= 10;

  const capital = Number.isFinite(input.capital) ? input.capital : 0;
  if (capital <= 500_000) rawFit += 10;
  else if (capital <= 5_000_000) rawFit += 10;
  if (capital > 5_000_000 || input.orgType === '股份有限公司') rawFit += 8;
  rawFit += 5; // 新設企業基礎分 B2

  const serviceFit = Math.max(0, Math.min(40, Math.round(rawFit)));

  // 時間性（與 src/lib/scoring.ts 一致）
  let timeliness = 0;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.setupDate);
  if (match) {
    const refUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const targetUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    const days = Math.max(0, Math.floor((refUtc - targetUtc) / (1000 * 60 * 60 * 24)));
    if (days <= 60) timeliness = 25;
    else if (days <= 90) timeliness = 20;
    else if (days <= 150) timeliness = 10;
  }

  const reachability = input.address && input.address.includes('號') ? 8 : 0;
  return serviceFit + timeliness + reachability;
}

export function parseGovCsvSlice(params: {
  csvText: string;
  defaultCompanyType: '公司' | '行號';
  offset: number;
  limit: number;
  now?: Date;
}): {
  rows: CompanyUpsertRow[];
  totalDataLines: number;
  nextOffset: number;
  done: boolean;
} {
  const text = params.csvText.charCodeAt(0) === 0xfeff
    ? params.csvText.slice(1)
    : params.csvText;
  const allLines = text.split(/\r?\n/);
  // 移除尾端空白列
  while (allLines.length > 0 && !allLines[allLines.length - 1].trim()) {
    allLines.pop();
  }
  if (allLines.length <= 1) {
    return { rows: [], totalDataLines: 0, nextOffset: 0, done: true };
  }

  const headers = parseCsvLine(allLines[0]).map(normalizeHeader);
  const idxTaxId = headers.findIndex((h) => h === '統一編號' || h === '統編');
  const idxName = headers.findIndex(
    (h) => h === '公司名稱' || h === '商業名稱' || h === '名稱'
  );
  const idxAddr = headers.findIndex(
    (h) =>
      h === '公司所在地' ||
      h === '商業所在地' ||
      h === '商業地址' ||
      h === '地址' ||
      h === '所在地'
  );
  const idxRep = headers.findIndex(
    (h) =>
      h === '代表人' ||
      h === '負責人姓名' ||
      h === '負責人' ||
      h === '代表人姓名'
  );
  const idxCap = headers.findIndex(
    (h) =>
      h === '資本額' ||
      h === '登記資本額' ||
      h === '資本總額' ||
      h === '實收資本額'
  );
  const idxDate = headers.findIndex(
    (h) =>
      h === '核准設立日期' ||
      h === '設立核准日期' ||
      h === '設立日期' ||
      h === '設立日'
  );
  const idxOrg = headers.findIndex(
    (h) => h === '組織種類' || h === '組織型態' || h === '組織'
  );

  const totalDataLines = allLines.length - 1;
  const start = Math.max(0, params.offset);
  const end = Math.min(totalDataLines, start + Math.max(1, params.limit));
  const seen = new Set<string>();
  const rows: CompanyUpsertRow[] = [];

  for (let i = start; i < end; i++) {
    const rawLine = allLines[i + 1];
    if (!rawLine || !rawLine.trim()) continue;
    const cols = parseCsvLine(rawLine);
    const taxId = idxTaxId >= 0 ? parseTaxId(cols[idxTaxId]) : null;
    const name = idxName >= 0 ? (cols[idxName] || '').trim() : '';
    const setupDate = idxDate >= 0 ? parseTaiwanDate(cols[idxDate]) : null;
    if (!taxId || !name || !setupDate || seen.has(taxId)) continue;
    seen.add(taxId);

    const addrInfo = parseAddress(idxAddr >= 0 ? cols[idxAddr] : '');
    const representative = idxRep >= 0 ? (cols[idxRep] || '').trim() : '';
    const capital = idxCap >= 0 ? parseCapital(cols[idxCap]) : 0;
    const rawOrg = idxOrg >= 0 ? (cols[idxOrg] || '').trim() : '';
    const orgType = rawOrg.includes('股份有限公司') || name.includes('股份有限公司')
      ? '股份有限公司'
      : rawOrg.includes('有限公司') || name.includes('有限公司')
        ? '有限公司'
        : params.defaultCompanyType === '行號'
          ? '行號'
          : '其他';

    const score = scoreCompanyRow(
      {
        name,
        address: addrInfo.normalized,
        capital,
        setupDate,
        orgType,
      },
      params.now
    );

    rows.push({
      taxId,
      name,
      companyType: params.defaultCompanyType,
      city: addrInfo.city,
      address: addrInfo.normalized,
      representative,
      capital,
      setupDate,
      score,
    });
  }

  return {
    rows,
    totalDataLines,
    nextOffset: end,
    done: end >= totalDataLines,
  };
}

export async function upsertCompaniesRows(
  db: D1Database,
  rows: CompanyUpsertRow[]
): Promise<number> {
  if (rows.length === 0) return 0;
  const CHUNK_SIZE = 9;
  const stmts: D1PreparedStatement[] = [];

  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const ph = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params: unknown[] = [];
    for (const r of chunk) {
      const sd = String(r.setupDate || '').trim();
      params.push(
        String(r.taxId || '').trim(),
        String(r.name || '').trim(),
        r.companyType === '行號' ? '行號' : '公司',
        String(r.city || '未知縣市').trim(),
        String(r.address || '').trim(),
        String(r.representative || '').trim(),
        Math.round(Number(r.capital || 0)),
        sd,
        sd.length >= 7 ? sd.slice(0, 7) : '',
        Math.round(Number(r.score || 0))
      );
    }
    stmts.push(
      db
        .prepare(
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
        )
        .bind(...params)
    );
  }

  let measuredWrites = 0;
  // 每批最多 40 條 SQL（保持在 50 查詢限制內）
  for (let i = 0; i < stmts.length; i += 40) {
    const results = await db.batch(stmts.slice(i, i + 40));
    for (const r of results) {
      measuredWrites += Number(
        (r.meta as { rows_written?: number } | undefined)?.rows_written || 0
      );
    }
  }

  return Math.max(measuredWrites, rows.length * COMPANIES_WRITES_PER_ROW);
}

export async function getGovSyncState(db: D1Database): Promise<GovSyncState> {
  const row = await db
    .prepare("SELECT value FROM app_config WHERE key = 'govSyncState'")
    .first<{ value: string }>();
  return safeJsonParse<GovSyncState>(row?.value, {
    lastCheckedDate: '',
    lastCheckedAt: '',
    latestPublishedYm: '',
    datasets: {},
    queuedBackfill: null,
  });
}

async function saveGovSyncState(db: D1Database, state: GovSyncState): Promise<void> {
  await db
    .prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('govSyncState', ?)")
    .bind(JSON.stringify(state))
    .run();
}

async function upsertCheckpoint(
  db: D1Database,
  cp: {
    jobId: string;
    fileName: string;
    totalRows: number;
    processedRows: number;
    status: 'in_progress' | 'paused_quota' | 'completed' | 'cancelled';
    nowIso: string;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO import_checkpoints
       (job_id, file_name, total_rows, processed_rows, added_rows, updated_rows, skipped_suppressed, status, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         file_name = excluded.file_name,
         total_rows = excluded.total_rows,
         processed_rows = excluded.processed_rows,
         added_rows = excluded.added_rows,
         status = excluded.status,
         updated_at = excluded.updated_at`
    )
    .bind(
      cp.jobId,
      cp.fileName,
      cp.totalRows,
      cp.processedRows,
      cp.processedRows,
      cp.status,
      cp.nowIso
    )
    .run();
}

async function fetchLatestDatasetResource(
  datasetId: string,
  fetchImpl: typeof fetch
): Promise<{ ym: string; url: string; description: string } | null> {
  const resp = await fetchImpl(`https://data.gov.tw/api/v2/rest/dataset/${datasetId}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'BizRadar-Worker/1.0' },
  });
  if (!resp.ok) return null;
  const json = (await resp.json()) as {
    result?: {
      distribution?: Array<{
        resourceFormat?: string;
        resourceDescription?: string;
        resourceDownloadUrl?: string;
      }>;
    };
  };
  const dists = (json?.result?.distribution || [])
    .filter((d) => {
      const fmt = String(d.resourceFormat || '').toUpperCase();
      const desc = String(d.resourceDescription || '');
      const url = String(d.resourceDownloadUrl || '');
      return (
        url.startsWith('http') &&
        (fmt.includes('CSV') || desc.toUpperCase().includes('CSV') || url.toLowerCase().includes('.csv'))
      );
    })
    .map((d) => ({
      ym: extractYmKey(String(d.resourceDescription || '')),
      description: String(d.resourceDescription || '').trim(),
      url: String(d.resourceDownloadUrl || '').trim(),
    }))
    .sort((a, b) => b.ym.localeCompare(a.ym));

  return dists[0] || null;
}

function hasActiveSyncWork(state: GovSyncState): boolean {
  const dsPending = Object.values(state.datasets).some(
    (d) => d.status !== 'completed'
  );
  const bfPending = Boolean(
    state.queuedBackfill &&
      state.queuedBackfill.status !== 'completed' &&
      state.queuedBackfill.chunkKeys.length > 0
  );
  return dsPending || bfPending;
}

/**
 * 執行一次自動／一鍵同步 tick：
 * 1. 最新月份優先（先查詢 data.gov.tw 6047 與 6668 最新公布月份並分批寫入）
 * 2. 最新月份完成後，再續傳最新三個月內的待補分片（queuedBackfill，例如 2026-08 剩餘筆數）
 * 3. 嚴格遵守 D1 安全上限（預設 78,000，預留 >= 22,000 給同帳號其他應用），每次寫入依實際 7x 計算
 */
export async function runGovSyncTick(params: {
  db: D1Database;
  configuredWriteLimit?: string;
  forceCheck?: boolean;
  maxRows?: number;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<GovSyncTickResult> {
  const now = params.now || new Date();
  const nowIso = now.toISOString();
  const todayUtc = getUtcDateString(now);
  const fetchImpl = params.fetchImpl || fetch;
  const maxRows = Math.max(36, Math.min(360, params.maxRows || 324));

  const state = await getGovSyncState(params.db);
  let quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);

  const needsDiscovery =
    Boolean(params.forceCheck) || state.lastCheckedDate !== todayUtc;

  // 若今日已檢查過、沒有進行中工作，直接快速結束（0 寫入、0 外部請求）
  if (!needsDiscovery && !hasActiveSyncWork(state)) {
    return {
      ok: true,
      action: 'noop',
      message: `今日已完成最新月份檢查（最新公布：${state.latestPublishedYm || '尚無'}），無待匯入項目`,
      processedInTick: 0,
      rowsWrittenInTick: 0,
      hasMoreWork: false,
      state,
      quota,
    };
  }

  // 若今日已達額度上限且不需要強制探索，快速返回不浪費外部請求
  const minNeededForAnyWrite = 50 * COMPANIES_WRITES_PER_ROW + 10;
  if (!params.forceCheck && quota.remainingWrites < minNeededForAnyWrite) {
    return {
      ok: true,
      action: 'paused_quota',
      message: `${D1_QUOTA_ERROR_MESSAGE}（已用 ${quota.writesCount.toLocaleString()} / ${quota.dailyWriteLimit.toLocaleString()}，保留 >= 22,000 額度給同帳號其他應用）`,
      processedInTick: 0,
      rowsWrittenInTick: 0,
      hasMoreWork: hasActiveSyncWork(state),
      state,
      quota,
    };
  }

  // 1. 探索 data.gov.tw 6047 與 6668 最新公布月份
  if (needsDiscovery) {
    let discoveredAny = false;
    for (const ds of DATASETS) {
      try {
        const latest = await fetchLatestDatasetResource(ds.id, fetchImpl);
        if (!latest || latest.ym === '0000-00') continue;
        discoveredAny = true;
        if (!state.latestPublishedYm || latest.ym > state.latestPublishedYm) {
          state.latestPublishedYm = latest.ym;
        }
        const existing = state.datasets[ds.id];
        if (!existing || existing.ym !== latest.ym) {
          state.datasets[ds.id] = {
            ym: latest.ym,
            url: latest.url,
            description: latest.description,
            offset: 0,
            totalRows: 0,
            status: 'in_progress',
            updatedAt: nowIso,
          };
        } else if (existing.status === 'paused_quota') {
          existing.status = 'in_progress';
          existing.url = latest.url;
          existing.updatedAt = nowIso;
        }
      } catch {
        // 單一資料集暫時無法連線時保留原狀態，下次 tick 重試
      }
    }
    if (discoveredAny || params.forceCheck) {
      state.lastCheckedDate = todayUtc;
      state.lastCheckedAt = nowIso;
      if (quota.remainingWrites >= 10) {
        await saveGovSyncState(params.db, state);
        await recordD1Writes(params.db, 2, now);
        quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);
      }
    }
  }

  // 2. 優先處理最新月份（6047 公司、6668 行號）
  const activeDatasets = DATASETS.filter(
    (ds) => state.datasets[ds.id] && state.datasets[ds.id].status !== 'completed'
  );

  for (const ds of activeDatasets) {
    const dsState = state.datasets[ds.id];
    const allowedRows = Math.min(
      maxRows,
      Math.floor((quota.remainingWrites - 12) / COMPANIES_WRITES_PER_ROW)
    );

    if (allowedRows < 18) {
      dsState.status = 'paused_quota';
      dsState.updatedAt = nowIso;
      if (quota.remainingWrites >= 6) {
        await saveGovSyncState(params.db, state);
        await upsertCheckpoint(params.db, {
          jobId: `autosync_${ds.id}_${dsState.ym}`,
          fileName: `${ds.label} ${dsState.ym}`,
          totalRows: dsState.totalRows || 0,
          processedRows: dsState.offset,
          status: 'paused_quota',
          nowIso,
        });
        await recordD1Writes(params.db, 4, now);
        quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);
      }
      return {
        ok: true,
        action: 'paused_quota',
        message: `${D1_QUOTA_ERROR_MESSAGE}（已排程明日 08:00 後自動續傳 ${ds.label} ${dsState.ym}）`,
        processedInTick: 0,
        rowsWrittenInTick: 0,
        hasMoreWork: true,
        state,
        quota,
      };
    }

    const csvResp = await fetchImpl(dsState.url, {
      headers: { 'User-Agent': 'BizRadar-Worker/1.0' },
    });
    if (!csvResp.ok) {
      return {
        ok: false,
        action: 'error',
        message: `下載 ${ds.label} (${dsState.ym}) 失敗：HTTP ${csvResp.status}`,
        processedInTick: 0,
        rowsWrittenInTick: 0,
        hasMoreWork: true,
        state,
        quota,
      };
    }
    const csvText = await csvResp.text();
    const slice = parseGovCsvSlice({
      csvText,
      defaultCompanyType: ds.companyType,
      offset: dsState.offset,
      limit: allowedRows,
      now,
    });

    const rowsWritten = await upsertCompaniesRows(params.db, slice.rows);
    dsState.totalRows = slice.totalDataLines;
    dsState.offset = slice.nextOffset;
    dsState.status = slice.done ? 'completed' : 'in_progress';
    dsState.updatedAt = nowIso;

    await saveGovSyncState(params.db, state);
    await upsertCheckpoint(params.db, {
      jobId: `autosync_${ds.id}_${dsState.ym}`,
      fileName: `${ds.label} ${dsState.ym}`,
      totalRows: dsState.totalRows,
      processedRows: dsState.offset,
      status: dsState.status,
      nowIso,
    });
    const totalTickWrites = rowsWritten + 4;
    await recordD1Writes(params.db, totalTickWrites, now);
    quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);

    return {
      ok: true,
      action: 'synced_gov',
      message: `已同步 ${ds.label} ${dsState.ym}：${dsState.offset.toLocaleString()} / ${dsState.totalRows.toLocaleString()} 筆（本次寫入 ${rowsWritten.toLocaleString()} D1 writes）`,
      processedInTick: slice.rows.length,
      rowsWrittenInTick: totalTickWrites,
      hasMoreWork: hasActiveSyncWork(state),
      state,
      quota,
    };
  }

  // 3. 最新月份已完成 -> 續傳最新三個月內待補分片（例如 2026-08 剩餘筆數）
  const bf = state.queuedBackfill;
  if (bf && bf.status !== 'completed' && bf.chunkKeys.length > 0) {
    const allowedRows = Math.min(
      maxRows,
      Math.floor((quota.remainingWrites - 12) / COMPANIES_WRITES_PER_ROW)
    );
    if (allowedRows < 18) {
      bf.status = 'paused_quota';
      bf.updatedAt = nowIso;
      if (quota.remainingWrites >= 6) {
        await saveGovSyncState(params.db, state);
        await upsertCheckpoint(params.db, {
          jobId: `backfill_${bf.month}`,
          fileName: bf.label,
          totalRows: bf.totalRows,
          processedRows: bf.processedRows,
          status: 'paused_quota',
          nowIso,
        });
        await recordD1Writes(params.db, 4, now);
        quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);
      }
      return {
        ok: true,
        action: 'paused_quota',
        message: `${D1_QUOTA_ERROR_MESSAGE}（已排程明日 08:00 後續傳 ${bf.label}）`,
        processedInTick: 0,
        rowsWrittenInTick: 0,
        hasMoreWork: true,
        state,
        quota,
      };
    }

    const currentKey = bf.chunkKeys[0];
    const chunkRow = await params.db
      .prepare('SELECT value FROM app_config WHERE key = ?')
      .bind(currentKey)
      .first<{ value: string }>();

    const compactRows = safeJsonParse<
      Array<[string, string, '公司' | '行號', string, string, string, number, string, number]>
    >(chunkRow?.value, []);

    const sliceCompact = compactRows.slice(bf.chunkOffset, bf.chunkOffset + allowedRows);
    const rows: CompanyUpsertRow[] = sliceCompact.map((a) => ({
      taxId: a[0],
      name: a[1],
      companyType: a[2],
      city: a[3],
      address: a[4],
      representative: a[5],
      capital: a[6],
      setupDate: a[7],
      score: a[8],
    }));

    const rowsWritten = await upsertCompaniesRows(params.db, rows);
    bf.chunkOffset += sliceCompact.length;
    bf.processedRows += sliceCompact.length;
    bf.updatedAt = nowIso;

    let extraWrites = 4;
    if (bf.chunkOffset >= compactRows.length) {
      bf.chunkKeys.shift();
      bf.chunkOffset = 0;
      await params.db
        .prepare('DELETE FROM app_config WHERE key = ?')
        .bind(currentKey)
        .run();
      extraWrites += 2;
    }

    if (bf.chunkKeys.length === 0) {
      bf.status = 'completed';
    } else {
      bf.status = 'in_progress';
    }

    await saveGovSyncState(params.db, state);
    await upsertCheckpoint(params.db, {
      jobId: `backfill_${bf.month}`,
      fileName: bf.label,
      totalRows: bf.totalRows,
      processedRows: bf.processedRows,
      status: bf.status,
      nowIso,
    });
    const totalTickWrites = rowsWritten + extraWrites;
    await recordD1Writes(params.db, totalTickWrites, now);
    quota = await getD1QuotaStatus(params.db, params.configuredWriteLimit, now);

    return {
      ok: true,
      action: 'synced_backfill',
      message: `已續傳 ${bf.label}：${bf.processedRows.toLocaleString()} / ${bf.totalRows.toLocaleString()} 筆`,
      processedInTick: rows.length,
      rowsWrittenInTick: totalTickWrites,
      hasMoreWork: hasActiveSyncWork(state),
      state,
      quota,
    };
  }

  return {
    ok: true,
    action: 'noop',
    message: `最新月份（${state.latestPublishedYm || '尚無'}）與最新三個月資料皆已同步完成`,
    processedInTick: 0,
    rowsWrittenInTick: 0,
    hasMoreWork: false,
    state,
    quota,
  };
}
