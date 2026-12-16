import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Papa from 'papaparse';
import QRCode from 'qrcode';
import {
  createInvitationTokens,
  fetchFollowedLeads,
  fetchSharedSettings,
  markLettersSent,
  sendInvitationEmail,
} from '../lib/api';
import { DEFAULT_SETTINGS, formatRecommendedServicesPitch } from '../lib/services';
import {
  isCompanyContactComplete,
  MISSING_COMPANY_CONTACT_MESSAGE,
} from '../lib/templates';
import { AppSettings } from '../types';
import { FollowedLeadItem } from '../types/v1';

interface CustomDraft {
  subject: string;
  emailBody: string;
  letterBody: string;
}

interface SignedQrPair {
  token: string;
  surveyUrl: string;
  unsubscribeUrl: string;
  surveyQrDataUrl: string;
  unsubQrDataUrl: string;
}

function renderForLead(
  template: string,
  lead: FollowedLeadItem,
  settings: AppSettings
): string {
  const recommendedPitch = formatRecommendedServicesPitch(
    lead.recommendedServices,
    settings.services,
    3
  );
  return (template || '')
    .replace(/\{\{公司名稱\}\}/g, lead.name || '')
    .replace(/\{\{負責人\}\}/g, lead.representative || '負責人')
    .replace(/\{\{推薦服務\}\}/g, recommendedPitch)
    .replace(/\{\{公司全名\}\}/g, settings.companyName || '')
    .replace(/\{\{地址\}\}/g, settings.companyAddress || '')
    .replace(/\{\{電話\}\}/g, settings.companyPhone || '')
    .replace(/\{\{官網\}\}/g, settings.companyWebsite || '');
}

export const ApprovalQueuePage: React.FC = () => {
  const [leads, setLeads] = useState<FollowedLeadItem[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, CustomDraft>>({});
  const [previewLeadId, setPreviewLeadId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  // Email 發送進度
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailProgress, setEmailProgress] = useState<{
    done: number;
    total: number;
    message: string;
  } | null>(null);

  // A4 列印批次狀態
  const [printBatch, setPrintBatch] = useState<FollowedLeadItem[]>([]);
  const [qrMap, setQrMap] = useState<Record<string, SignedQrPair>>({});
  const [printMode, setPrintMode] = useState<'letters' | 'labels'>('letters');
  const [signingPrint, setSigningPrint] = useState(false);

  const loadQueue = async () => {
    setLoading(true);
    setError('');
    try {
      const [leadsRes, settingsRes] = await Promise.all([
        fetchFollowedLeads({ excludeOptOut: true }),
        fetchSharedSettings().catch(() => ({ sharedSettings: {} })),
      ]);

      const mergedSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ...(settingsRes.sharedSettings as Partial<AppSettings>),
      };
      setSettings(mergedSettings);

      // 顯示非已成交／非暫無需求／非拒收之跟進名單
      const candidates = leadsRes.items.filter(
        (l) => !['已成交', '暫無需求', '拒收'].includes(l.status)
      );
      setLeads(candidates);

      const nextDrafts: Record<string, CustomDraft> = {};
      for (const l of candidates) {
        nextDrafts[l.taxId] = {
          subject: renderForLead(
            mergedSettings.emailSubjectTemplate,
            l,
            mergedSettings
          ),
          emailBody: renderForLead(
            mergedSettings.emailBodyTemplate,
            l,
            mergedSettings
          ),
          letterBody: renderForLead(
            mergedSettings.letterBodyTemplate,
            l,
            mergedSettings
          ),
        };
      }
      setDrafts(nextDrafts);
      if (candidates.length > 0 && !previewLeadId) {
        setPreviewLeadId(candidates[0].taxId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '載入邀請函名單失敗');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadQueue();
  }, []);

  const selectedLeads = useMemo(
    () => leads.filter((l) => selectedIds.has(l.taxId)),
    [leads, selectedIds]
  );

  const eligibleEmailLeads = useMemo(
    () =>
      selectedLeads.filter(
        (l) => Boolean(l.email?.trim()) && (l.contactCount || 0) < 2
      ),
    [selectedLeads]
  );

  const eligiblePrintLeads = useMemo(
    () => selectedLeads.filter((l) => (l.contactCount || 0) < 2),
    [selectedLeads]
  );

  const toggleSelect = (taxId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taxId)) next.delete(taxId);
      else next.add(taxId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === leads.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(leads.map((l) => l.taxId)));
    }
  };

  const companyContactComplete = useMemo(
    () => isCompanyContactComplete(settings),
    [settings.companyName, settings.companyAddress, settings.companyPhone]
  );

  const handleSendEmails = async () => {
    if (!companyContactComplete) {
      setError(MISSING_COMPANY_CONTACT_MESSAGE);
      return;
    }
    if (eligibleEmailLeads.length === 0) return;
    setSendingEmail(true);
    setEmailProgress({
      done: 0,
      total: eligibleEmailLeads.length,
      message: '開始透過 Resend 逐封寄送（每封間隔 3 秒）...',
    });

    for (let i = 0; i < eligibleEmailLeads.length; i++) {
      const lead = eligibleEmailLeads[i];
      const draft = drafts[lead.taxId];
      const startMs = Date.now();
      try {
        const res = await sendInvitationEmail({
          taxId: lead.taxId,
          to: lead.email.trim(),
          subject: draft?.subject || settings.emailSubjectTemplate,
          text: draft?.emailBody || settings.emailBodyTemplate,
        });
        setEmailProgress({
          done: i + 1,
          total: eligibleEmailLeads.length,
          message: `✅ 已寄出：${lead.name}（今日剩餘額度：${res.remainingToday ?? '-'}）`,
        });
      } catch (err) {
        const status = (err as { status?: number })?.status;
        const msg = err instanceof Error ? err.message : String(err);
        if (status === 429) {
          setEmailProgress({
            done: i,
            total: eligibleEmailLeads.length,
            message: `⚠️ ${msg}，已自動停止寄送`,
          });
          break;
        }
        setEmailProgress({
          done: i + 1,
          total: eligibleEmailLeads.length,
          message: `❌ ${lead.name} 發送失敗：${msg}`,
        });
      }

      if (i < eligibleEmailLeads.length - 1) {
        const waitMs = Math.max(0, 3000 - (Date.now() - startMs));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    setSendingEmail(false);
    await loadQueue();
  };

  const handlePreparePrintBatch = async () => {
    if (!companyContactComplete) {
      setError(MISSING_COMPANY_CONTACT_MESSAGE);
      return;
    }
    if (eligiblePrintLeads.length === 0) return;
    setSigningPrint(true);
    setToast('');
    try {
      const res = await createInvitationTokens(
        eligiblePrintLeads.map((l) => l.taxId),
        'letter'
      );
      const nextQrMap: Record<string, SignedQrPair> = {};
      const validLeads: FollowedLeadItem[] = [];

      for (const lead of eligiblePrintLeads) {
        const pair = res.tokens[lead.taxId];
        if (!pair) continue;
        const [surveyQrDataUrl, unsubQrDataUrl] = await Promise.all([
          QRCode.toDataURL(pair.surveyUrl, { width: 120, margin: 1 }),
          QRCode.toDataURL(pair.unsubscribeUrl, { width: 120, margin: 1 }),
        ]);
        nextQrMap[lead.taxId] = {
          token: pair.token,
          surveyUrl: pair.surveyUrl,
          unsubscribeUrl: pair.unsubscribeUrl,
          surveyQrDataUrl,
          unsubQrDataUrl,
        };
        validLeads.push(lead);
      }

      setQrMap(nextQrMap);
      setPrintBatch(validLeads);
      if (res.excludedTaxIds.length > 0) {
        setToast(
          `⚠️ 已自動排除 ${res.excludedTaxIds.length} 家拒收／既有客戶，剩餘 ${validLeads.length} 家已產生專屬問卷與拒收 QR 碼！`
        );
      } else {
        setToast(
          `✅ 已為 ${validLeads.length} 家產生專屬問卷 QR 碼與拒收 QR 碼，可按下方按鈕列印／存成 A4 PDF！`
        );
      }
    } catch (err) {
      setToast(`❌ 產生 QR 碼失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSigningPrint(false);
    }
  };

  const handleMarkPaperSent = async () => {
    const targets = printBatch.length > 0 ? printBatch : eligiblePrintLeads;
    if (targets.length === 0) return;
    try {
      await markLettersSent(targets.map((l) => l.taxId));
      setToast(`✅ 已記錄 ${targets.length} 家紙本邀請函寄出，並寫入跟進活動紀錄！`);
      setPrintBatch([]);
      setSelectedIds(new Set());
      await loadQueue();
    } catch (err) {
      setToast(`❌ 標記失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportMailingCsv = () => {
    const targets = printBatch.length > 0 ? printBatch : eligiblePrintLeads;
    if (targets.length === 0) return;
    const rows = targets.map((l) => ({
      統編: l.taxId,
      公司名稱: l.name,
      地址: l.address,
      問卷連結: qrMap[l.taxId]?.surveyUrl || '',
    }));
    const csv = '\uFEFF' + Papa.unparse(rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bizradar-mailing-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const previewLead =
    leads.find((l) => l.taxId === previewLeadId) || leads[0] || null;

  const labelSheets = useMemo(() => {
    const sheets: FollowedLeadItem[][] = [];
    for (let i = 0; i < printBatch.length; i += 24) {
      sheets.push(printBatch.slice(i, i + 24));
    }
    return sheets;
  }, [printBatch]);

  return (
    <div className="page-container">
      <div className="no-print">
        <div className="page-header">
          <div>
            <h1>✉️ 邀請函（A4 PDF 列印與 Resend 開發信）</h1>
            <p className="subtitle">
              僅顯示跟進中且未拒收的企業（共 {leads.length} 家）｜ 選取多家即可產生含「問卷 QR 碼」與「拒收 QR 碼」的 A4 邀請函
            </p>
          </div>
          <div className="header-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                !companyContactComplete ||
                sendingEmail ||
                eligibleEmailLeads.length === 0
              }
              title={
                !companyContactComplete
                  ? MISSING_COMPANY_CONTACT_MESSAGE
                  : undefined
              }
              onClick={handleSendEmails}
            >
              📧 寄送 Email（{eligibleEmailLeads.length} 家）
            </button>
            <button
              type="button"
              className="btn btn-accent"
              disabled={
                !companyContactComplete ||
                signingPrint ||
                eligiblePrintLeads.length === 0
              }
              title={
                !companyContactComplete
                  ? MISSING_COMPANY_CONTACT_MESSAGE
                  : undefined
              }
              onClick={handlePreparePrintBatch}
            >
              {signingPrint
                ? '產生 QR 碼中...'
                : `🖨️ 產生 A4 PDF 邀請函（${eligiblePrintLeads.length} 家）`}
            </button>
          </div>
        </div>

        {!companyContactComplete && (
          <div className="card alert-danger">
            <div className="section-title-row">
              <strong>⚠️ {MISSING_COMPANY_CONTACT_MESSAGE}</strong>
              <Link to="/settings" className="btn btn-primary btn-sm">
                前往設定頁填寫
              </Link>
            </div>
          </div>
        )}

        {toast && <div className="card alert-info"><strong>{toast}</strong></div>}
        {error && <div className="card alert-danger"><strong>⚠️ {error}</strong></div>}

        {emailProgress && (
          <div className="card">
            <strong>
              Email 寄送進度：{emailProgress.done} / {emailProgress.total}
            </strong>
            <p style={{ margin: '6px 0 0' }}>{emailProgress.message}</p>
          </div>
        )}

        {printBatch.length > 0 && (
          <div className="card alert-info">
            <div className="section-title-row">
              <h3>🖨️ 已就緒 A4 列印批次（{printBatch.length} 家，含專屬問卷與拒收 QR 碼）</h3>
              <div className="header-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!companyContactComplete}
                  title={
                    !companyContactComplete
                      ? MISSING_COMPANY_CONTACT_MESSAGE
                      : undefined
                  }
                  onClick={() => {
                    if (!companyContactComplete) {
                      setError(MISSING_COMPANY_CONTACT_MESSAGE);
                      return;
                    }
                    setPrintMode('letters');
                    setTimeout(() => window.print(), 100);
                  }}
                >
                  🖨️ 列印／存成 A4 PDF（含回郵意向單）
                </button>
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  onClick={() => {
                    setPrintMode('labels');
                    setTimeout(() => window.print(), 100);
                  }}
                >
                  🏷️ 列印 3×8 地址標籤
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={handleExportMailingCsv}
                >
                  ⬇️ 匯出郵寄清單
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleMarkPaperSent}
                >
                  ✅ 標記已寄出
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="form-row-2" style={{ alignItems: 'flex-start' }}>
          <div className="card">
            <div className="section-title-row">
              <h3>可寄送跟進名單（{leads.length} 家）</h3>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={toggleSelectAll}
              >
                {selectedIds.size === leads.length && leads.length > 0
                  ? '取消全選'
                  : '全選'}
              </button>
            </div>
            {loading ? (
              <p className="muted">載入中...</p>
            ) : leads.length === 0 ? (
              <p className="muted">
                目前沒有跟進中的客戶。請先到「名單」頁按「➕ 加入跟進」。
              </p>
            ) : (
              <div className="table-scroll">
                <table className="data-table interactive-table">
                  <thead>
                    <tr>
                      <th style={{ width: 36 }}>選</th>
                      <th>企業名稱</th>
                      <th style={{ width: 70 }}>狀態</th>
                      <th>管道</th>
                      <th style={{ width: 64 }}>接觸</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leads.map((lead) => (
                      <tr
                        key={lead.taxId}
                        onClick={() => setPreviewLeadId(lead.taxId)}
                        className={
                          previewLead?.taxId === lead.taxId ? 'row-selected' : ''
                        }
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={selectedIds.has(lead.taxId)}
                            disabled={(lead.contactCount || 0) >= 2}
                            onChange={() => toggleSelect(lead.taxId)}
                          />
                        </td>
                        <td>
                          <strong>{lead.name}</strong>
                          <div className="muted-code">
                            {lead.taxId} · {lead.ownerName || '未指派'}
                          </div>
                        </td>
                        <td>
                          <span className={`status-tag status-${lead.status}`}>
                            {lead.status}
                          </span>
                        </td>
                        <td>
                          {lead.email ? (
                            <span>✉️ {lead.email}</span>
                          ) : (
                            <span>📮 {lead.city}</span>
                          )}
                        </td>
                        <td>{lead.contactCount || 0}/2</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <h3>套版預覽與個別微調</h3>
            {!previewLead ? (
              <p className="muted">請從左側點選企業預覽信件內容</p>
            ) : (
              <div className="edit-lead-form">
                <p className="muted" style={{ margin: 0 }}>
                  目前預覽：<strong>{previewLead.name}</strong>（{previewLead.taxId}）
                </p>
                <label>
                  Email 主旨
                  <input
                    type="text"
                    value={drafts[previewLead.taxId]?.subject || ''}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [previewLead.taxId]: {
                          ...prev[previewLead.taxId],
                          subject: e.target.value,
                        },
                      }))
                    }
                  />
                </label>
                <label>
                  Email 內文（寄出時自動帶入專屬問卷與拒收連結）
                  <textarea
                    rows={8}
                    value={drafts[previewLead.taxId]?.emailBody || ''}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [previewLead.taxId]: {
                          ...prev[previewLead.taxId],
                          emailBody: e.target.value,
                        },
                      }))
                    }
                  />
                </label>
                <label>
                  紙本邀請函內文（A4 第一頁）
                  <textarea
                    rows={7}
                    value={drafts[previewLead.taxId]?.letterBody || ''}
                    onChange={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [previewLead.taxId]: {
                          ...prev[previewLead.taxId],
                          letterBody: e.target.value,
                        },
                      }))
                    }
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* @media print 專用 A4 PDF 輸出區 */}
      <div className="print-only-container">
        {printMode === 'letters' &&
          printBatch.map((lead) => {
            const draft = drafts[lead.taxId];
            const qr = qrMap[lead.taxId];
            const letterContent =
              draft?.letterBody ||
              renderForLead(settings.letterBodyTemplate, lead, settings);

            return (
              <React.Fragment key={lead.taxId}>
                {/* A4 第一頁：邀請函 + 問卷 QR 碼 + 拒收 QR 碼 */}
                <div className="print-a4-page">
                  <div>
                    <div style={{ marginBottom: '16px', fontSize: '11pt' }}>
                      <p style={{ margin: '2px 0' }}>受文地址：{lead.address}</p>
                      <p style={{ margin: '2px 0', fontWeight: 700 }}>
                        受文者：{lead.name} 負責人 收
                      </p>
                    </div>
                    <hr style={{ marginBottom: '18px' }} />
                    <div className="print-letter-body">{letterContent}</div>
                  </div>

                  <div className="print-qr-footer">
                    <div className="print-qr-box">
                      {qr?.surveyQrDataUrl && (
                        <img
                          src={qr.surveyQrDataUrl}
                          alt="線上需求問卷 QR Code"
                          width={96}
                          height={96}
                        />
                      )}
                      <div>
                        <strong>📱 線上需求問卷</strong>
                        <p style={{ margin: '4px 0 0', fontSize: '9.5pt' }}>
                          掃描 QR Code 1 分鐘勾選需求
                        </p>
                      </div>
                    </div>

                    <div className="print-qr-box">
                      {qr?.unsubQrDataUrl && (
                        <img
                          src={qr.unsubQrDataUrl}
                          alt="拒收 QR Code"
                          width={96}
                          height={96}
                        />
                      )}
                      <div>
                        <strong>🔕 不要再聯絡我（拒收）</strong>
                        <p style={{ margin: '4px 0 0', fontSize: '9.5pt' }}>
                          掃描拒收或來電：{settings.companyPhone}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* A4 第二頁：紙本回郵意向單（兩個同意項分開且預設皆不勾選） */}
                <div className="print-a4-page">
                  <div>
                    <h2 style={{ marginTop: 0 }}>
                      新創資源與營運支援｜紙本回郵意向單
                    </h2>
                    <p style={{ fontSize: '10.5pt' }}>
                      公司統編：{lead.taxId} ｜ 公司名稱：{lead.name}
                    </p>

                    <div style={{ marginBottom: '14px' }}>
                      <strong>1. 目前想了解的協助（可複選，請打勾）：</strong>
                      <p style={{ margin: '6px 0' }}>
                        □ 找錢（貸款／補助／募資）　□ 公司登記地址／商務空間
                      </p>
                      <p style={{ margin: '6px 0' }}>
                        □ 會計記帳與稅務諮詢（由合格專業人員提供）　□ 一般法律議題諮詢及專業轉介
                      </p>
                      <p style={{ margin: '6px 0' }}>
                        □ App創業陪跑　□ 線上課程製作與上架　□ 品牌／媒體行銷　□ 暫無需求
                      </p>
                    </div>

                    <div style={{ marginBottom: '14px' }}>
                      <strong>2. 希望何時了解：</strong>
                      <p style={{ margin: '6px 0' }}>
                        □ 近期（1個月內）　□ 1–3個月　□ 先收資料即可
                      </p>
                    </div>

                    <div style={{ marginBottom: '14px' }}>
                      <strong>3. 偏好回覆方式：</strong>
                      <p style={{ margin: '6px 0' }}>
                        □ Email　□ 電話　□ LINE　□ 不要再聯絡我（加入拒收）
                      </p>
                    </div>

                    <div style={{ marginBottom: '14px' }}>
                      <strong>4. 聯絡方式：</strong>
                      <p style={{ margin: '10px 0' }}>
                        稱呼與聯絡方式（電話／Email／LINE）：_____________________________
                      </p>
                    </div>

                    <div
                      style={{
                        border: '1px solid #000',
                        padding: '10px 12px',
                        marginBottom: '12px',
                      }}
                    >
                      <p style={{ margin: '4px 0', fontWeight: 700 }}>
                        □ 5-1. 同意沃客買就「本次詢問」回覆與我聯繫（請主動打勾）
                      </p>
                      <p style={{ margin: '4px 0', fontWeight: 700 }}>
                        □ 5-2. 同意沃客買「後續」提供新創補助、貸款與活動資訊聯繫（請主動打勾）
                      </p>
                    </div>
                  </div>

                  <div
                    style={{
                      fontSize: '9.5pt',
                      borderTop: '1px solid #333',
                      paddingTop: '10px',
                    }}
                  >
                    <p style={{ margin: '3px 0' }}>
                      若僅勾選「同意本次回覆」，回覆後不會自動轉為持續行銷名單。
                    </p>
                    <p style={{ margin: '3px 0' }}>
                      聯絡窗口：{settings.companyName} ｜ 電話：{settings.companyPhone} ｜ 地址：{settings.companyAddress}
                    </p>
                  </div>
                </div>
              </React.Fragment>
            );
          })}

        {printMode === 'labels' &&
          labelSheets.map((sheet, sheetIdx) => (
            <div key={sheetIdx} className="print-labels-sheet">
              {sheet.map((lead) => (
                <div key={lead.taxId} className="print-label-cell">
                  <div className="print-zip-boxes" aria-label="郵遞區號留白">
                    <span className="print-zip-box" />
                    <span className="print-zip-box" />
                    <span className="print-zip-box" />
                    <span className="print-zip-box" />
                    <span className="print-zip-box" />
                  </div>
                  <div style={{ marginBottom: '4px' }}>{lead.address}</div>
                  <div style={{ fontWeight: 700 }}>
                    {lead.name} 負責人 收
                  </div>
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
};
