import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Papa from 'papaparse';
import QRCode from 'qrcode';
import {
  createInvitationTokens,
  fetchFollowedLeads,
  fetchSharedSettings,
  markLettersBounced,
  markLettersSent,
  sendInvitationEmail,
} from '../lib/api';
import { getTaiwanPostalCode, stripLeadingZip } from '../lib/postalCode';
import { DEFAULT_SETTINGS, formatRecommendedServicesPitch } from '../lib/services';
import {
  isCompanyContactComplete,
  MISSING_COMPANY_CONTACT_MESSAGE,
} from '../lib/templates';
import { AppSettings, LabelFormat } from '../types';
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

function getTaiwanTodayYmd(): string {
  const tw = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return tw.toISOString().slice(0, 10);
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

const PostalZipDisplay: React.FC<{ zip: string; large?: boolean }> = ({
  zip,
  large = false,
}) => {
  const digits = zip ? zip.slice(0, 3).split('') : ['', '', ''];
  return (
    <div
      className={`print-zip-boxes ${large ? 'print-zip-boxes-lg' : ''}`}
      aria-label={zip ? `郵遞區號 ${zip}` : '郵遞區號'}
    >
      {digits.map((d, idx) => (
        <span key={idx} className="print-zip-box">
          {d}
        </span>
      ))}
    </div>
  );
};

export const ApprovalQueuePage: React.FC = () => {
  const [leads, setLeads] = useState<FollowedLeadItem[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, CustomDraft>>({});
  const [previewLeadId, setPreviewLeadId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  // Email 發送進度（僅限客戶填問卷提供 Email 者）
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailProgress, setEmailProgress] = useState<{
    done: number;
    total: number;
    message: string;
  } | null>(null);

  // 紙本列印選項與批次狀態
  const [printBatch, setPrintBatch] = useState<FollowedLeadItem[]>([]);
  const [qrMap, setQrMap] = useState<Record<string, SignedQrPair>>({});
  const [printMode, setPrintMode] = useState<'letters' | 'labels'>('letters');
  const [envelopeLayout, setEnvelopeLayout] = useState<'window' | 'standard'>('window');
  const [labelFormat, setLabelFormat] = useState<LabelFormat>('3x7');
  const [showVisualPreview, setShowVisualPreview] = useState(false);
  const [signingPrint, setSigningPrint] = useState(false);
  const [sentDate, setSentDate] = useState<string>(getTaiwanTodayYmd());
  const [markingSent, setMarkingSent] = useState(false);
  const [markingBounceId, setMarkingBounceId] = useState<string | null>(null);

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
      if (mergedSettings.labelFormat === '2x7' || mergedSettings.labelFormat === '3x7') {
        setLabelFormat(mergedSettings.labelFormat);
      }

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

  const activeLabelLeads = useMemo(
    () => (printBatch.length > 0 ? printBatch : selectedLeads),
    [printBatch, selectedLeads]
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
    const targets = eligiblePrintLeads.length > 0 ? eligiblePrintLeads : selectedLeads;
    if (targets.length === 0) return;
    setSigningPrint(true);
    setToast('');
    setError('');
    try {
      const res = await createInvitationTokens(
        targets.map((l) => l.taxId),
        'letter'
      );
      const nextQrMap: Record<string, SignedQrPair> = {};
      const validLeads: FollowedLeadItem[] = [];

      for (const lead of targets) {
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
      setPrintMode('letters');
      setShowVisualPreview(true);
      if (res.excludedTaxIds.length > 0) {
        setToast(
          `⚠️ 已自動排除 ${res.excludedTaxIds.length} 家拒收／既有客戶，剩餘 ${validLeads.length} 家已產生專屬問卷與拒收 QR 碼！`
        );
      } else {
        setToast(
          `✅ 已為 ${validLeads.length} 家產生專屬問卷與拒收 QR 碼！下方可切換「開窗信封版面」或「${labelFormat.replace('x', '×')} 標籤貼紙」預覽並列印成 PDF。`
        );
      }
    } catch (err) {
      setToast(`❌ 產生 QR 碼失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSigningPrint(false);
    }
  };

  const handleOpenLabelsDirectly = () => {
    if (activeLabelLeads.length === 0) return;
    if (printBatch.length === 0) {
      setPrintBatch(selectedLeads);
    }
    setPrintMode('labels');
    setShowVisualPreview(true);
    setToast(
      `🏷️ 已產生 ${activeLabelLeads.length} 家 A4 地址標籤（${labelFormat === '2x7' ? '2×7 每張 14 格' : '3×7 每張 21 格'}），確認預覽後可列印／存成 PDF。`
    );
  };

  const handleMarkPaperSent = async () => {
    const targets = printBatch.length > 0 ? printBatch : selectedLeads;
    if (targets.length === 0) return;
    setMarkingSent(true);
    try {
      const res = await markLettersSent(
        targets.map((l) => l.taxId),
        sentDate
      );
      setToast(
        `✅ 已將 ${res.count} 家標記為「已寄紙本」（寄出日期：${res.sentDate || sentDate}），並寫入跟進活動紀錄！`
      );
      setPrintBatch([]);
      setShowVisualPreview(false);
      setSelectedIds(new Set());
      await loadQueue();
    } catch (err) {
      setToast(`❌ 標記失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMarkingSent(false);
    }
  };

  const handleMarkBounced = async (taxIds: string[], label: string) => {
    if (taxIds.length === 0) return;
    const reason = window.prompt(
      `確定登記「${label}」紙本退件並自動移至「待查證」？\n可輸入退件原因（選填）：`,
      '查無此公司／遷移不明'
    );
    if (reason === null) return;
    setMarkingBounceId(taxIds[0]);
    try {
      const res = await markLettersBounced(taxIds, reason.trim());
      setToast(
        `⚠️ 已登記 ${res.count} 家紙本退件（${res.bouncedDate || getTaiwanTodayYmd()}），已自動標示退件並移至「待查證」！`
      );
      setSelectedIds(new Set());
      await loadQueue();
    } catch (err) {
      setToast(`❌ 退件登記失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMarkingBounceId(null);
    }
  };

  const handleExportMailingCsv = () => {
    const targets = printBatch.length > 0 ? printBatch : selectedLeads;
    if (targets.length === 0) return;
    const rows = targets.map((l) => ({
      統編: l.taxId,
      郵遞區號: getTaiwanPostalCode(l.city, l.address),
      地址: stripLeadingZip(l.address),
      公司名稱: l.name,
      收件人: '負責人 鈞啟',
      商務中心提示: l.isLikelyBusinessCenter ? `可能為商務中心(${l.sameAddressCount}家)` : '',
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

  const perSheetCount = labelFormat === '2x7' ? 14 : 21;
  const labelSheets = useMemo(() => {
    const sheets: FollowedLeadItem[][] = [];
    for (let i = 0; i < activeLabelLeads.length; i += perSheetCount) {
      sheets.push(activeLabelLeads.slice(i, i + perSheetCount));
    }
    return sheets;
  }, [activeLabelLeads, perSheetCount]);

  // 共用：渲染 A4 邀請函（標準版面或開窗信封版面）
  const renderLettersPages = (list: FollowedLeadItem[], isScreenPreview: boolean) =>
    list.map((lead) => {
      const draft = drafts[lead.taxId];
      const qr = qrMap[lead.taxId];
      const letterContent =
        draft?.letterBody ||
        renderForLead(settings.letterBodyTemplate, lead, settings);
      const zip = getTaiwanPostalCode(lead.city, lead.address);
      const cleanAddr = stripLeadingZip(lead.address);

      return (
        <React.Fragment key={lead.taxId}>
          {envelopeLayout === 'window' ? (
            /* A4 第一頁：標準開窗信封版面（A4 三折對齊透明窗，免貼標籤） */
            <div
              className={`print-a4-page print-a4-window ${
                isScreenPreview ? 'preview-a4-sheet' : ''
              }`}
            >
              {/* 三折線邊緣小記號（99mm 與 198mm） */}
              <div className="fold-mark fold-mark-1" aria-hidden="true">
                {isScreenPreview ? <span>── 折線 1（99mm）──</span> : null}
              </div>
              <div className="fold-mark fold-mark-2" aria-hidden="true">
                {isScreenPreview ? <span>── 折線 2（198mm）──</span> : null}
              </div>

              {/* 頂部折面（0~99mm）：寄件人 + 開窗透明窗收件區 */}
              <div className="window-top-panel">
                <div className="window-sender-header">
                  <strong>{settings.companyName}</strong>
                  <span>
                    {settings.companyAddress} ｜ 電話：{settings.companyPhone}
                  </span>
                </div>

                {/* 標準 DL / 12K 開窗信封透明窗位置（距上約 44mm、距左 20mm） */}
                <div
                  className={`window-address-box ${
                    isScreenPreview ? 'window-address-box-guide' : ''
                  }`}
                >
                  {isScreenPreview && (
                    <div className="window-guide-tag">開窗信封透明窗對齊區（A4 三折直入免貼標籤）</div>
                  )}
                  <div className="window-zip-row">
                    <PostalZipDisplay zip={zip} large />
                    {zip && <span className="window-zip-text">{zip}</span>}
                  </div>
                  <div className="window-addr-line">{cleanAddr}</div>
                  <div className="window-company-line">{lead.name}</div>
                  <div className="window-recipient-line">負責人 鈞啟</div>
                </div>
              </div>

              {/* 中下折面（104mm~285mm）：邀請函正文 + QR Code */}
              <div className="window-body-panel">
                <div className="print-letter-body">{letterContent}</div>

                <div className="print-qr-footer">
                  <div className="print-qr-box">
                    {qr?.surveyQrDataUrl ? (
                      <img
                        src={qr.surveyQrDataUrl}
                        alt="線上需求問卷 QR Code"
                        width={88}
                        height={88}
                      />
                    ) : (
                      <div className="qr-placeholder-box">問卷 QR</div>
                    )}
                    <div>
                      <strong>📱 線上需求問卷</strong>
                      <p style={{ margin: '3px 0 0', fontSize: '9pt' }}>
                        掃描 QR Code 1 分鐘勾選需求
                      </p>
                    </div>
                  </div>

                  <div className="print-qr-box">
                    {qr?.unsubQrDataUrl ? (
                      <img
                        src={qr.unsubQrDataUrl}
                        alt="拒收 QR Code"
                        width={88}
                        height={88}
                      />
                    ) : (
                      <div className="qr-placeholder-box">拒收 QR</div>
                    )}
                    <div>
                      <strong>🔕 不要再聯絡我（拒收）</strong>
                      <p style={{ margin: '3px 0 0', fontSize: '9pt' }}>
                        掃描拒收或來電：{settings.companyPhone}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* A4 第一頁：標準邀請函版面 */
            <div
              className={`print-a4-page ${isScreenPreview ? 'preview-a4-sheet' : ''}`}
            >
              <div>
                <div style={{ marginBottom: '16px', fontSize: '11pt' }}>
                  <p style={{ margin: '2px 0' }}>
                    受文地址：{zip ? `${zip} ` : ''}
                    {cleanAddr}
                  </p>
                  <p style={{ margin: '2px 0', fontWeight: 700 }}>
                    受文者：{lead.name} 負責人 鈞啟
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
          )}

          {/* A4 第二頁：紙本回郵意向單（兩個同意項分開且預設皆不勾選） */}
          {!isScreenPreview && (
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
          )}
        </React.Fragment>
      );
    });

  // 共用：渲染 A4 地址標籤貼紙（3×7 共 21 格 或 2×7 共 14 格）
  const renderLabelSheets = (isScreenPreview: boolean) =>
    labelSheets.map((sheet, sheetIdx) => {
      // 補齊整頁格線，方便預覽與對齊貼紙張
      const paddedCells: Array<FollowedLeadItem | null> = [
        ...sheet,
        ...Array(Math.max(0, perSheetCount - sheet.length)).fill(null),
      ];
      return (
        <div
          key={sheetIdx}
          className={`print-labels-sheet print-labels-${labelFormat} ${
            isScreenPreview ? 'preview-a4-labels' : ''
          }`}
        >
          {paddedCells.map((lead, cellIdx) => {
            if (!lead) {
              return (
                <div
                  key={`empty-${sheetIdx}-${cellIdx}`}
                  className="print-label-cell print-label-empty"
                />
              );
            }
            const zip = getTaiwanPostalCode(lead.city, lead.address);
            const cleanAddr = stripLeadingZip(lead.address);
            return (
              <div key={lead.taxId} className="print-label-cell">
                <div className="print-label-zip-row">
                  <PostalZipDisplay zip={zip} />
                  {zip && <span className="print-label-zip-num">{zip}</span>}
                </div>
                <div className="print-label-addr">{cleanAddr}</div>
                <div className="print-label-company">{lead.name}</div>
                <div className="print-label-recipient">負責人 鈞啟</div>
              </div>
            );
          })}
        </div>
      );
    });

  return (
    <div className="page-container">
      <div className="no-print">
        <div className="page-header">
          <div>
            <h1>✉️ 紙本邀請函與地址標籤（A4 PDF 列印與寄送登記）</h1>
            <p className="subtitle">
              共 {leads.length} 家跟進中企業 ｜ 支援開窗信封 A4 三折版面、3×7／2×7 地址標籤貼紙 PDF、一鍵標記已寄紙本與退件登記
            </p>
          </div>
          <div className="header-actions">
            <button
              type="button"
              className="btn btn-accent"
              disabled={
                !companyContactComplete ||
                signingPrint ||
                selectedLeads.length === 0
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
                : `🖨️ 產生 A4 邀請函 PDF（${selectedLeads.length} 家）`}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={activeLabelLeads.length === 0}
              onClick={handleOpenLabelsDirectly}
            >
              🏷️ 產生 A4 標籤貼紙（{labelFormat === '2x7' ? '2×7' : '3×7'}｜{activeLabelLeads.length} 家）
            </button>
            {eligibleEmailLeads.length > 0 && (
              <button
                type="button"
                className="btn btn-outline"
                disabled={!companyContactComplete || sendingEmail}
                onClick={handleSendEmails}
              >
                📧 寄送 Email（{eligibleEmailLeads.length} 家）
              </button>
            )}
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

        {/* 列印選項與寄送登記控制列 */}
        {(printBatch.length > 0 || selectedLeads.length > 0) && (
          <div className="card alert-info">
            <div className="section-title-row" style={{ flexWrap: 'wrap' }}>
              <div>
                <strong>
                  📮 紙本列印與寄送登記（已選 {(printBatch.length || selectedLeads.length)} 家）
                </strong>
              </div>
              <div className="header-actions" style={{ alignItems: 'center' }}>
                <label
                  className="checkbox-label"
                  style={{ fontSize: 13, fontWeight: 600 }}
                >
                  <input
                    type="checkbox"
                    checked={envelopeLayout === 'window'}
                    onChange={(e) =>
                      setEnvelopeLayout(e.target.checked ? 'window' : 'standard')
                    }
                  />
                  <span>開窗信封版面（A4 三折對齊透明窗，免貼標籤）</span>
                </label>

                <label
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <span>標籤格式</span>
                  <select
                    value={labelFormat}
                    style={{ width: 'auto' }}
                    onChange={(e) => setLabelFormat(e.target.value as LabelFormat)}
                  >
                    <option value="3x7">3×7（21格/張）</option>
                    <option value="2x7">2×7（14格/張）</option>
                  </select>
                </label>
              </div>
            </div>

            <div
              className="header-actions"
              style={{ marginTop: 10, alignItems: 'center' }}
            >
              {printBatch.length > 0 && (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!companyContactComplete}
                    onClick={() => {
                      setPrintMode('letters');
                      setShowVisualPreview(true);
                      setTimeout(() => window.print(), 120);
                    }}
                  >
                    🖨️ 列印／存成 A4 邀請函 PDF（
                    {envelopeLayout === 'window' ? '開窗信封版' : '標準版'}）
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => {
                      setPrintMode('letters');
                      setShowVisualPreview(true);
                    }}
                  >
                    👁️ 預覽邀請函版面
                  </button>
                </>
              )}

              <button
                type="button"
                className="btn btn-accent btn-sm"
                onClick={() => {
                  if (printBatch.length === 0) setPrintBatch(selectedLeads);
                  setPrintMode('labels');
                  setShowVisualPreview(true);
                  setTimeout(() => window.print(), 120);
                }}
              >
                🏷️ 列印／存成 {labelFormat === '2x7' ? '2×7' : '3×7'} 地址標籤 PDF
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={handleOpenLabelsDirectly}
              >
                👁️ 預覽標籤貼紙
              </button>

              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={handleExportMailingCsv}
              >
                ⬇️ 匯出郵寄 CSV
              </button>

              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <label
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <span>寄出日期</span>
                  <input
                    type="date"
                    value={sentDate}
                    onChange={(e) => setSentDate(e.target.value)}
                    style={{ width: 145 }}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={markingSent}
                  onClick={handleMarkPaperSent}
                >
                  {markingSent ? '登記中...' : '✅ 一鍵標記「已寄紙本」'}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={Boolean(markingBounceId) || selectedLeads.length === 0}
                  onClick={() =>
                    handleMarkBounced(
                      selectedLeads.map((l) => l.taxId),
                      `已選 ${selectedLeads.length} 家企業`
                    )
                  }
                >
                  ↩️ 批次登記退件
                </button>
              </span>
            </div>
          </div>
        )}

        {/* 螢幕即時 A4 預覽區（可預覽開窗信封版面與 3×7 / 2×7 標籤貼紙） */}
        {showVisualPreview && activeLabelLeads.length > 0 && (
          <div className="card">
            <div className="section-title-row">
              <h3>
                {printMode === 'labels'
                  ? `🏷️ A4 地址標籤 PDF 預覽（${
                      labelFormat === '2x7' ? '2×7 每張 14 格' : '3×7 每張 21 格'
                    }｜共 ${activeLabelLeads.length} 家）`
                  : `✉️ A4 邀請函 PDF 預覽（${
                      envelopeLayout === 'window'
                        ? '開窗信封三折版面 — 透明窗對齊區已標示'
                        : '標準信紙版面'
                    }｜第 1 家範例，列印將輸出全部 ${printBatch.length} 家）`}
              </h3>
              <div className="header-actions">
                <button
                  type="button"
                  className={`btn btn-sm ${
                    printMode === 'letters' ? 'btn-primary' : 'btn-outline'
                  }`}
                  onClick={() => setPrintMode('letters')}
                >
                  ✉️ 邀請函預覽
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${
                    printMode === 'labels' ? 'btn-primary' : 'btn-outline'
                  }`}
                  onClick={() => setPrintMode('labels')}
                >
                  🏷️ 標籤貼紙預覽
                </button>
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  onClick={() => window.print()}
                >
                  🖨️ 立即列印／另存 PDF
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowVisualPreview(false)}
                >
                  收合預覽 ✕
                </button>
              </div>
            </div>

            <div className="a4-preview-stage">
              {printMode === 'labels'
                ? renderLabelSheets(true)
                : renderLettersPages(activeLabelLeads.slice(0, 1), true)}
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
                目前沒有跟進中的客戶。請先到「名單」頁勾選企業按「➕ 加入跟進」。
              </p>
            ) : (
              <div className="table-scroll">
                <table className="data-table interactive-table">
                  <thead>
                    <tr>
                      <th style={{ width: 34 }}>選</th>
                      <th>企業名稱 / 地址</th>
                      <th style={{ width: 82 }}>狀態</th>
                      <th style={{ width: 92 }}>寄出日</th>
                      <th style={{ width: 88 }}>退件</th>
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
                            onChange={() => toggleSelect(lead.taxId)}
                          />
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong>{lead.name}</strong>
                            {lead.isLikelyBusinessCenter && (
                              <span className="badge badge-bizcenter">
                                🏢 商務中心({lead.sameAddressCount}家)
                              </span>
                            )}
                            {lead.isLetterBounced && (
                              <span className="badge badge-overdue">⚠️ 退件</span>
                            )}
                          </div>
                          <div className="muted-code">
                            {getTaiwanPostalCode(lead.city, lead.address)}{' '}
                            {stripLeadingZip(lead.address)}
                          </div>
                        </td>
                        <td>
                          <span className={`status-tag status-${lead.status}`}>
                            {lead.status}
                          </span>
                        </td>
                        <td>
                          {lead.letterSentDate ? (
                            <span className="muted-code">📮 {lead.letterSentDate}</span>
                          ) : (
                            <span className="muted-code">未寄</span>
                          )}
                        </td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            disabled={markingBounceId === lead.taxId}
                            onClick={() => handleMarkBounced([lead.taxId], lead.name)}
                          >
                            ↩️ 退件
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <h3>紙本邀請函套版預覽與個別微調</h3>
            {!previewLead ? (
              <p className="muted">請從左側點選企業預覽信件內容</p>
            ) : (
              <div className="edit-lead-form">
                <p className="muted" style={{ margin: 0 }}>
                  目前預覽：<strong>{previewLead.name}</strong>（{previewLead.taxId}）
                  ｜ 郵遞區號：
                  <strong>
                    {getTaiwanPostalCode(previewLead.city, previewLead.address) || '未查得'}
                  </strong>
                </p>
                <label>
                  紙本邀請函內文（A4 第一頁）
                  <textarea
                    rows={12}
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
                {previewLead.email && (
                  <details>
                    <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                      客戶問卷已提供 Email（{previewLead.email}）— 展開編輯 Email 內容
                    </summary>
                    <div className="edit-lead-form" style={{ marginTop: 8 }}>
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
                        Email 內文
                        <textarea
                          rows={6}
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
                    </div>
                  </details>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* @media print 專用 A4 PDF 輸出區 */}
      <div className="print-only-container">
        {printMode === 'letters' && renderLettersPages(printBatch, false)}
        {printMode === 'labels' && renderLabelSheets(false)}
      </div>
    </div>
  );
};
