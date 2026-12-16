import { db } from '../db/database';
import { Customer, Lead, SendRecord, Suppression } from '../types';
import { ActivityTypeV1, mapLegacyStatus } from '../types/v1';
import { importLegacyBatch, setMigrationRecord } from './api';

export interface LegacySnapshot {
  leads: Lead[];
  sends: SendRecord[];
  suppressions: Suppression[];
  customers: Customer[];
}

export interface MigrationProgress {
  stage: string;
  done: number;
  total: number;
}

export interface MigrationResultSummary {
  companies: number;
  leads: number;
  activities: number;
  suppressions: number;
  customers: number;
  backupFileName: string;
}

export async function readLegacyIndexedDBSnapshot(): Promise<LegacySnapshot> {
  try {
    const [leads, sends, suppressions, customers] = await Promise.all([
      db.leads.toArray(),
      db.sends.toArray(),
      db.suppressions.toArray(),
      db.customers.toArray(),
    ]);
    return { leads, sends, suppressions, customers };
  } catch {
    return { leads: [], sends: [], suppressions: [], customers: [] };
  }
}

export function hasLegacyData(snapshot: LegacySnapshot): boolean {
  return (
    snapshot.leads.length > 0 ||
    snapshot.sends.length > 0 ||
    snapshot.suppressions.length > 0 ||
    snapshot.customers.length > 0
  );
}

export function triggerLocalBackupDownload(snapshot: LegacySnapshot): string {
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileName = `bizradar-indexeddb-backup-${dateStr}.json`;
  const payload = {
    version: 1,
    backedUpBeforeMigrationAt: new Date().toISOString(),
    ...snapshot,
  };
  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }
  return fileName;
}

function mapSendChannelToActivityType(channel: string): ActivityTypeV1 {
  if (channel === 'email') return '寄信';
  if (channel === 'letter') return '寄紙本';
  if (channel === 'phone') return '電話';
  return '回覆';
}

/**
 * 將舊版 IndexedDB / JSON 備份分批搬遷至 D1：
 * 1. 先自動下載本機 JSON 備份（檔名含日期）
 * 2. 舊 14 狀態自動對應到新 7 狀態（無法對應 -> 待查證）
 * 3. 分批上傳至 D1，不超過免費方案單次查詢限制
 */
export async function migrateLegacySnapshotToD1(
  snapshot: LegacySnapshot,
  options?: {
    skipBackupDownload?: boolean;
    defaultOwner?: string;
    onProgress?: (progress: MigrationProgress) => void;
  }
): Promise<MigrationResultSummary> {
  const backupFileName = options?.skipBackupDownload
    ? '（從匯入備份檔搬遷）'
    : triggerLocalBackupDownload(snapshot);

  const companies = snapshot.leads.map((l) => ({
    taxId: l.id,
    name: l.name,
    companyType: l.orgType === '行號' || l.source === 'business' ? '行號' : '公司',
    city: l.city || '未知縣市',
    address: l.address || '',
    representative: l.representative || '',
    capital: Number(l.capital || 0),
    setupDate: l.setupDate || '',
    score: Number(l.score || 0),
  }));

  // 有進行過查核、改狀態、填備註、寄送者皆搬入 leads（全部搬入保留舊狀態與備註）
  const leads = snapshot.leads
    .filter(
      (l) =>
        l.status !== '新線索' ||
        Boolean(l.email?.trim()) ||
        Boolean(l.phone?.trim()) ||
        Boolean(l.notes?.trim()) ||
        (l.contactCount || 0) > 0
    )
    .map((l) => ({
      taxId: l.id,
      oldStatus: l.status,
      status: mapLegacyStatus(l.status),
      recommendedServices: l.services || [],
      recommendedReasons: l.reasons || [],
      pendingDecisions: l.unknowns || [],
      nextStep: l.nextStep || '',
      ownerName: options?.defaultOwner || '',
      notes: l.notes || '',
      email: l.email || '',
      phone: l.phone || '',
      website: l.website || '',
      businessItems: l.businessItems || [],
      companyStatus: l.companyStatus || '',
      enrichedAt: l.enrichedAt || undefined,
      demandFound: Boolean(l.demandFound),
      contactCount: Number(l.contactCount || 0),
      lastContactAt: l.lastContactAt || undefined,
    }));

  const activities = snapshot.sends.map((s) => ({
    taxId: s.leadId,
    activityDate: s.at || new Date().toISOString(),
    type: mapSendChannelToActivityType(s.channel),
    content: `${s.subject || '舊紀錄'}（結果：${s.result}${s.error ? ` / ${s.error}` : ''}）`,
    ownerName: options?.defaultOwner || '舊資料搬遷',
  }));

  const totalItems =
    companies.length +
    leads.length +
    activities.length +
    snapshot.suppressions.length +
    snapshot.customers.length;
  let done = 0;

  const report = (stage: string) => {
    options?.onProgress?.({ stage, done, total: Math.max(1, totalItems) });
  };

  // 1. 分批上傳 companies（每批 120 筆，在 D1 每次 50 查詢上限內）
  for (let i = 0; i < companies.length; i += 120) {
    const chunk = companies.slice(i, i + 120);
    report(`正在搬遷企業基本資料 (${done}/${totalItems})`);
    await importLegacyBatch({ companies: chunk });
    done += chunk.length;
  }

  // 2. 分批上傳 leads（每批 30 筆）
  for (let i = 0; i < leads.length; i += 30) {
    const chunk = leads.slice(i, i + 30);
    report(`正在搬遷跟進狀態與備註 (${done}/${totalItems})`);
    await importLegacyBatch({ leads: chunk });
    done += chunk.length;
  }

  // 3. 分批上傳 activities（每批 30 筆）
  for (let i = 0; i < activities.length; i += 30) {
    const chunk = activities.slice(i, i + 30);
    report(`正在搬遷寄送與跟進紀錄 (${done}/${totalItems})`);
    await importLegacyBatch({ activities: chunk });
    done += chunk.length;
  }

  // 4. 分批上傳 suppressions & customers
  for (let i = 0; i < snapshot.suppressions.length; i += 30) {
    const chunk = snapshot.suppressions.slice(i, i + 30);
    report(`正在搬遷拒收名單 (${done}/${totalItems})`);
    await importLegacyBatch({ suppressions: chunk });
    done += chunk.length;
  }

  for (let i = 0; i < snapshot.customers.length; i += 30) {
    const chunk = snapshot.customers.slice(i, i + 30);
    report(`正在搬遷既有客戶 (${done}/${totalItems})`);
    await importLegacyBatch({ customers: chunk });
    done += chunk.length;
  }

  report('搬遷完成');

  const summary: MigrationResultSummary = {
    companies: companies.length,
    leads: leads.length,
    activities: activities.length,
    suppressions: snapshot.suppressions.length,
    customers: snapshot.customers.length,
    backupFileName,
  };

  setMigrationRecord({
    companies: summary.companies,
    leads: summary.leads,
    activities: summary.activities,
    suppressions: summary.suppressions,
    customers: summary.customers,
  });

  return summary;
}
