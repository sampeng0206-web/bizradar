import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  claimInquiry,
  fetchTodosToday,
  getStoredConfig,
} from '../lib/api';
import { InquiryItem, TodoLeadItem } from '../types/v1';

function formatTaipeiDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString('zh-TW', {
      timeZone: 'Asia/Taipei',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export const TodayPage: React.FC = () => {
  const navigate = useNavigate();
  const currentRep = getStoredConfig().salesRep;
  const [today, setToday] = useState('');
  const [dueLeads, setDueLeads] = useState<TodoLeadItem[]>([]);
  const [pendingInquiries, setPendingInquiries] = useState<InquiryItem[]>([]);
  const [onlyMine, setOnlyMine] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const loadTodos = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchTodosToday(onlyMine ? currentRep : undefined);
      setToday(res.today);
      setDueLeads(res.dueLeads);
      setPendingInquiries(res.pendingInquiries);
    } catch (err) {
      setError(err instanceof Error ? err.message : '載入今日待辦失敗');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTodos();
  }, [onlyMine]);

  const handleQuickClaim = async (inq: InquiryItem) => {
    setToast('');
    try {
      await claimInquiry(inq.id, currentRep);
      setToast(`✅ 已認領「${inq.companyName}」，請於到期前完成首次回覆！`);
      await loadTodos();
    } catch (err) {
      setToast(`⚠️ ${err instanceof Error ? err.message : '認領失敗'}`);
      await loadTodos();
    }
  };

  const overdueLeadsCount = dueLeads.filter((l) => l.isOverdue).length;
  const overdueInqCount = pendingInquiries.filter((i) => i.isOverdue).length;

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>📌 今日待辦（{today || '今日'}）</h1>
          <p className="subtitle">
            目前登入業務：<strong>{currentRep || '未選擇'}</strong> ｜ 點任一卡片直接進入客戶頁處理
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-sm ${onlyMine ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setOnlyMine((v) => !v)}
          >
            {onlyMine ? '只看我的跟進 ✓' : '顯示全部業務'}
          </button>
          <Link to="/leads" className="btn btn-sm btn-accent">
            📋 去挑新名單
          </Link>
        </div>
      </div>

      {toast && (
        <div className="card alert-info">
          <strong>{toast}</strong>
        </div>
      )}
      {error && (
        <div className="card alert-danger">
          <strong>⚠️ {error}</strong>
        </div>
      )}

      {/* 頂部速覽數字 */}
      <div className="stats-grid-3">
        <div className={`stat-box ${overdueLeadsCount + overdueInqCount > 0 ? 'stat-box-overdue' : ''}`}>
          <span className="stat-label">已逾期（立即處理）</span>
          <strong className="stat-value">
            {overdueLeadsCount + overdueInqCount}
          </strong>
        </div>
        <div className="stat-box">
          <span className="stat-label">待回覆問卷</span>
          <strong className="stat-value">{pendingInquiries.length}</strong>
        </div>
        <div className="stat-box">
          <span className="stat-label">今日／逾期下一步</span>
          <strong className="stat-value">{dueLeads.length}</strong>
        </div>
      </div>

      {loading ? (
        <div className="card">
          <p className="muted">載入待辦事項中...</p>
        </div>
      ) : (
        <>
          {/* 區塊 1：待回覆問卷 */}
          <section className="card">
            <div className="section-title-row">
              <h2>📩 待回覆問卷（{pendingInquiries.length} 筆）</h2>
              <Link to="/inquiries" className="btn btn-sm btn-outline">
                查看全部待回覆 →
              </Link>
            </div>
            {pendingInquiries.length === 0 ? (
              <p className="muted">目前沒有尚未回覆的客戶問卷。</p>
            ) : (
              <div className="todo-card-list">
                {pendingInquiries.map((inq) => (
                  <div
                    key={inq.id}
                    className={`todo-item-card ${inq.isOverdue ? 'card-overdue' : ''}`}
                    onClick={() => navigate(`/lead/${inq.taxId}`)}
                  >
                    <div className="todo-item-main">
                      <div className="todo-title-row">
                        <strong>{inq.companyName}</strong>
                        <span className="muted-code">{inq.taxId}</span>
                        {inq.isOverdue && (
                          <span className="badge badge-overdue">逾期</span>
                        )}
                        {inq.claimedBy ? (
                          <span className="badge badge-claimed">
                            承辦：{inq.claimedBy}
                          </span>
                        ) : (
                          <span className="badge badge-unclaimed">未認領</span>
                        )}
                      </div>
                      <div className="todo-meta">
                        需求：{inq.requestedServices.join('、') || '未勾選'} ｜
                        回覆：{inq.replyMethod || '未指定'} {inq.contactInfo}
                      </div>
                      <div className="todo-meta">
                        到期：
                        <strong className={inq.isOverdue ? 'text-danger' : ''}>
                          {formatTaipeiDateTime(inq.dueAt)}
                        </strong>
                        {!inq.consentFollowup && inq.consentThisReply && (
                          <span className="consent-warn-tag">
                            僅同意本次回覆（不可轉行銷）
                          </span>
                        )}
                      </div>
                    </div>
                    <div
                      className="todo-item-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {!inq.claimedBy && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => handleQuickClaim(inq)}
                        >
                          🙋 我來回
                        </button>
                      )}
                      <Link
                        to={`/lead/${inq.taxId}`}
                        className="btn btn-sm btn-outline"
                      >
                        進客戶頁
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 區塊 2：今日到期與逾期下一步 */}
          <section className="card">
            <div className="section-title-row">
              <h2>📅 今日到期與逾期下一步（{dueLeads.length} 家）</h2>
            </div>
            {dueLeads.length === 0 ? (
              <p className="muted">
                今天沒有到期的跟進事項！可前往「名單」挑選高分新企業加入跟進。
              </p>
            ) : (
              <div className="todo-card-list">
                {dueLeads.map((lead) => (
                  <div
                    key={lead.taxId}
                    className={`todo-item-card ${lead.isOverdue ? 'card-overdue' : ''}`}
                    onClick={() => navigate(`/lead/${lead.taxId}`)}
                  >
                    <div className="todo-item-main">
                      <div className="todo-title-row">
                        <span className="score-pill score-high">{lead.score}</span>
                        <strong>{lead.name}</strong>
                        <span className={`status-tag status-${lead.status}`}>
                          {lead.status}
                        </span>
                        {lead.isOverdue && (
                          <span className="badge badge-overdue">
                            逾期 ({lead.nextStepDate})
                          </span>
                        )}
                      </div>
                      <div className="todo-meta">
                        下一步：<strong>{lead.nextStep || '未填寫'}</strong>
                      </div>
                      <div className="todo-meta">
                        預定日：{lead.nextStepDate} ｜ 負責：{lead.ownerName || '未指派'} ｜ {lead.city}
                      </div>
                    </div>
                    <div className="todo-item-actions">
                      <span className="btn btn-sm btn-outline">處理 →</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
