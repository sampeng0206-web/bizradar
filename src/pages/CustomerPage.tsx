import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  addCustomerActivity,
  fetchCustomerDetail,
  fetchSharedSettings,
  getStoredConfig,
  markLettersBounced,
  patchCustomerLead,
} from '../lib/api';
import { inferOrgType } from '../lib/csvParser';
import { fetchGcisCompanyData } from '../lib/gcis';
import { scoreLead } from '../lib/scoring';
import { DEFAULT_SERVICES, getServiceMap } from '../lib/services';
import {
  ACTIVITY_TYPES_V1,
  ActivityTypeV1,
  CustomerDetailResponse,
  LEAD_STATUSES_V1,
  LeadStatusV1,
} from '../types/v1';

function addDaysYmd(days: number): string {
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  tw.setUTCDate(tw.getUTCDate() + days);
  return tw.toISOString().slice(0, 10);
}

function nextMondayYmd(): string {
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const dow = tw.getUTCDay();
  const diff = dow === 0 ? 1 : 8 - dow;
  tw.setUTCDate(tw.getUTCDate() + diff);
  return tw.toISOString().slice(0, 10);
}

export const CustomerPage: React.FC = () => {
  const { taxId = '' } = useParams();
  const cfg = getStoredConfig();
  const currentRep = cfg.salesRep;

  const [detail, setDetail] = useState<CustomerDetailResponse | null>(null);
  const [salesReps, setSalesReps] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  // 一鍵活動表單
  const [actType, setActType] = useState<ActivityTypeV1>('電話');
  const [actContent, setActContent] = useState('');
  const [savingAct, setSavingAct] = useState(false);

  // 一鍵下一步與日期
  const [nextStep, setNextStep] = useState('');
  const [nextStepDate, setNextStepDate] = useState('');
  const [savingNext, setSavingNext] = useState(false);

  // 聯絡資料與負責人（僅業務手動填寫公司電話與官網／粉專；Email 僅由問卷帶入）
  const [ownerName, setOwnerName] = useState('');
  const [phone, setPhone] = useState('');
  const [website, setWebsite] = useState('');
  const [notes, setNotes] = useState('');
  const [savingInfo, setSavingInfo] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [bouncing, setBouncing] = useState(false);

  const serviceMap = useMemo(() => getServiceMap(DEFAULT_SERVICES), []);

  const loadDetail = async () => {
    if (!taxId) return;
    setLoading(true);
    setError('');
    try {
      const [res, settingsRes] = await Promise.all([
        fetchCustomerDetail(taxId),
        fetchSharedSettings().catch(() => ({ salesReps: [] as string[] })),
      ]);
      setDetail(res);
      setSalesReps(settingsRes.salesReps || []);
      setNextStep(res.lead?.nextStep || '');
      setNextStepDate(res.lead?.nextStepDate || '');
      setOwnerName(res.lead?.ownerName || currentRep || '');
      setPhone(res.lead?.phone || '');
      setWebsite(res.lead?.website || '');
      setNotes(res.lead?.notes || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : '無法載入客戶資料');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDetail();
  }, [taxId]);

  const computedAdvice = useMemo(() => {
    if (!detail?.company) return null;
    const c = detail.company;
    const orgType = inferOrgType(
      c.name,
      c.companyType === '行號' ? '行號' : undefined,
      c.companyType === '行號' ? 'business' : 'company'
    );
    return scoreLead({
      name: c.name,
      address: c.address,
      capital: c.capital,
      setupDate: c.setupDate,
      orgType,
      businessItems: detail.lead?.businessItems || [],
      email: detail.lead?.email || '',
      website: detail.lead?.website || website,
      notes: detail.lead?.notes || notes,
      demandFound: detail.lead?.demandFound,
    });
  }, [detail, website, notes]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 3500);
  };

  // 一鍵改狀態
  const handleQuickStatus = async (status: LeadStatusV1) => {
    if (
      status === '拒收' &&
      !window.confirm('確定標記為「拒收」？此企業將永久從名單與邀請函中排除。')
    ) {
      return;
    }
    try {
      await patchCustomerLead(taxId, {
        status,
        ownerName: ownerName || currentRep,
        recommendedServices: computedAdvice?.services,
        recommendedReasons: computedAdvice?.reasons,
        pendingDecisions: computedAdvice?.unknowns,
      });
      showToast(
        status === '拒收'
          ? '🚫 已設為拒收並加入永久排除名單'
          : `✅ 狀態已更新為「${status}」`
      );
      await loadDetail();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : '更新失敗'}`);
    }
  };

  // 一鍵設下一步與日期
  const handleSaveNextStep = async (overrideDate?: string) => {
    const targetDate = overrideDate !== undefined ? overrideDate : nextStepDate;
    setNextStepDate(targetDate);
    setSavingNext(true);
    try {
      await patchCustomerLead(taxId, {
        nextStep: nextStep.trim() || '電話／信件跟進確認需求',
        nextStepDate: targetDate || null,
        ownerName: ownerName || currentRep,
      });
      showToast(`✅ 已設定下一步（日期：${targetDate || '未指定'}）`);
      await loadDetail();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : '儲存失敗'}`);
    } finally {
      setSavingNext(false);
    }
  };

  // 一鍵記一筆活動
  const handleAddActivity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actContent.trim()) return;
    setSavingAct(true);
    try {
      await addCustomerActivity(taxId, {
        type: actType,
        content: actContent.trim(),
        ownerName: currentRep || ownerName || '業務',
      });
      setActContent('');
      showToast(`✅ 已記錄一筆「${actType}」活動`);
      await loadDetail();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : '記錄失敗'}`);
    } finally {
      setSavingAct(false);
    }
  };

  // 儲存聯絡資料並重算分數（不寫入 email，email 僅由客戶填寫問卷提供）
  const handleSaveContactInfo = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingInfo(true);
    try {
      const nextScore = computedAdvice?.score ?? detail?.company?.score ?? 0;
      await patchCustomerLead(taxId, {
        ownerName,
        phone,
        website,
        notes,
        score: nextScore,
        recommendedServices: computedAdvice?.services,
        recommendedReasons: computedAdvice?.reasons,
        pendingDecisions: computedAdvice?.unknowns,
      });
      showToast(`✅ 已儲存聯絡資料並更新評分（${nextScore} 分）`);
      await loadDetail();
    } catch (err) {
      showToast(`❌ ${err instanceof Error ? err.message : '儲存失敗'}`);
    } finally {
      setSavingInfo(false);
    }
  };

  // 一鍵登記紙本退件（自動標示退件並移至待查證）
  const handleMarkBounced = async () => {
    const reason = window.prompt(
      '請輸入退件原因（選填，例如：查無此公司、遷移不明、地址錯誤）：',
      '查無此公司／遷移不明'
    );
    if (reason === null) return;
    setBouncing(true);
    try {
      await markLettersBounced([taxId], reason.trim());
      showToast('⚠️ 已登記紙本退件，並自動標示與移至「待查證」');
      await loadDetail();
    } catch (err) {
      showToast(`❌ 退件登記失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBouncing(false);
    }
  };

  // 透過 Worker /gcis 補抓營業項目
  const handleEnrichGcis = async () => {
    if (!detail?.company) return;
    setEnriching(true);
    try {
      const res = await fetchGcisCompanyData(taxId, {
        workerUrl: cfg.workerUrl,
        appToken: cfg.appToken,
        preferWorker: true,
      });
      const orgType = inferOrgType(
        detail.company.name,
        detail.company.companyType === '行號' ? '行號' : undefined
      );
      const rescored = scoreLead({
        name: detail.company.name,
        address: detail.company.address,
        capital: detail.company.capital,
        setupDate: detail.company.setupDate,
        orgType,
        businessItems: res.businessItems,
        email: detail.lead?.email || '',
        website,
        notes,
      });
      await patchCustomerLead(taxId, {
        businessItems: res.businessItems,
        companyStatus: res.companyStatus || '核准設立',
        enrichedAt: new Date().toISOString(),
        score: rescored.score,
        recommendedServices: rescored.services,
        recommendedReasons: rescored.reasons,
        pendingDecisions: rescored.unknowns,
      });
      showToast(
        `✅ 已補抓 ${res.businessItems.length} 筆營業項目，評分更新為 ${rescored.score} 分`
      );
      await loadDetail();
    } catch (err) {
      showToast(`⚠️ 補抓失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setEnriching(false);
    }
  };

  if (loading) {
    return (
      <div className="page-container">
        <div className="card">載入客戶資料中...</div>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="page-container">
        <div className="card alert-danger">
          <strong>⚠️ {error || '找不到該企業資料'}</strong>
          <div style={{ marginTop: 12 }}>
            <Link to="/leads" className="btn btn-outline btn-sm">
              ← 返回名單
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const company = detail.company;
  const lead = detail.lead;
  const currentStatus: LeadStatusV1 = lead?.status || '新名單';
  const servicesList =
    lead?.recommendedServices?.length
      ? lead.recommendedServices
      : computedAdvice?.services || [];
  const reasonsList =
    lead?.recommendedReasons?.length
      ? lead.recommendedReasons
      : computedAdvice?.reasons || [];
  const unknownsList =
    lead?.pendingDecisions?.length
      ? lead.pendingDecisions
      : computedAdvice?.unknowns || [];

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <div className="drawer-badges">
            <Link to="/leads" className="btn btn-sm btn-outline">
              ← 名單
            </Link>
            <span className="badge badge-score">
              分數 {company?.score ?? computedAdvice?.score ?? 0}
            </span>
            <span className={`status-tag status-${currentStatus}`}>
              {currentStatus}
            </span>
            {detail.isSuppressed && (
              <span className="badge badge-overdue">已拒收排除</span>
            )}
            {detail.isCustomer && (
              <span className="badge badge-org">既有客戶</span>
            )}
            {company?.isLikelyBusinessCenter && (
              <span className="badge badge-bizcenter">
                🏢 可能為商務中心（同址 {company.sameAddressCount} 家）
              </span>
            )}
            {lead?.letterSentDate && (
              <span className="badge badge-claimed">
                📮 已寄紙本 {lead.letterSentDate}
              </span>
            )}
            {lead?.isLetterBounced && (
              <span className="badge badge-overdue">⚠️ 紙本退件（待查證）</span>
            )}
          </div>
          <h1 style={{ marginTop: 8 }}>{company?.name || taxId}</h1>
          <p className="subtitle">
            統編：<strong>{taxId}</strong> ｜ {company?.companyType} ｜ 負責人：
            {company?.representative || '未載明'} ｜ 資本額：
            {((company?.capital || 0) / 10000).toLocaleString()} 萬 ｜ 設立日：
            {company?.setupDate || '-'}
          </p>
          <p className="subtitle">
            地址：{company?.address || '-'}
            {(company?.sameAddressCount || 1) > 1
              ? `（此地址共登記 ${company?.sameAddressCount} 家企業${
                  company?.isLikelyBusinessCenter ? ' — 可能為商務中心' : ''
                }）`
              : ''}
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={bouncing}
            onClick={handleMarkBounced}
          >
            {bouncing ? '登記中...' : '↩️ 登記紙本退件'}
          </button>
          <a
            href={`https://www.google.com/search?q=${encodeURIComponent(
              `${company?.name || ''} ${taxId}`
            )}`}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-outline btn-sm"
          >
            🔍 Google 查官網
          </a>
          {company?.companyType === '公司' && (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={enriching}
              onClick={handleEnrichGcis}
            >
              {enriching ? '補抓中...' : '🏢 補抓營業項目'}
            </button>
          )}
        </div>
      </div>

      {toast && <div className="card alert-info"><strong>{toast}</strong></div>}

      {/* 最常用操作三合一：一鍵改狀態 + 一鍵設下一步日期 + 一鍵記活動 */}
      <div className="card quick-ops-card">
        <h3>⚡ 一鍵改狀態</h3>
        <div className="status-pill-bar">
          {LEAD_STATUSES_V1.map((st) => (
            <button
              key={st}
              type="button"
              className={`btn btn-sm ${
                currentStatus === st
                  ? st === '拒收'
                    ? 'btn-danger'
                    : 'btn-primary'
                  : 'btn-outline'
              }`}
              onClick={() => handleQuickStatus(st)}
            >
              {st}
            </button>
          ))}
        </div>

        <hr className="soft-divider" />

        <h3>📅 一鍵設下一步與日期</h3>
        <div className="next-step-bar">
          <input
            type="text"
            value={nextStep}
            onChange={(e) => setNextStep(e.target.value)}
            placeholder="例如：電話確認補助資格、寄送簡報、約訪談..."
          />
          <input
            type="date"
            value={nextStepDate}
            onChange={(e) => setNextStepDate(e.target.value)}
            style={{ width: 160 }}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={savingNext}
            onClick={() => handleSaveNextStep()}
          >
            💾 儲存
          </button>
        </div>
        <div className="quick-date-btns">
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => handleSaveNextStep(addDaysYmd(0))}
          >
            今天
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => handleSaveNextStep(addDaysYmd(1))}
          >
            明天
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => handleSaveNextStep(addDaysYmd(3))}
          >
            3 天後
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => handleSaveNextStep(nextMondayYmd())}
          >
            下週一
          </button>
          {nextStepDate && (
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => handleSaveNextStep('')}
            >
              清除日期
            </button>
          )}
        </div>

        <hr className="soft-divider" />

        <h3>📝 一鍵記一筆跟進活動</h3>
        <form onSubmit={handleAddActivity} className="activity-quick-form">
          <div className="status-pill-bar">
            {ACTIVITY_TYPES_V1.map((t) => (
              <button
                key={t}
                type="button"
                className={`btn btn-sm ${
                  actType === t ? 'btn-accent' : 'btn-outline'
                }`}
                onClick={() => setActType(t)}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="inline-inputs" style={{ marginTop: 8 }}>
            <input
              type="text"
              value={actContent}
              onChange={(e) => setActContent(e.target.value)}
              placeholder={`記錄這次「${actType}」重點，例如：已接通王先生，對青創貸款有興趣，約週四再聊`}
            />
            <button
              type="submit"
              className="btn btn-accent"
              disabled={savingAct || !actContent.trim()}
            >
              {savingAct ? '儲存中...' : '記一筆'}
            </button>
          </div>
        </form>
      </div>

      {/* 推薦服務與理由 + 聯絡資訊 */}
      <div className="form-row-2">
        <div className="card">
          <h3>💡 推薦服務與理由</h3>
          <div style={{ marginBottom: 10 }}>
            <strong>推薦服務：</strong>
            <ul className="compact-list">
              {servicesList.map((code) => (
                <li key={code}>
                  <strong>{code}</strong>：{serviceMap.get(code)?.name || code}
                </li>
              ))}
            </ul>
          </div>
          <div style={{ marginBottom: 10 }}>
            <strong>推薦理由：</strong>
            <ul className="compact-list">
              {reasonsList.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
          <div>
            <strong>尚待確認事項：</strong>
            <ul className="compact-list">
              {unknownsList.map((u, i) => (
                <li key={i}>{u}</li>
              ))}
            </ul>
          </div>
          {lead?.businessItems && lead.businessItems.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <strong>營業項目（{lead.companyStatus || '核准設立'}）：</strong>
              <div className="business-items-tags" style={{ marginTop: 6 }}>
                {lead.businessItems.map((b, i) => (
                  <span key={`${b.code}-${i}`} className="biz-tag">
                    <code>{b.code}</code> {b.desc}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="card">
          <h3>📇 聯絡資訊與負責人</h3>
          <form onSubmit={handleSaveContactInfo} className="edit-lead-form">
            <label>
              負責業務
              <select
                value={ownerName}
                onChange={(e) => setOwnerName(e.target.value)}
              >
                <option value="">未指派</option>
                {Array.from(
                  new Set([...salesReps, currentRep, ownerName].filter(Boolean))
                ).map((rep) => (
                  <option key={rep} value={rep}>
                    {rep}
                  </option>
                ))}
              </select>
            </label>
            <label>
              公司電話（公開聯絡電話）
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="例如：02-2345-6789"
              />
            </label>
            <label>
              官網／粉專網址
              <input
                type="text"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                placeholder="https://... 或 Facebook／IG 粉專網址"
              />
            </label>
            <div className="muted" style={{ fontSize: 12 }}>
              {lead?.email ? (
                <>
                  客戶問卷提供之 Email（唯讀）：<strong>{lead.email}</strong>
                </>
              ) : (
                '註：不提供手動填寫 Email，Email 僅由客戶填寫問卷時主動提供。'
              )}
            </div>
            <label>
              備註
              <textarea
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="記錄背景、需求或注意事項..."
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={savingInfo}
            >
              {savingInfo ? '儲存中...' : '💾 儲存聯絡資料'}
            </button>
          </form>
        </div>
      </div>

      {/* 問卷回覆紀錄（如有） */}
      {detail.inquiries.length > 0 && (
        <div className="card">
          <h3>📩 客戶問卷回覆紀錄（{detail.inquiries.length} 筆）</h3>
          {detail.inquiries.map((inq) => (
            <div key={inq.id} className="timeline-item">
              <div className="todo-title-row">
                <strong>{inq.submittedAt.slice(0, 16).replace('T', ' ')}</strong>
                {inq.optedOut ? (
                  <span className="badge badge-overdue">拒收</span>
                ) : (
                  <>
                    <span className="badge badge-org">
                      同意本次回覆：{inq.consentThisReply ? '是' : '否'}
                    </span>
                    <span
                      className={`badge ${
                        inq.consentFollowup ? 'badge-org' : 'badge-unclaimed'
                      }`}
                    >
                      同意後續聯繫：{inq.consentFollowup ? '是' : '否'}
                    </span>
                  </>
                )}
              </div>
              <p style={{ margin: '4px 0' }}>
                需求：{inq.requestedServices.join('、') || '未填'} ｜ 時程：
                {inq.timeline || '-'} ｜ 回覆方式：{inq.replyMethod || '-'} ｜
                聯絡：{inq.contactInfo || '-'}
              </p>
              {inq.firstReplyAt && (
                <p className="muted" style={{ margin: 0 }}>
                  首答完成：{inq.firstReplyAt.slice(0, 16).replace('T', ' ')}（{inq.claimedBy}）
                  {inq.firstReplyNote ? ` — ${inq.firstReplyNote}` : ''}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 跟進活動時間軸 */}
      <div className="card">
        <h3>🗂️ 跟進活動紀錄（{detail.activities.length} 筆）</h3>
        {detail.activities.length === 0 ? (
          <p className="muted">尚無跟進紀錄，請使用上方「一鍵記一筆跟進活動」新增。</p>
        ) : (
          <div className="timeline-list">
            {detail.activities.map((a) => (
              <div key={a.id} className="timeline-item">
                <div className="todo-title-row">
                  <span className="badge badge-status">{a.type}</span>
                  <strong>{a.ownerName || '系統'}</strong>
                  <span className="muted-code">
                    {a.activityDate.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                <p style={{ margin: '4px 0 0' }}>{a.content}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
