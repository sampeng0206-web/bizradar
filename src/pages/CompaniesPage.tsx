import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  fetchCompanies,
  followCompanies,
  getStoredConfig,
} from '../lib/api';
import { inferOrgType, TAIWAN_CITIES } from '../lib/csvParser';
import { scoreLead } from '../lib/scoring';
import { DEFAULT_SERVICES, getServiceMap } from '../lib/services';
import { CompanyListItem, LEAD_STATUSES_V1 } from '../types/v1';

const PAGE_SIZE = 50;

export const CompaniesPage: React.FC = () => {
  const navigate = useNavigate();
  const currentRep = getStoredConfig().salesRep;

  const [items, setItems] = useState<CompanyListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [availableMonths, setAvailableMonths] = useState<string[]>([]);
  const [latestThreeMonths, setLatestThreeMonths] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  // 篩選條件（預設只顯示最新三個月、依分數由高到低、不自動排除商務中心）
  const [city, setCity] = useState('all');
  const [companyType, setCompanyType] = useState('all');
  const [setupMonth, setSetupMonth] = useState('recent3');
  const [statusFilter, setStatusFilter] = useState('all');
  const [businessCenter, setBusinessCenter] = useState<'all' | 'only' | 'exclude'>('all');
  const [keyword, setKeyword] = useState('');
  const [sort, setSort] = useState<'score_desc' | 'date_desc'>('score_desc');
  const [page, setPage] = useState(1);

  // 批次勾選與建議卡預覽
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [previewItem, setPreviewItem] = useState<CompanyListItem | null>(null);
  const [followingId, setFollowingId] = useState<string | null>(null);

  const serviceMap = useMemo(() => getServiceMap(DEFAULT_SERVICES), []);

  const loadList = async (targetPage = page) => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchCompanies({
        city,
        companyType,
        setupMonth,
        status: statusFilter,
        businessCenter,
        keyword,
        sort,
        page: targetPage,
        pageSize: PAGE_SIZE,
      });
      setItems(res.items);
      setTotal(res.total);
      setAvailableMonths(res.availableMonths);
      setLatestThreeMonths(res.latestThreeMonths || res.availableMonths.slice(0, 3));
    } catch (err) {
      setError(err instanceof Error ? err.message : '載入名單失敗');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setPage(1);
    loadList(1);
  }, [city, companyType, setupMonth, statusFilter, businessCenter, sort]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(1);
    loadList(1);
  };

  const buildFollowPayload = (item: CompanyListItem) => {
    const orgType = inferOrgType(
      item.name,
      item.companyType === '行號' ? '行號' : undefined,
      item.companyType === '行號' ? 'business' : 'company'
    );
    const scored = scoreLead({
      name: item.name,
      address: item.address,
      capital: item.capital,
      setupDate: item.setupDate,
      orgType,
      businessItems: [],
      email: item.email,
    });
    return {
      taxId: item.taxId,
      recommendedServices: scored.services,
      recommendedReasons: scored.reasons,
      pendingDecisions: scored.unknowns,
      nextStep: '查核聯絡方式並寄發邀請函',
      status: '待查證' as const,
      ownerName: currentRep,
    };
  };

  const handleOneClickFollow = async (
    item: CompanyListItem,
    e?: React.MouseEvent
  ) => {
    e?.stopPropagation();
    setFollowingId(item.taxId);
    setToast('');
    try {
      const res = await followCompanies([buildFollowPayload(item)]);
      if (res.skippedBlocked > 0) {
        setToast(`🚫 ${item.name} 位於拒收或既有客戶名單，已自動排除`);
      } else {
        setToast(`✅ 已將「${item.name}」加入跟進（負責人：${currentRep || '未指定'}）`);
      }
      await loadList(page);
    } catch (err) {
      setToast(`❌ ${err instanceof Error ? err.message : '加入跟進失敗'}`);
    } finally {
      setFollowingId(null);
    }
  };

  const handleBatchFollow = async () => {
    const targets = items.filter(
      (i) => selectedIds.has(i.taxId) && !i.inLeads
    );
    if (targets.length === 0) return;
    setToast('');
    try {
      const res = await followCompanies(targets.map(buildFollowPayload));
      setSelectedIds(new Set());
      setToast(
        `✅ 批次加入跟進完成：成功 ${res.addedCount} 家${
          res.skippedBlocked > 0 ? `，略過拒收／既有客戶 ${res.skippedBlocked} 家` : ''
        }`
      );
      await loadList(page);
    } catch (err) {
      setToast(`❌ ${err instanceof Error ? err.message : '批次加入失敗'}`);
    }
  };

  const toggleSelect = (taxId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taxId)) next.delete(taxId);
      else next.add(taxId);
      return next;
    });
  };

  const previewAdvice = useMemo(() => {
    if (!previewItem) return null;
    const orgType = inferOrgType(
      previewItem.name,
      previewItem.companyType === '行號' ? '行號' : undefined,
      previewItem.companyType === '行號' ? 'business' : 'company'
    );
    return scoreLead({
      name: previewItem.name,
      address: previewItem.address,
      capital: previewItem.capital,
      setupDate: previewItem.setupDate,
      orgType,
      businessItems: [],
      email: previewItem.email,
    });
  }, [previewItem]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>📋 新設企業名單（已自動排除拒收與既有客戶）</h1>
          <p className="subtitle">
            共 <strong>{total.toLocaleString()}</strong> 家符合條件
            {setupMonth === 'recent3' && latestThreeMonths.length > 0
              ? `（預設最新三個月：${latestThreeMonths[latestThreeMonths.length - 1]}～${latestThreeMonths[0]}）`
              : ''}
            {' ｜ 預設依評分由高到低排序 ｜ 點列預覽建議卡或直接「加入跟進」'}
          </p>
        </div>
        <div className="header-actions">
          {selectedIds.size > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleBatchFollow}
            >
              ➕ 批次加入跟進（{selectedIds.size} 家）
            </button>
          )}
          <Link to="/import" className="btn btn-outline">
            📥 匯入／更新名單
          </Link>
        </div>
      </div>

      {toast && <div className="card alert-info"><strong>{toast}</strong></div>}
      {error && <div className="card alert-danger"><strong>⚠️ {error}</strong></div>}

      {/* 篩選列 */}
      <form className="card filter-card" onSubmit={handleSearchSubmit}>
        <div className="filter-grid">
          <label>
            縣市
            <select value={city} onChange={(e) => setCity(e.target.value)}>
              <option value="all">全部縣市</option>
              {TAIWAN_CITIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
              <option value="未知縣市">未知縣市</option>
            </select>
          </label>

          <label>
            類型
            <select
              value={companyType}
              onChange={(e) => setCompanyType(e.target.value)}
            >
              <option value="all">公司＋行號</option>
              <option value="公司">公司</option>
              <option value="行號">行號</option>
            </select>
          </label>

          <label>
            設立月份
            <select
              value={setupMonth}
              onChange={(e) => setSetupMonth(e.target.value)}
            >
              <option value="recent3">
                最新三個月（預設
                {latestThreeMonths.length > 0
                  ? `：${latestThreeMonths[latestThreeMonths.length - 1]}～${latestThreeMonths[0]}`
                  : ''}
                ）
              </option>
              {availableMonths.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value="all">全部已匯入月份（含歷史）</option>
            </select>
          </label>

          <label>
            跟進狀態
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">全部（排除拒收）</option>
              <option value="未加入">尚未加入跟進</option>
              <option value="退件">⚠️ 紙本退件</option>
              {LEAD_STATUSES_V1.filter((s) => s !== '拒收').map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>

          <label>
            商務中心（同址 ≥ 5 家）
            <select
              value={businessCenter}
              onChange={(e) =>
                setBusinessCenter(e.target.value as 'all' | 'only' | 'exclude')
              }
            >
              <option value="all">全部（不自動排除）</option>
              <option value="only">僅看可能為商務中心</option>
              <option value="exclude">排除可能為商務中心</option>
            </select>
          </label>

          <label>
            排序
            <select
              value={sort}
              onChange={(e) =>
                setSort(e.target.value as 'score_desc' | 'date_desc')
              }
            >
              <option value="score_desc">分數由高到低（預設）</option>
              <option value="date_desc">設立日期新到舊</option>
            </select>
          </label>

          <label className="span-2">
            搜尋（名稱／統編／地址）
            <div className="inline-inputs">
              <input
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="輸入關鍵字按 Enter 搜尋..."
              />
              <button type="submit" className="btn btn-primary btn-sm">
                搜尋
              </button>
            </div>
          </label>
        </div>
      </form>

      {/* 名單表 */}
      <div className="card">
        {loading ? (
          <p className="muted">從共享資料庫載入名單中...</p>
        ) : items.length === 0 ? (
          <div style={{ padding: '12px 0' }}>
            <p className="muted">
              目前沒有符合條件的名單。若尚未匯入政府新設企業 CSV，請先前往「匯入更新」頁匯入最近 3 個月清冊。
            </p>
            <Link to="/import" className="btn btn-primary btn-sm">
              前往匯入名單 →
            </Link>
          </div>
        ) : (
          <>
            <div className="table-scroll">
              <table className="data-table interactive-table">
                <thead>
                  <tr>
                    <th style={{ width: 36 }}>選</th>
                    <th style={{ width: 62 }}>分數</th>
                    <th>企業名稱 / 統編</th>
                    <th style={{ width: 76 }}>類型</th>
                    <th style={{ width: 84 }}>縣市</th>
                    <th style={{ width: 100 }}>設立日</th>
                    <th style={{ width: 92 }}>資本額(萬)</th>
                    <th style={{ width: 96 }}>狀態</th>
                    <th style={{ width: 140 }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr
                      key={item.taxId}
                      onClick={() => setPreviewItem(item)}
                      className={
                        previewItem?.taxId === item.taxId ? 'row-selected' : ''
                      }
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          disabled={item.inLeads}
                          checked={selectedIds.has(item.taxId)}
                          onChange={() => toggleSelect(item.taxId)}
                        />
                      </td>
                      <td>
                        <span
                          className={`score-pill ${
                            item.score >= 70
                              ? 'score-high'
                              : item.score >= 50
                                ? 'score-mid'
                                : 'score-low'
                          }`}
                        >
                          {item.score}
                        </span>
                      </td>
                      <td>
                        <div className="lead-name-cell">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong>{item.name}</strong>
                            {item.isLikelyBusinessCenter && (
                              <span
                                className="badge badge-bizcenter"
                                title={`此地址共登記 ${item.sameAddressCount} 家企業`}
                              >
                                🏢 可能為商務中心（{item.sameAddressCount}家）
                              </span>
                            )}
                            {item.isLetterBounced && (
                              <span className="badge badge-overdue">⚠️ 退件</span>
                            )}
                          </div>
                          <span className="muted-code">
                            {item.taxId} · {item.representative || '負責人未載明'}
                            {item.ownerName ? ` · 👤${item.ownerName}` : ''}
                            {item.letterSentDate ? ` · 📮${item.letterSentDate}` : ''}
                          </span>
                        </div>
                      </td>
                      <td>{item.companyType}</td>
                      <td>{item.city}</td>
                      <td>{item.setupDate}</td>
                      <td>
                        {(item.capital / 10000).toLocaleString(undefined, {
                          maximumFractionDigits: 1,
                        })}
                      </td>
                      <td>
                        {item.leadStatus ? (
                          <span className={`status-tag status-${item.leadStatus}`}>
                            {item.leadStatus}
                          </span>
                        ) : (
                          <span className="muted-code">未跟進</span>
                        )}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="inline-inputs">
                          {!item.inLeads ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-accent"
                              disabled={followingId === item.taxId}
                              onClick={(e) => handleOneClickFollow(item, e)}
                            >
                              {followingId === item.taxId ? '處理中...' : '➕ 加入跟進'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() => navigate(`/lead/${item.taxId}`)}
                            >
                              開客戶頁
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="pagination-bar">
              <span className="muted">
                第 {page} / {totalPages} 頁（共 {total.toLocaleString()} 家，每頁 {PAGE_SIZE} 家）
              </span>
              <div className="pagination-btns">
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={page <= 1}
                  onClick={() => {
                    const p = Math.max(1, page - 1);
                    setPage(p);
                    loadList(p);
                  }}
                >
                  上一頁
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={page >= totalPages}
                  onClick={() => {
                    const p = Math.min(totalPages, page + 1);
                    setPage(p);
                    loadList(p);
                  }}
                >
                  下一頁
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* 商機建議卡快速抽屜 */}
      {previewItem && previewAdvice && (
        <div
          className="drawer-backdrop"
          onClick={() => setPreviewItem(null)}
        >
          <aside
            className="drawer-panel"
            onClick={(e) => e.stopPropagation()}
            aria-label="商機建議卡"
          >
            <div className="drawer-header">
              <div>
                <div className="drawer-badges">
                  <span className="badge badge-score">總分 {previewItem.score} 分</span>
                  <span className="badge badge-org">{previewItem.companyType}</span>
                  {previewItem.leadStatus && (
                    <span className="badge badge-status">{previewItem.leadStatus}</span>
                  )}
                  {previewItem.isLikelyBusinessCenter && (
                    <span className="badge badge-bizcenter">
                      🏢 可能為商務中心（同址 {previewItem.sameAddressCount} 家）
                    </span>
                  )}
                  {previewItem.isLetterBounced && (
                    <span className="badge badge-overdue">⚠️ 紙本退件</span>
                  )}
                </div>
                <h2 className="drawer-title">{previewItem.name}</h2>
                <p className="drawer-subtitle">
                  統編：{previewItem.taxId} ｜ 負責人：{previewItem.representative || '未載明'} ｜ 資本額：
                  {(previewItem.capital / 10000).toLocaleString()} 萬 ｜ 設立日：{previewItem.setupDate}
                </p>
                <p className="drawer-subtitle">
                  地址：{previewItem.address}
                  {(previewItem.sameAddressCount || 1) > 1
                    ? `（同址共 ${previewItem.sameAddressCount} 家）`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPreviewItem(null)}
              >
                關閉 ✕
              </button>
            </div>

            <div className="drawer-actions-bar">
              {!previewItem.inLeads ? (
                <button
                  type="button"
                  className="btn btn-accent"
                  onClick={() => handleOneClickFollow(previewItem)}
                >
                  ➕ 一鍵加入跟進
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => navigate(`/lead/${previewItem.taxId}`)}
              >
                📂 進入完整客戶頁 →
              </button>
              <a
                href={`https://www.google.com/search?q=${encodeURIComponent(
                  `${previewItem.name} ${previewItem.taxId}`
                )}`}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-outline"
              >
                🔍 Google 查官網
              </a>
            </div>

            <div className="advice-grid">
              <div className="advice-card">
                <h3>1. 推薦服務</h3>
                <ul className="compact-list">
                  {previewAdvice.services.map((code) => (
                    <li key={code}>
                      <strong>{code}</strong>：{serviceMap.get(code)?.name || code}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="advice-card">
                <h3>2. 推薦理由</h3>
                <ul className="compact-list">
                  {previewAdvice.reasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
              <div className="advice-card">
                <h3>3. 尚待確認事項</h3>
                <ul className="compact-list">
                  {previewAdvice.unknowns.map((u, i) => (
                    <li key={i}>{u}</li>
                  ))}
                </ul>
              </div>
              <div className="advice-card">
                <h3>4. 聯絡建議</h3>
                <p style={{ margin: '0 0 6px' }}>{previewAdvice.contactAdvice}</p>
                <p className="muted" style={{ margin: 0 }}>{previewAdvice.nextStep}</p>
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
};
