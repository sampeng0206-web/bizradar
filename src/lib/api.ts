import { db, getAppSettings } from '../db/database';
import { DEFAULT_SETTINGS } from './services';
import {
  ActivityItem,
  ActivityTypeV1,
  BootstrapResponse,
  CompanyListItem,
  CustomerDetailResponse,
  D1QuotaStatus,
  FollowedLeadItem,
  ImportCheckpointItem,
  InquiryItem,
  LeadStatusV1,
  TodayTodosResponse,
} from '../types/v1';

const LS_WORKER_URL = 'bizradar_worker_url';
const LS_APP_TOKEN = 'bizradar_app_token';
const LS_SALES_REP = 'bizradar_sales_rep';
const LS_MIGRATED = 'bizradar_migrated_v1';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type QuotaListener = (message: string) => void;
const quotaListeners = new Set<QuotaListener>();

export function onQuotaError(listener: QuotaListener): () => void {
  quotaListeners.add(listener);
  return () => quotaListeners.delete(listener);
}

function notifyQuotaError(message: string) {
  quotaListeners.forEach((fn) => fn(message));
}

export function getDefaultWorkerUrl(): string {
  const envUrl =
    (import.meta as unknown as { env?: Record<string, string> }).env
      ?.VITE_WORKER_URL || '';
  return (envUrl || DEFAULT_SETTINGS.workerUrl).replace(/\/+$/, '');
}

export function getStoredConfig(): {
  workerUrl: string;
  appToken: string;
  salesRep: string;
} {
  if (typeof localStorage === 'undefined') {
    return {
      workerUrl: getDefaultWorkerUrl(),
      appToken: '',
      salesRep: '',
    };
  }
  return {
    workerUrl: (
      localStorage.getItem(LS_WORKER_URL) || getDefaultWorkerUrl()
    ).replace(/\/+$/, ''),
    appToken: (localStorage.getItem(LS_APP_TOKEN) || '').trim(),
    salesRep: (localStorage.getItem(LS_SALES_REP) || '').trim(),
  };
}

export function saveStoredConfig(partial: {
  workerUrl?: string;
  appToken?: string;
  salesRep?: string;
}) {
  if (typeof localStorage === 'undefined') return;
  if (partial.workerUrl !== undefined) {
    localStorage.setItem(
      LS_WORKER_URL,
      partial.workerUrl.trim().replace(/\/+$/, '')
    );
  }
  if (partial.appToken !== undefined) {
    localStorage.setItem(LS_APP_TOKEN, partial.appToken.trim());
  }
  if (partial.salesRep !== undefined) {
    localStorage.setItem(LS_SALES_REP, partial.salesRep.trim());
  }
}

/**
 * 若 localStorage 尚未存 APP_TOKEN，嘗試從舊版 IndexedDB settings 帶入，免重新輸入
 */
export async function hydrateConfigFromLegacyIndexedDB(): Promise<{
  workerUrl: string;
  appToken: string;
  salesRep: string;
}> {
  const current = getStoredConfig();
  if (current.appToken) return current;
  try {
    const legacy = await getAppSettings(db);
    if (legacy.appToken?.trim()) {
      saveStoredConfig({
        workerUrl: legacy.workerUrl?.trim() || current.workerUrl,
        appToken: legacy.appToken.trim(),
      });
      return getStoredConfig();
    }
  } catch {
    // 忽略 IndexedDB 不可用環境
  }
  return current;
}

export function getMigrationRecord(): {
  at: string;
  summary: Record<string, number>;
} | null {
  if (typeof localStorage === 'undefined') return null;
  const raw = localStorage.getItem(LS_MIGRATED);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function setMigrationRecord(summary: Record<string, number>) {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(
    LS_MIGRATED,
    JSON.stringify({ at: new Date().toISOString(), summary })
  );
}

async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    workerUrlOverride?: string;
    appTokenOverride?: string;
  } = {}
): Promise<T> {
  const {
    method = 'GET',
    body,
    auth = true,
    workerUrlOverride,
    appTokenOverride,
  } = options;
  const cfg = getStoredConfig();
  const baseUrl = (workerUrlOverride || cfg.workerUrl).replace(/\/+$/, '');
  const token = (appTokenOverride ?? cfg.appToken).trim();

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (auth && token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (auth && cfg.salesRep) {
    headers['X-Actor-Name'] = encodeURIComponent(cfg.salesRep);
  }

  let resp: Response;
  try {
    resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(
      '無法連線到伺服器，請檢查網路狀態或確認 Worker 網址設定是否正確',
      0,
      'NETWORK_ERROR'
    );
  }

  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    code?: string;
  };

  if (!resp.ok) {
    const errMsg =
      data.code === 'D1_DAILY_QUOTA_EXCEEDED'
        ? data.error || '今日資料庫額度已用完，明天 08:00 後恢復'
        : data.error || `伺服器回應錯誤 (${resp.status})`;

    if (data.code === 'D1_DAILY_QUOTA_EXCEEDED') {
      notifyQuotaError(errMsg);
    }
    throw new ApiError(errMsg, resp.status, data.code);
  }

  return data as T;
}

// --- 認證與啟動 ---
export function fetchBootstrap(opts?: {
  workerUrl?: string;
  appToken?: string;
}): Promise<BootstrapResponse> {
  return apiRequest<BootstrapResponse>('/api/bootstrap', {
    workerUrlOverride: opts?.workerUrl,
    appTokenOverride: opts?.appToken,
  });
}

export function fetchQuota(): Promise<{
  ok: boolean;
  d1: D1QuotaStatus;
  email: { sentToday: number; dailyLimit: number; remainingToday: number };
}> {
  return apiRequest('/api/quota');
}

// --- 今日待辦 ---
export function fetchTodosToday(owner?: string): Promise<TodayTodosResponse> {
  const qs = owner ? `?owner=${encodeURIComponent(owner)}` : '';
  return apiRequest(`/api/todos/today${qs}`);
}

// --- 名單篩選 ---
export function fetchCompanies(params: {
  city?: string;
  companyType?: string;
  setupMonth?: string;
  status?: string;
  businessCenter?: 'all' | 'only' | 'exclude';
  keyword?: string;
  minScore?: number;
  onlyFollowed?: boolean;
  sort?: 'score_desc' | 'date_desc';
  page?: number;
  pageSize?: number;
}): Promise<{
  ok: boolean;
  total: number;
  page: number;
  pageSize: number;
  items: CompanyListItem[];
  availableMonths: string[];
  latestThreeMonths?: string[];
}> {
  const sp = new URLSearchParams();
  if (params.city && params.city !== 'all') sp.set('city', params.city);
  if (params.companyType && params.companyType !== 'all') {
    sp.set('companyType', params.companyType);
  }
  if (params.setupMonth) {
    sp.set('setupMonth', params.setupMonth);
  }
  if (params.status && params.status !== 'all') sp.set('status', params.status);
  if (params.businessCenter && params.businessCenter !== 'all') {
    sp.set('businessCenter', params.businessCenter);
  }
  if (params.keyword?.trim()) sp.set('keyword', params.keyword.trim());
  if (params.minScore && params.minScore > 0) {
    sp.set('minScore', String(params.minScore));
  }
  if (params.onlyFollowed) sp.set('onlyFollowed', '1');
  if (params.sort) sp.set('sort', params.sort);
  sp.set('page', String(params.page || 1));
  sp.set('pageSize', String(params.pageSize || 50));

  return apiRequest(`/api/companies?${sp.toString()}`);
}

export function followCompanies(
  items: Array<{
    taxId: string;
    recommendedServices?: string[];
    recommendedReasons?: string[];
    pendingDecisions?: string[];
    nextStep?: string;
    status?: LeadStatusV1;
    ownerName?: string;
  }>
): Promise<{ ok: boolean; addedCount: number; skippedBlocked: number }> {
  return apiRequest('/api/leads/follow', {
    method: 'POST',
    body: { items },
  });
}

// --- 客戶頁與跟進 ---
export function fetchFollowedLeads(params?: {
  status?: string;
  owner?: string;
  excludeOptOut?: boolean;
}): Promise<{ ok: boolean; items: FollowedLeadItem[] }> {
  const sp = new URLSearchParams();
  if (params?.status && params.status !== 'all') sp.set('status', params.status);
  if (params?.owner && params.owner !== 'all') sp.set('owner', params.owner);
  if (params?.excludeOptOut) sp.set('excludeOptOut', '1');
  const qs = sp.toString();
  return apiRequest(`/api/leads${qs ? `?${qs}` : ''}`);
}

export function fetchCustomerDetail(
  taxId: string
): Promise<CustomerDetailResponse> {
  return apiRequest(`/api/leads/${encodeURIComponent(taxId)}`);
}

export function patchCustomerLead(
  taxId: string,
  payload: Partial<{
    status: LeadStatusV1;
    recommendedServices: string[];
    recommendedReasons: string[];
    pendingDecisions: string[];
    nextStep: string;
    nextStepDate: string | null;
    ownerName: string;
    notes: string;
    email: string;
    phone: string;
    website: string;
    businessItems: Array<{ code: string; desc: string }>;
    companyStatus: string;
    enrichedAt: string;
    demandFound: boolean;
    score: number;
  }>
): Promise<{ ok: boolean; taxId: string; status: LeadStatusV1 }> {
  return apiRequest(`/api/leads/${encodeURIComponent(taxId)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export function addCustomerActivity(
  taxId: string,
  payload: {
    type: ActivityTypeV1;
    content: string;
    activityDate?: string;
    ownerName?: string;
  }
): Promise<{ ok: boolean; activity: ActivityItem }> {
  return apiRequest(`/api/leads/${encodeURIComponent(taxId)}/activities`, {
    method: 'POST',
    body: payload,
  });
}

// --- 待回覆清單 ---
export function fetchInquiries(
  status: 'pending' | 'replied' | 'all' = 'pending'
): Promise<{ ok: boolean; items: InquiryItem[] }> {
  return apiRequest(`/api/inquiries?status=${status}`);
}

export function claimInquiry(
  inquiryId: number,
  salesRep?: string
): Promise<{ ok: boolean; id: number; claimedBy: string; claimedAt: string }> {
  return apiRequest(`/api/inquiries/${inquiryId}/claim`, {
    method: 'POST',
    body: { salesRep },
  });
}

export function replyInquiry(
  inquiryId: number,
  note: string,
  salesRep?: string
): Promise<{
  ok: boolean;
  id: number;
  firstReplyAt: string;
  claimedBy: string;
  allowOngoingMarketing: boolean;
}> {
  return apiRequest(`/api/inquiries/${inquiryId}/reply`, {
    method: 'POST',
    body: { note, salesRep },
  });
}

// --- 邀請函與寄信 ---
export function createInvitationTokens(
  taxIds: string[],
  channel: 'letter' | 'email' = 'letter'
): Promise<{
  ok: boolean;
  tokens: Record<
    string,
    {
      token: string;
      surveyUrl: string;
      workerSurveyUrl: string;
      unsubscribeUrl: string;
    }
  >;
  excludedTaxIds: string[];
}> {
  const pwaBaseUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname.replace(/\/+$/, '')}`
      : undefined;
  return apiRequest('/api/invitations/tokens', {
    method: 'POST',
    body: { taxIds, channel, pwaBaseUrl },
  });
}

export function markLettersSent(
  taxIds: string[],
  sentDate?: string
): Promise<{ ok: boolean; count: number; sentDate?: string }> {
  return apiRequest('/api/invitations/mark-letter-sent', {
    method: 'POST',
    body: { taxIds, sentDate },
  });
}

export function markLettersBounced(
  taxIds: string[],
  reason?: string,
  bouncedDate?: string
): Promise<{ ok: boolean; count: number; bouncedDate?: string }> {
  return apiRequest('/api/invitations/mark-letter-bounced', {
    method: 'POST',
    body: { taxIds, reason, bouncedDate },
  });
}

export function sendInvitationEmail(payload: {
  taxId: string;
  to: string;
  subject: string;
  text: string;
}): Promise<{ ok: boolean; resendId?: string; remainingToday?: number }> {
  return apiRequest('/send', {
    method: 'POST',
    body: payload,
  });
}

// --- 匯入與舊資料搬遷 ---
export function importCompaniesBatch(payload: {
  jobId: string;
  fileName: string;
  totalRows: number;
  processedSoFar: number;
  rows: Array<{
    taxId: string;
    name: string;
    companyType: '公司' | '行號';
    city: string;
    address: string;
    representative: string;
    capital: number;
    setupDate: string;
    score: number;
  }>;
}): Promise<{
  ok: boolean;
  processed: number;
  processedSoFar: number;
  status: string;
  quota: D1QuotaStatus;
}> {
  return apiRequest('/api/import/companies', {
    method: 'POST',
    body: payload,
  });
}

export function fetchImportCheckpoints(): Promise<{
  ok: boolean;
  checkpoints: ImportCheckpointItem[];
}> {
  return apiRequest('/api/import/checkpoints');
}

export interface GovSyncStatusResponse {
  ok: boolean;
  syncState: {
    lastCheckedDate: string;
    lastCheckedAt: string;
    latestPublishedYm: string;
    datasets: Record<
      string,
      {
        ym: string;
        description: string;
        offset: number;
        totalRows: number;
        status: 'in_progress' | 'paused_quota' | 'completed';
        updatedAt: string;
      }
    >;
    queuedBackfill?: {
      label: string;
      month: string;
      totalRows: number;
      processedRows: number;
      status: 'in_progress' | 'paused_quota' | 'completed';
      updatedAt: string;
    } | null;
  };
  quota: D1QuotaStatus;
}

export function fetchGovSyncStatus(): Promise<GovSyncStatusResponse> {
  return apiRequest('/api/import/sync-status');
}

export function triggerGovSyncLatest(params?: {
  forceCheck?: boolean;
  maxRows?: number;
}): Promise<{
  ok: boolean;
  action: 'noop' | 'synced_gov' | 'synced_backfill' | 'paused_quota' | 'error';
  message: string;
  processedInTick: number;
  rowsWrittenInTick: number;
  hasMoreWork: boolean;
  state: GovSyncStatusResponse['syncState'];
  quota: D1QuotaStatus;
}> {
  return apiRequest('/api/import/sync-latest', {
    method: 'POST',
    body: params || { forceCheck: true, maxRows: 252 },
  });
}

export function importLegacyBatch(payload: {
  companies?: unknown[];
  leads?: unknown[];
  activities?: unknown[];
  suppressions?: unknown[];
  customers?: unknown[];
}): Promise<{ ok: boolean; migrated: Record<string, number> }> {
  return apiRequest('/api/import/legacy', {
    method: 'POST',
    body: payload,
  });
}

// --- 設定與業務名單 ---
export function fetchSharedSettings(): Promise<{
  ok: boolean;
  salesReps: string[];
  sharedSettings: Record<string, unknown>;
  counts: { suppressions: number; customers: number };
}> {
  return apiRequest('/api/settings');
}

export function saveSharedSettings(payload: {
  salesReps?: string[];
  sharedSettings?: Record<string, unknown>;
}): Promise<{
  ok: boolean;
  salesReps: string[];
  sharedSettings: Record<string, unknown>;
}> {
  return apiRequest('/api/settings', {
    method: 'PUT',
    body: payload,
  });
}

export function bulkAddSuppressions(
  items: string[]
): Promise<{ ok: boolean; count: number }> {
  return apiRequest('/api/suppressions/bulk', {
    method: 'POST',
    body: { items },
  });
}

export function bulkAddCustomers(
  taxIds: string[]
): Promise<{ ok: boolean; count: number }> {
  return apiRequest('/api/customers/bulk', {
    method: 'POST',
    body: { taxIds },
  });
}

// --- 公開問卷（免登入，絕不帶 APP_TOKEN） ---
export function checkPublicSurveyToken(token: string): Promise<{
  ok: boolean;
  valid: boolean;
  alreadySubmitted?: boolean;
  error?: string;
  senderInfo?: {
    companyName?: string;
    companyAddress?: string;
    companyPhone?: string;
  };
}> {
  return apiRequest(`/api/public/q/${encodeURIComponent(token)}`, {
    method: 'GET',
    auth: false,
  });
}

export function submitPublicSurvey(
  token: string,
  payload: {
    requestedServices: string[];
    timeline: string;
    replyMethod: string;
    contactInfo: string;
    companyName: string;
    consentThisReply: boolean;
    consentFollowup: boolean;
  }
): Promise<{ ok: boolean }> {
  return apiRequest(`/api/public/q/${encodeURIComponent(token)}`, {
    method: 'POST',
    body: payload,
    auth: false,
  });
}

export function submitPublicOptOut(token: string): Promise<{ ok: boolean }> {
  return apiRequest(`/api/public/opt-out/${encodeURIComponent(token)}`, {
    method: 'POST',
    body: {},
    auth: false,
  });
}
