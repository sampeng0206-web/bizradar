import React, { useEffect, useState } from 'react';
import {
  bulkAddCustomers,
  bulkAddSuppressions,
  fetchQuota,
  fetchSharedSettings,
  getMigrationRecord,
  getStoredConfig,
  saveSharedSettings,
  saveStoredConfig,
} from '../lib/api';
import {
  LegacySnapshot,
  migrateLegacySnapshotToD1,
  MigrationProgress,
  MigrationResultSummary,
  readLegacyIndexedDBSnapshot,
} from '../lib/legacyMigration';
import { DEFAULT_SETTINGS } from '../lib/services';
import {
  isCompanyContactComplete,
  MISSING_COMPANY_CONTACT_MESSAGE,
} from '../lib/templates';
import { AppSettings } from '../types';
import { D1QuotaStatus } from '../types/v1';

interface SettingsPageProps {
  onRepChanged?: (newRep: string) => void;
  onSalesRepsUpdated?: (reps: string[]) => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  onRepChanged,
  onSalesRepsUpdated,
}) => {
  const stored = getStoredConfig();
  const [workerUrl, setWorkerUrl] = useState(stored.workerUrl);
  const [appToken, setAppToken] = useState(stored.appToken);
  const [currentRep, setCurrentRep] = useState(stored.salesRep);

  const [salesReps, setSalesReps] = useState<string[]>(['Sam', '業務A', '業務B']);
  const [newRepName, setNewRepName] = useState('');
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [counts, setCounts] = useState({ suppressions: 0, customers: 0 });
  const [quota, setQuota] = useState<{
    d1: D1QuotaStatus;
    email: { sentToday: number; dailyLimit: number; remainingToday: number };
  } | null>(null);

  const [bulkSupText, setBulkSupText] = useState('');
  const [bulkCustText, setBulkCustText] = useState('');
  const [toast, setToast] = useState('');

  // 舊資料搬遷狀態
  const [migrating, setMigrating] = useState(false);
  const [migProgress, setMigProgress] = useState<MigrationProgress | null>(null);
  const [migResult, setMigResult] = useState<MigrationResultSummary | null>(null);
  const migrationRecord = getMigrationRecord();

  const loadAll = async () => {
    try {
      const [setRes, qRes] = await Promise.all([
        fetchSharedSettings(),
        fetchQuota(),
      ]);
      setSalesReps(setRes.salesReps);
      setSettings({
        ...DEFAULT_SETTINGS,
        ...(setRes.sharedSettings as Partial<AppSettings>),
      });
      setCounts(setRes.counts);
      setQuota(qRes);
    } catch (err) {
      setToast(`⚠️ 載入設定失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 4000);
  };

  const handleSaveLocalAuth = (e: React.FormEvent) => {
    e.preventDefault();
    saveStoredConfig({ workerUrl, appToken, salesRep: currentRep });
    onRepChanged?.(currentRep);
    showToast('✅ 已更新本機連線設定與目前業務名字');
    loadAll();
  };

  const handleAddRep = async () => {
    const name = newRepName.trim();
    if (!name) return;
    const next = Array.from(new Set([...salesReps, name]));
    await saveSharedSettings({ salesReps: next });
    setSalesReps(next);
    setNewRepName('');
    onSalesRepsUpdated?.(next);
    showToast(`✅ 已新增業務「${name}」至團隊名單`);
  };

  const handleRemoveRep = async (name: string) => {
    if (salesReps.length <= 1) {
      showToast('⚠️ 至少需保留一位業務');
      return;
    }
    const next = salesReps.filter((r) => r !== name);
    await saveSharedSettings({ salesReps: next });
    setSalesReps(next);
    onSalesRepsUpdated?.(next);
    showToast(`✅ 已移除業務「${name}」`);
  };

  const handleSaveSharedTemplates = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveSharedSettings({
      sharedSettings: {
        companyName: settings.companyName,
        companyAddress: settings.companyAddress,
        companyPhone: settings.companyPhone,
        companyWebsite: settings.companyWebsite,
        labelFormat: settings.labelFormat || '3x7',
        emailSubjectTemplate: settings.emailSubjectTemplate,
        emailBodyTemplate: settings.emailBodyTemplate,
        letterBodyTemplate: settings.letterBodyTemplate,
      },
    });
    showToast('✅ 已將公司簽名與信件範本儲存至共享資料庫');
  };

  const handleBulkSuppressions = async () => {
    const items = bulkSupText
      .split(/[\n,;，；\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) return;
    await bulkAddSuppressions(items);
    setBulkSupText('');
    showToast(`✅ 已將 ${items.length} 筆加入永久拒收名單`);
    loadAll();
  };

  const handleBulkCustomers = async () => {
    const items = bulkCustText
      .split(/[\n,;，；\s]+/)
      .map((s) => s.trim())
      .filter((s) => /^\d{7,8}$/.test(s));
    if (items.length === 0) return;
    await bulkAddCustomers(items);
    setBulkCustText('');
    showToast(`✅ 已將 ${items.length} 筆加入既有客戶排除名單`);
    loadAll();
  };

  const handleMigrateFromLocalIndexedDB = async () => {
    setMigrating(true);
    setMigResult(null);
    try {
      const snap = await readLegacyIndexedDBSnapshot();
      const res = await migrateLegacySnapshotToD1(snap, {
        defaultOwner: currentRep,
        onProgress: setMigProgress,
      });
      setMigResult(res);
      showToast('✅ 舊版 IndexedDB 資料已自動備份並搬遷至共享 D1！');
    } catch (err) {
      showToast(`❌ 搬遷失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMigrating(false);
    }
  };

  const handleMigrateFromJsonFile = async (file: File) => {
    setMigrating(true);
    setMigResult(null);
    try {
      const raw = JSON.parse(await file.text()) as Partial<LegacySnapshot>;
      const snap: LegacySnapshot = {
        leads: Array.isArray(raw.leads) ? raw.leads : [],
        sends: Array.isArray(raw.sends) ? raw.sends : [],
        suppressions: Array.isArray(raw.suppressions) ? raw.suppressions : [],
        customers: Array.isArray(raw.customers) ? raw.customers : [],
      };
      const res = await migrateLegacySnapshotToD1(snap, {
        skipBackupDownload: true,
        defaultOwner: currentRep,
        onProgress: setMigProgress,
      });
      setMigResult(res);
      showToast('✅ 舊備份 JSON 已成功匯入至共享 D1！');
    } catch (err) {
      showToast(`❌ JSON 搬遷失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMigrating(false);
    }
  };

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>⚙️ 系統設定與業務名單</h1>
          <p className="subtitle">
            業務名單、公司簽名、拒收名單皆儲存於共享 D1 資料庫；APP_TOKEN 與目前業務身分僅存於本機瀏覽器
          </p>
        </div>
      </div>

      {toast && <div className="card alert-info"><strong>{toast}</strong></div>}

      {/* 1. 業務名單管理 */}
      <div className="card">
        <h2>1. 業務名單（全團隊共用，認領與活動自動記錄）</h2>
        <div className="rep-chips-wrap">
          {salesReps.map((rep) => (
            <span key={rep} className="rep-chip">
              👤 {rep}
              {salesReps.length > 1 && (
                <button
                  type="button"
                  className="rep-chip-del"
                  onClick={() => handleRemoveRep(rep)}
                  title="移除"
                >
                  ✕
                </button>
              )}
            </span>
          ))}
        </div>
        <div className="inline-inputs" style={{ maxWidth: 420, marginTop: 10 }}>
          <input
            type="text"
            value={newRepName}
            onChange={(e) => setNewRepName(e.target.value)}
            placeholder="輸入新業務名字（例如：小陳）"
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleAddRep}
          >
            ➕ 新增業務
          </button>
        </div>
      </div>

      {/* 2. 本機連線與身分 */}
      <form className="card" onSubmit={handleSaveLocalAuth}>
        <h2>2. 本機連線與目前業務身分</h2>
        <div className="filter-grid">
          <label>
            目前業務身分
            <select
              value={currentRep}
              onChange={(e) => setCurrentRep(e.target.value)}
            >
              {Array.from(new Set([...salesReps, currentRep].filter(Boolean))).map(
                (r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                )
              )}
            </select>
          </label>
          <label>
            共用 APP_TOKEN
            <input
              type="password"
              value={appToken}
              onChange={(e) => setAppToken(e.target.value)}
            />
          </label>
          <label className="span-2">
            Cloudflare Worker 網址
            <input
              type="text"
              value={workerUrl}
              onChange={(e) => setWorkerUrl(e.target.value)}
            />
          </label>
        </div>
        <div className="form-actions" style={{ marginTop: 12 }}>
          <button type="submit" className="btn btn-primary btn-sm">
            💾 儲存本機連線設定
          </button>
        </div>
      </form>

      {/* 3. 免費額度監控 */}
      {quota && (
        <div className="card">
          <h2>3. 免費方案額度狀態（帳號共用額度）</h2>
          <div className="form-row-2">
            <div className="stat-box">
              <span className="stat-label">
                D1 今日寫入量（帳號共用額度｜{quota.d1.resetNote}）
              </span>
              <strong className="stat-value">
                {quota.d1.writesCount.toLocaleString()} /{' '}
                {quota.d1.dailyWriteLimit.toLocaleString()}
              </strong>
              <span className="muted-code">
                同 Cloudflare 帳號內所有專案（含 bizradar-db 與 life_trigger_db）共用每日免費額度
              </span>
            </div>
            <div className="stat-box">
              <span className="stat-label">Resend 今日寄信量（台灣時間）</span>
              <strong className="stat-value">
                {quota.email.sentToday} / {quota.email.dailyLimit}
              </strong>
            </div>
          </div>
        </div>
      )}

      {/* 4. 舊資料搬遷（IndexedDB / JSON 備份 -> D1） */}
      <div className="card">
        <h2>4. 舊資料搬遷（本機 IndexedDB 或 JSON 備份 → 共享 D1）</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          搬遷前會先自動下載一份含日期的本機 JSON 備份；舊版 14 種狀態自動對應為新版 7 種狀態（無法對應者自動歸類為「待查證」）。
        </p>
        {migrationRecord && (
          <p style={{ color: '#0f766e', fontWeight: 600 }}>
            ✅ 上次搬遷時間：{migrationRecord.at.slice(0, 19).replace('T', ' ')}（企業{' '}
            {migrationRecord.summary.companies ?? 0} 筆、跟進{' '}
            {migrationRecord.summary.leads ?? 0} 筆、活動{' '}
            {migrationRecord.summary.activities ?? 0} 筆）
          </p>
        )}
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={migrating}
            onClick={handleMigrateFromLocalIndexedDB}
          >
            {migrating ? '搬遷中...' : '🔄 立即從本機 IndexedDB 備份並搬遷至 D1'}
          </button>
          <label className="btn btn-outline btn-sm">
            📂 從舊 JSON 備份檔匯入至 D1
            <input
              type="file"
              accept=".json,application/json"
              hidden
              disabled={migrating}
              onChange={(e) => {
                if (e.target.files?.[0]) {
                  handleMigrateFromJsonFile(e.target.files[0]);
                }
                e.target.value = '';
              }}
            />
          </label>
        </div>
        {migProgress && (
          <p className="muted" style={{ marginTop: 8 }}>
            {migProgress.stage}（{migProgress.done}/{migProgress.total}）
          </p>
        )}
        {migResult && (
          <div className="alert-info" style={{ padding: 10, borderRadius: 6, marginTop: 10 }}>
            <strong>
              搬遷完成！備份檔：{migResult.backupFileName} ｜ 企業 {migResult.companies} 筆、跟進{' '}
              {migResult.leads} 筆、活動 {migResult.activities} 筆、拒收 {migResult.suppressions} 筆、既有客戶{' '}
              {migResult.customers} 筆
            </strong>
          </div>
        )}
      </div>

      {/* 5. 公司簽名與信件範本 */}
      <form className="card" onSubmit={handleSaveSharedTemplates}>
        <h2>5. 公司聯絡資訊與邀請函範本（全團隊共用）</h2>
        {!isCompanyContactComplete(settings) && (
          <div
            className="alert-danger"
            style={{ padding: 10, borderRadius: 6, marginBottom: 12 }}
          >
            <strong>
              ⚠️ {MISSING_COMPANY_CONTACT_MESSAGE}（未填寫完整前，邀請函列印與寄信按鈕將自動停用）
            </strong>
          </div>
        )}
        <div className="filter-grid">
          <label>
            公司全名
            <input
              type="text"
              value={settings.companyName}
              onChange={(e) =>
                setSettings({ ...settings, companyName: e.target.value })
              }
            />
          </label>
          <label>
            公司電話（紙本拒收專線）
            <input
              type="text"
              value={settings.companyPhone}
              onChange={(e) =>
                setSettings({ ...settings, companyPhone: e.target.value })
              }
            />
          </label>
          <label>
            公司地址
            <input
              type="text"
              value={settings.companyAddress}
              onChange={(e) =>
                setSettings({ ...settings, companyAddress: e.target.value })
              }
            />
          </label>
          <label>
            公司官網
            <input
              type="text"
              value={settings.companyWebsite}
              onChange={(e) =>
                setSettings({ ...settings, companyWebsite: e.target.value })
              }
            />
          </label>
          <label className="span-2">
            A4 地址標籤貼紙格式（邀請函頁列印標籤用）
            <select
              value={settings.labelFormat || '3x7'}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  labelFormat: e.target.value as '3x7' | '2x7',
                })
              }
            >
              <option value="3x7">3×7（每張 A4 共 21 格｜常見標準地址貼紙）</option>
              <option value="2x7">2×7（每張 A4 共 14 格｜寬版大字地址貼紙）</option>
            </select>
          </label>
        </div>
        <div className="form-row-2" style={{ marginTop: 12 }}>
          <label>
            Email 內文範本
            <textarea
              rows={8}
              value={settings.emailBodyTemplate}
              onChange={(e) =>
                setSettings({ ...settings, emailBodyTemplate: e.target.value })
              }
            />
          </label>
          <label>
            紙本邀請函範本
            <textarea
              rows={8}
              value={settings.letterBodyTemplate}
              onChange={(e) =>
                setSettings({ ...settings, letterBodyTemplate: e.target.value })
              }
            />
          </label>
        </div>
        <div className="form-actions" style={{ marginTop: 12 }}>
          <button type="submit" className="btn btn-primary btn-sm">
            💾 儲存共享範本
          </button>
        </div>
      </form>

      {/* 6. 永久拒收與既有客戶排除 */}
      <div className="card">
        <h2>6. 永久拒收與既有客戶排除名單（全團隊即時生效）</h2>
        <div className="form-row-2">
          <div>
            <label>
              批次加入拒收（目前 {counts.suppressions} 筆；貼上統編或 Email）
              <textarea
                rows={4}
                value={bulkSupText}
                onChange={(e) => setBulkSupText(e.target.value)}
                placeholder="12345678&#10;optout@example.com"
              />
            </label>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              style={{ marginTop: 6 }}
              onClick={handleBulkSuppressions}
            >
              ➕ 加入永久拒收
            </button>
          </div>
          <div>
            <label>
              批次加入既有客戶排除（目前 {counts.customers} 筆；貼上 8 碼統編）
              <textarea
                rows={4}
                value={bulkCustText}
                onChange={(e) => setBulkCustText(e.target.value)}
                placeholder="20828393&#10;87654321"
              />
            </label>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              style={{ marginTop: 6 }}
              onClick={handleBulkCustomers}
            >
              ➕ 加入既有客戶排除
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
