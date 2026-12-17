import React, { useEffect, useState } from 'react';
import Papa from 'papaparse';
import {
  fetchGovSyncStatus,
  fetchImportCheckpoints,
  fetchQuota,
  GovSyncStatusResponse,
  importCompaniesBatch,
  triggerGovSyncLatest,
} from '../lib/api';
import {
  autoMapHeaders,
  CsvErrorRow,
  decodeCsvBuffer,
  HeaderMapping,
  parseCsvTextWithMapping,
} from '../lib/csvParser';
import { D1QuotaStatus, ImportCheckpointItem } from '../types/v1';

interface ParsedUploadRow {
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

const BATCH_SIZE = 180; // 180 筆 / 請求 -> 20 條多列 INSERT (<= 50 SQL 查詢限制)
const COMPANIES_WRITES_PER_ROW = 7; // companies 表含主鍵與 5 個查詢索引，每筆實際計為 7 次 D1 rows_written

export const ImportPage: React.FC = () => {
  const [quota, setQuota] = useState<D1QuotaStatus | null>(null);
  const [checkpoints, setCheckpoints] = useState<ImportCheckpointItem[]>([]);
  const [syncState, setSyncState] = useState<GovSyncStatusResponse['syncState'] | null>(
    null
  );
  const [syncingLatest, setSyncingLatest] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [isDragging, setIsDragging] = useState(false);

  // 解析後待確認上傳的佇列（上傳前先顯示預估筆數與預估寫入量）
  const [stagedRows, setStagedRows] = useState<ParsedUploadRow[]>([]);
  const [stagedFileNames, setStagedFileNames] = useState<string[]>([]);
  const [stagedErrors, setStagedErrors] = useState<CsvErrorRow[]>([]);
  const [parsing, setParsing] = useState(false);

  // 分批上傳進度與續傳狀態
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    done: number;
    total: number;
    pausedQuota: boolean;
    message: string;
  } | null>(null);
  const [resumeOffset, setResumeOffset] = useState(0);
  const [activeJobId, setActiveJobId] = useState('');

  const loadMeta = async () => {
    try {
      const [qRes, cpRes, syncRes] = await Promise.all([
        fetchQuota(),
        fetchImportCheckpoints(),
        fetchGovSyncStatus().catch(() => null),
      ]);
      setQuota(qRes.d1);
      setCheckpoints(cpRes.checkpoints);
      if (syncRes?.ok) {
        setSyncState(syncRes.syncState);
      }
    } catch {
      // ignore initial meta error
    }
  };

  useEffect(() => {
    loadMeta();
  }, []);

  const handleSyncLatestOneClick = async () => {
    setSyncingLatest(true);
    setSyncMessage('🔍 正在連線政府資料開放平臺（6047 公司＋6668 商業）檢查最新公布月份...');
    try {
      let loops = 0;
      const MAX_LOOPS = 35;
      while (loops < MAX_LOOPS) {
        loops++;
        const res = await triggerGovSyncLatest({
          forceCheck: loops === 1,
          maxRows: 252,
        });
        setQuota(res.quota);
        setSyncState(res.state);
        setSyncMessage(res.message);
        if (!res.hasMoreWork || res.action === 'noop' || res.action === 'paused_quota' || res.action === 'error') {
          break;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSyncMessage(`⚠️ ${msg}`);
    } finally {
      setSyncingLatest(false);
      await loadMeta();
    }
  };

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter((f) =>
      f.name.toLowerCase().endsWith('.csv')
    );
    if (files.length === 0) return;

    setParsing(true);
    setUploadProgress(null);
    setResumeOffset(0);

    const dedupMap = new Map<string, ParsedUploadRow>();
    const allErrors: CsvErrorRow[] = [];
    const names: string[] = [];

    for (const file of files) {
      const buffer = await file.arrayBuffer();
      const { text, encoding } = decodeCsvBuffer(buffer);
      const preview = Papa.parse<Record<string, string>>(text, {
        header: true,
        preview: 1,
        skipEmptyLines: true,
      });
      const headers = preview.meta.fields || [];
      const { mapping, missingRequired } = autoMapHeaders(headers);
      names.push(`${file.name} (${encoding.toUpperCase()})`);

      if (missingRequired.length > 0) {
        allErrors.push({
          fileName: file.name,
          rowNumber: 1,
          taxId: '',
          name: '',
          reason: `表頭缺少必要欄位：${missingRequired.join(', ')}`,
          rawRow: {},
        });
        continue;
      }

      const parsed = parseCsvTextWithMapping({
        csvText: text,
        fileName: file.name,
        mapping: mapping as HeaderMapping,
      });
      allErrors.push(...parsed.errors);

      for (const [taxId, lead] of parsed.leadsMap.entries()) {
        if (!dedupMap.has(taxId)) {
          dedupMap.set(taxId, {
            taxId,
            name: lead.name,
            companyType:
              lead.orgType === '行號' || lead.source === 'business'
                ? '行號'
                : '公司',
            city: lead.city,
            address: lead.address,
            representative: lead.representative,
            capital: lead.capital,
            setupDate: lead.setupDate,
            score: lead.score,
          });
        }
      }
    }

    // 依設立日期由新到舊排序（確保若遇到每日額度暫停，最新月份的名單先入庫！）
    const sorted = Array.from(dedupMap.values()).sort((a, b) =>
      b.setupDate.localeCompare(a.setupDate)
    );

    const jobKey = `import_${new Date().toISOString().slice(0, 10)}_${files.length}files_${sorted.length}`;
    setStagedRows(sorted);
    setStagedFileNames(names);
    setStagedErrors(allErrors);
    setActiveJobId(jobKey);

    // 檢查是否有同 jobId 的續傳點
    const existingCp = checkpoints.find(
      (c) => c.job_id === jobKey && c.status !== 'completed' && c.status !== 'cancelled'
    );
    setResumeOffset(existingCp ? existingCp.processed_rows : 0);
    setParsing(false);
  };

  const remainingToUpload = Math.max(0, stagedRows.length - resumeOffset);
  const estimatedWrites =
    remainingToUpload * COMPANIES_WRITES_PER_ROW +
    Math.ceil(remainingToUpload / BATCH_SIZE) * 4;
  const exceedsTodayQuota =
    quota !== null && estimatedWrites > quota.remainingWrites;

  const handleStartBatchImport = async () => {
    if (stagedRows.length === 0) return;
    setUploading(true);
    const jobId =
      activeJobId ||
      `import_${new Date().toISOString().slice(0, 10)}_${stagedRows.length}`;
    const fileLabel = stagedFileNames.slice(0, 3).join('、');

    let processed = resumeOffset;
    setUploadProgress({
      done: processed,
      total: stagedRows.length,
      pausedQuota: false,
      message: '開始分批寫入共享 D1 資料庫...',
    });

    while (processed < stagedRows.length) {
      const chunk = stagedRows.slice(processed, processed + BATCH_SIZE);
      try {
        const res = await importCompaniesBatch({
          jobId,
          fileName: fileLabel,
          totalRows: stagedRows.length,
          processedSoFar: processed,
          rows: chunk,
        });
        processed += res.processed;
        setResumeOffset(processed);
        setQuota(res.quota);
        setUploadProgress({
          done: processed,
          total: stagedRows.length,
          pausedQuota: false,
          message: `已寫入 ${processed.toLocaleString()} / ${stagedRows.length.toLocaleString()} 筆（今日剩餘安全寫入額度：${res.quota.remainingWrites.toLocaleString()}）`,
        });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : String(err);
        if (code === 'D1_DAILY_QUOTA_EXCEEDED') {
          setUploadProgress({
            done: processed,
            total: stagedRows.length,
            pausedQuota: true,
            message: `${msg}。已完成 ${processed.toLocaleString()} 筆並自動存檔，明天 08:00 後可從第 ${(processed + 1).toLocaleString()} 筆續傳，不會重複寫入！`,
          });
        } else {
          setUploadProgress({
            done: processed,
            total: stagedRows.length,
            pausedQuota: false,
            message: `❌ 匯入中斷（已成功 ${processed.toLocaleString()} 筆）：${msg}`,
          });
        }
        break;
      }
    }

    if (processed >= stagedRows.length) {
      setUploadProgress({
        done: stagedRows.length,
        total: stagedRows.length,
        pausedQuota: false,
        message: `✅ 全部 ${stagedRows.length.toLocaleString()} 筆匯入完成！已依統編去重且完全保留既有跟進紀錄與拒收名單。`,
      });
    }

    setUploading(false);
    await loadMeta();
  };

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>📥 匯入與同步經濟部新設企業名單</h1>
          <p className="subtitle">
            只保留「最新三個月」做商業模式驗證：每月 14 日政府更新後自動／一鍵匯入最新一個月，名單頁預設永遠顯示最新三個月（分批寫入、絕不覆蓋跟進紀錄）
          </p>
        </div>
        <div className="official-links">
          <a
            href="https://data.gov.tw/dataset/6047"
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm btn-primary"
          >
            公司清冊 (6047)
          </a>
          <a
            href="https://data.gov.tw/dataset/6668"
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm btn-accent"
          >
            商業清冊 (6668)
          </a>
        </div>
      </div>

      {/* D1 每日免費額度狀態 */}
      {quota && (
        <div className="card">
          <div className="section-title-row">
            <strong>
              📊 Cloudflare D1 今日寫入額度（帳號共用額度｜保留 ≥22,000 筆給其他應用｜{quota.resetNote}）
            </strong>
            <span>
              已用 <strong>{quota.writesCount.toLocaleString()}</strong> / 安全上限{' '}
              <strong>{quota.dailyWriteLimit.toLocaleString()}</strong>（剩餘{' '}
              <strong style={{ color: quota.remainingWrites < 5000 ? '#b91c1c' : '#0f766e' }}>
                {quota.remainingWrites.toLocaleString()}
              </strong>{' '}
              次寫入）
            </span>
          </div>
          <div className="progress-track">
            <div
              className="progress-fill"
              style={{
                width: `${Math.min(
                  100,
                  Math.round((quota.writesCount / quota.dailyWriteLimit) * 100)
                )}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* 自動排程與一鍵同步最新月份 */}
      <div className="card">
        <div className="section-title-row">
          <h3 style={{ margin: 0 }}>🔄 政府最新月份自動排程／一鍵同步（6047 公司＋6668 商業）</h3>
          <button
            type="button"
            className="btn btn-primary"
            disabled={syncingLatest}
            onClick={handleSyncLatestOneClick}
          >
            {syncingLatest ? '⏳ 同步中...' : '🚀 一鍵同步最新月份'}
          </button>
        </div>
        <p className="muted" style={{ margin: '8px 0 8px' }}>
          系統已啟用 Worker 每日台灣時間 08:00–09:58 自動排程（Cron Trigger）：若超過當日安全額度會自動於隔日 08:00 後續傳；每月 14 日經濟部更新後會自動抓取最新公布月份入庫，名單頁預設永遠顯示最新三個月。
        </p>
        {syncState && (
          <div className="muted" style={{ fontSize: 13 }}>
            最新偵測公布月份：<strong>{syncState.latestPublishedYm || '尚未檢查'}</strong>
            {syncState.lastCheckedAt
              ? ` ｜ 上次檢查：${syncState.lastCheckedAt.slice(0, 16).replace('T', ' ')} UTC`
              : ''}
            {syncState.queuedBackfill && syncState.queuedBackfill.status !== 'completed' ? (
              <div>
                待續傳項目：<strong>{syncState.queuedBackfill.label}</strong>（
                {syncState.queuedBackfill.processedRows.toLocaleString()} /{' '}
                {syncState.queuedBackfill.totalRows.toLocaleString()} 筆，狀態：{syncState.queuedBackfill.status}）
              </div>
            ) : null}
          </div>
        )}
        {syncMessage && (
          <div className="alert-info" style={{ padding: 10, borderRadius: 6, marginTop: 10 }}>
            <strong>{syncMessage}</strong>
          </div>
        )}
      </div>

      {/* 手動下載指令說明 */}
      <div className="card">
        <h3>⚡ 本機手動下載官方 CSV（備用）</h3>
        <p className="muted" style={{ margin: '4px 0 8px' }}>
          若需於本機下載最新月份 CSV 至 <code>data/raw/</code>（已列入 .gitignore 絕不上傳 GitHub），可執行：
        </p>
        <div className="code-snippet-row">
          <code>npm run fetch:gov:latest</code>
          <span className="muted">（下載政府目前最新公布月份）</span>
        </div>
      </div>

      {/* 拖放區 */}
      <div
        className={`dropzone ${isDragging ? 'dropzone-active' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (e.dataTransfer.files) handleFilesSelected(e.dataTransfer.files);
        }}
      >
        <p className="dropzone-title">
          {parsing
            ? '⏳ 正在解析 CSV 並依統一編號去重...'
            : '將 data/raw/ 中的一或多個官方 CSV 拖放至此，或點擊選擇檔案'}
        </p>
        <p className="muted">
          自動偵測 UTF-8 / Big5 編碼、支援「公司所在地／商業所在地」、解析民國日期與縣市、預先評分，寫入前會顯示實際 D1 寫入量預估。
        </p>
        <label className="btn btn-outline">
          選擇 CSV 檔案（可多選）
          <input
            type="file"
            accept=".csv,text/csv"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) handleFilesSelected(e.target.files);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      {/* 匯入前預估與確認區 */}
      {stagedRows.length > 0 && (
        <div className="card">
          <h2>📋 匯入前預估（確認後開始分批寫入 D1）</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            已選檔案：{stagedFileNames.join('、')}
          </p>

          <div className="stats-grid-3">
            <div className="stat-box">
              <span className="stat-label">本次預計匯入家數</span>
              <strong className="stat-value">
                {stagedRows.length.toLocaleString()}
              </strong>
            </div>
            <div className="stat-box">
              <span className="stat-label">預估實際 D1 寫入量（含索引 7×）</span>
              <strong className="stat-value">
                {estimatedWrites.toLocaleString()}
              </strong>
              <span className="muted-code">
                每批 {BATCH_SIZE} 筆（約 {Math.ceil(remainingToUpload / BATCH_SIZE)} 批）
              </span>
            </div>
            <div className="stat-box">
              <span className="stat-label">異常／略過列數</span>
              <strong className="stat-value">{stagedErrors.length}</strong>
            </div>
          </div>

          {exceedsTodayQuota && (
            <div className="alert-info" style={{ padding: 10, borderRadius: 6, marginBottom: 12 }}>
              <strong>
                ℹ️ 預估寫入量（{estimatedWrites.toLocaleString()}）超過今日剩餘安全額度（
                {quota?.remainingWrites.toLocaleString()}）。系統會先寫入最新月份的名單，達到安全上限時自動暫停存檔（保留 ≥22,000 額度給其他應用），明天 08:00 後可續傳！
              </strong>
            </div>
          )}

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={uploading || remainingToUpload === 0}
              onClick={handleStartBatchImport}
            >
              {uploading
                ? '⏳ 分批寫入中...'
                : resumeOffset > 0
                  ? `▶️ 從第 ${(resumeOffset + 1).toLocaleString()} 筆續傳（剩餘 ${remainingToUpload.toLocaleString()} 筆）`
                  : `🚀 開始分批匯入（${remainingToUpload.toLocaleString()} 筆）`}
            </button>
          </div>

          {uploadProgress && (
            <div style={{ marginTop: 14 }}>
              <strong className={uploadProgress.pausedQuota ? 'text-danger' : ''}>
                {uploadProgress.message}
              </strong>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${Math.round(
                      (uploadProgress.done / Math.max(1, uploadProgress.total)) * 100
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* 歷史匯入續傳紀錄 */}
      {checkpoints.length > 0 && (
        <div className="card">
          <h3>🕒 近期匯入進度與續傳紀錄</h3>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>檔案</th>
                  <th>進度</th>
                  <th>狀態</th>
                  <th>更新時間</th>
                </tr>
              </thead>
              <tbody>
                {checkpoints.slice(0, 10).map((cp) => (
                  <tr key={cp.job_id}>
                    <td>{cp.file_name}</td>
                    <td>
                      {cp.processed_rows.toLocaleString()} /{' '}
                      {cp.total_rows.toLocaleString()}
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          cp.status === 'completed'
                            ? 'badge-org'
                            : cp.status === 'paused_quota'
                              ? 'badge-overdue'
                              : 'badge-unclaimed'
                        }`}
                      >
                        {cp.status === 'completed'
                          ? '已完成'
                          : cp.status === 'paused_quota'
                            ? '額度暫停（明日 08:00 自動續傳）'
                            : cp.status === 'cancelled'
                              ? '已取消（不在最新三個月）'
                              : '進行中'}
                      </span>
                    </td>
                    <td>{cp.updated_at.slice(0, 16).replace('T', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
