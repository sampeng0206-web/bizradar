import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  claimInquiry,
  fetchInquiries,
  getStoredConfig,
  replyInquiry,
} from '../lib/api';
import { InquiryItem } from '../types/v1';

function formatTaipei(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-TW', {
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

export const InquiriesPage: React.FC = () => {
  const currentRep = getStoredConfig().salesRep;
  const [tab, setTab] = useState<'pending' | 'replied' | 'all'>('pending');
  const [items, setItems] = useState<InquiryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [replyNotes, setReplyNotes] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);

  const loadInquiries = async (targetTab = tab) => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchInquiries(targetTab);
      setItems(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '載入待回覆清單失敗');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadInquiries(tab);
  }, [tab]);

  const handleClaim = async (inq: InquiryItem) => {
    setBusyId(inq.id);
    setToast('');
    try {
      const res = await claimInquiry(inq.id, currentRep);
      setToast(`✅ 您（${res.claimedBy}）已成功認領「${inq.companyName}」！`);
      await loadInquiries(tab);
    } catch (err) {
      setToast(`⚠️ ${err instanceof Error ? err.message : '認領失敗'}`);
      await loadInquiries(tab);
    } finally {
      setBusyId(null);
    }
  };

  const handleReply = async (inq: InquiryItem) => {
    setBusyId(inq.id);
    setToast('');
    try {
      const note = replyNotes[inq.id] || '';
      const res = await replyInquiry(inq.id, note, currentRep);
      setToast(
        res.allowOngoingMarketing
          ? `✅ 已登記「${inq.companyName}」完成首次回覆！`
          : `✅ 已登記首次回覆（注意：此客戶僅同意本次回覆，不可納入持續行銷名單）`
      );
      await loadInquiries(tab);
    } catch (err) {
      setToast(`❌ ${err instanceof Error ? err.message : '登記回覆失敗'}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>📩 待回覆清單（問卷進件自動出現）</h1>
          <p className="subtitle">
            到期時間 = 送出後下一個工作日 18:00（逾期標紅）｜ 按「我來回」立即認領，防止重複聯繫
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className={`btn btn-sm ${tab === 'pending' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setTab('pending')}
          >
            待回覆
          </button>
          <button
            type="button"
            className={`btn btn-sm ${tab === 'replied' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setTab('replied')}
          >
            已回覆
          </button>
          <button
            type="button"
            className={`btn btn-sm ${tab === 'all' ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setTab('all')}
          >
            全部
          </button>
        </div>
      </div>

      {toast && <div className="card alert-info"><strong>{toast}</strong></div>}
      {error && <div className="card alert-danger"><strong>⚠️ {error}</strong></div>}

      {loading ? (
        <div className="card">載入中...</div>
      ) : items.length === 0 ? (
        <div className="card">
          <p className="muted">目前此分類沒有問卷進件。</p>
        </div>
      ) : (
        <div className="todo-card-list">
          {items.map((inq) => (
            <div
              key={inq.id}
              className={`card inquiry-card ${inq.isOverdue ? 'card-overdue' : ''}`}
            >
              <div className="section-title-row">
                <div className="todo-title-row">
                  <strong style={{ fontSize: 16 }}>{inq.companyName}</strong>
                  <span className="muted-code">{inq.taxId}</span>
                  {inq.isOverdue && (
                    <span className="badge badge-overdue">已逾期</span>
                  )}
                  {inq.optedOut && (
                    <span className="badge badge-overdue">已拒收</span>
                  )}
                  {inq.claimedBy ? (
                    <span className="badge badge-claimed">
                      承辦：{inq.claimedBy}
                    </span>
                  ) : (
                    !inq.optedOut && (
                      <span className="badge badge-unclaimed">尚未認領</span>
                    )
                  )}
                </div>
                <Link
                  to={`/lead/${inq.taxId}`}
                  className="btn btn-sm btn-outline"
                >
                  開客戶頁 →
                </Link>
              </div>

              <div className="inquiry-details-grid">
                <div>
                  <span className="muted">需求服務：</span>
                  <strong>{inq.requestedServices.join('、') || '未勾選'}</strong>
                </div>
                <div>
                  <span className="muted">希望時程：</span>
                  <strong>{inq.timeline || '未填'}</strong>
                </div>
                <div>
                  <span className="muted">回覆方式與聯絡：</span>
                  <strong>
                    {inq.replyMethod || '未指定'} {inq.contactInfo}
                  </strong>
                </div>
                <div>
                  <span className="muted">到期時間：</span>
                  <strong className={inq.isOverdue ? 'text-danger' : ''}>
                    {formatTaipei(inq.dueAt)}
                  </strong>
                  <span className="muted-code">
                    （送出：{formatTaipei(inq.submittedAt)}）
                  </span>
                </div>
              </div>

              <div className="consent-badges-row">
                <span
                  className={`badge ${
                    inq.consentThisReply ? 'badge-org' : 'badge-status'
                  }`}
                >
                  同意本次回覆：{inq.consentThisReply ? '✓ 是' : '✕ 否'}
                </span>
                <span
                  className={`badge ${
                    inq.consentFollowup ? 'badge-org' : 'badge-unclaimed'
                  }`}
                >
                  同意後續聯繫：{inq.consentFollowup ? '✓ 是' : '✕ 否（不可轉持續行銷）'}
                </span>
              </div>

              {!inq.optedOut && !inq.firstReplyAt && (
                <div className="inquiry-action-bar">
                  {!inq.claimedBy && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyId === inq.id}
                      onClick={() => handleClaim(inq)}
                    >
                      🙋 我來回（認領）
                    </button>
                  )}
                  <input
                    type="text"
                    placeholder="首次回覆簡短備註（例如：已致電說明青創貸款流程）"
                    value={replyNotes[inq.id] || ''}
                    onChange={(e) =>
                      setReplyNotes((prev) => ({
                        ...prev,
                        [inq.id]: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-accent"
                    disabled={busyId === inq.id}
                    onClick={() => handleReply(inq)}
                  >
                    ✅ 登記已回覆
                  </button>
                </div>
              )}

              {inq.firstReplyAt && (
                <p className="muted" style={{ margin: '8px 0 0' }}>
                  ✅ 已由 <strong>{inq.claimedBy}</strong> 於{' '}
                  {formatTaipei(inq.firstReplyAt)} 完成首次回覆
                  {inq.firstReplyNote ? `：${inq.firstReplyNote}` : ''}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
