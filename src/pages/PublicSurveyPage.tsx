import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  checkPublicSurveyToken,
  submitPublicOptOut,
  submitPublicSurvey,
} from '../lib/api';
import { DEFAULT_SETTINGS } from '../lib/services';

const SERVICE_OPTIONS = [
  '找錢（貸款／補助／募資）',
  '公司登記地址／商務空間',
  '會計記帳與稅務諮詢（由合格專業人員提供）',
  '一般法律議題諮詢及專業轉介',
  'App創業陪跑',
  '線上課程製作與上架',
  '品牌／媒體行銷',
  '暫無需求',
];

const TIMELINE_OPTIONS = ['近期（1個月內）', '1–3個月', '先收資料即可'];
const REPLY_METHOD_OPTIONS = ['Email', '電話', 'LINE'];

export const PublicSurveyPage: React.FC = () => {
  const { token = '' } = useParams();
  const [status, setStatus] = useState<
    'checking' | 'ready' | 'submitted' | 'opted_out' | 'already_used' | 'invalid'
  >('checking');
  const [errorMsg, setErrorMsg] = useState('');

  // 問卷欄位（兩個同意項預設一律不勾）
  const [requestedServices, setRequestedServices] = useState<string[]>([]);
  const [timeline, setTimeline] = useState('');
  const [replyMethod, setReplyMethod] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [contactInfo, setContactInfo] = useState('');
  const [consentThisReply, setConsentThisReply] = useState(false);
  const [consentFollowup, setConsentFollowup] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [senderInfo, setSenderInfo] = useState({
    companyName: DEFAULT_SETTINGS.companyName,
    companyAddress: DEFAULT_SETTINGS.companyAddress,
    companyPhone: DEFAULT_SETTINGS.companyPhone,
  });

  useEffect(() => {
    if (!token) {
      setStatus('invalid');
      return;
    }
    checkPublicSurveyToken(token)
      .then((res) => {
        if (res.senderInfo) {
          setSenderInfo({
            companyName:
              res.senderInfo.companyName || DEFAULT_SETTINGS.companyName,
            companyAddress:
              res.senderInfo.companyAddress || DEFAULT_SETTINGS.companyAddress,
            companyPhone:
              res.senderInfo.companyPhone || DEFAULT_SETTINGS.companyPhone,
          });
        }
        if (res.valid) setStatus('ready');
        else if (res.alreadySubmitted) setStatus('already_used');
        else setStatus('invalid');
      })
      .catch((err) => {
        if (err?.status === 409) {
          setStatus('already_used');
        } else {
          setStatus('invalid');
          setErrorMsg(err instanceof Error ? err.message : '問卷連結無效');
        }
      });
  }, [token]);

  const toggleService = (svc: string) => {
    setRequestedServices((prev) =>
      prev.includes(svc) ? prev.filter((s) => s !== svc) : [...prev, svc]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg('');
    try {
      await submitPublicSurvey(token, {
        requestedServices,
        timeline,
        replyMethod,
        contactInfo,
        companyName,
        consentThisReply,
        consentFollowup,
      });
      setStatus('submitted');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '送出失敗，請稍後再試');
    } finally {
      setSubmitting(false);
    }
  };

  const handleOptOut = async () => {
    if (
      !window.confirm(
        '確定將貴公司加入拒收名單？設定後我們將不再寄送或聯絡您。'
      )
    ) {
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      await submitPublicOptOut(token);
      setStatus('opted_out');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '設定拒收失敗');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="public-survey-shell">
      <div className="public-survey-card">
        <div className="public-brand">{senderInfo.companyName}</div>

        {status === 'checking' && (
          <p className="muted" style={{ textAlign: 'center', padding: '24px 0' }}>
            正在驗證問卷連結...
          </p>
        )}

        {status === 'invalid' && (
          <div style={{ textAlign: 'center', padding: '20px 0' }}>
            <h2>問卷連結無效或已過期</h2>
            <p className="muted">{errorMsg || '請確認您掃描或點擊的連結是否完整。'}</p>
          </div>
        )}

        {status === 'already_used' && (
          <div style={{ textAlign: 'center', padding: '20px 0' }}>
            <h2>此份問卷已完成填寫</h2>
            <p className="muted">
              感謝您！我們已收到您的回覆或設定，無須重複送出。
            </p>
          </div>
        )}

        {status === 'submitted' && (
          <div style={{ textAlign: 'center', padding: '20px 0' }}>
            <h2 style={{ color: '#0f766e' }}>✅ 感謝您的回覆！</h2>
            <p>
              我們已收到您的需求，顧問將於下一個工作日 18:00 前依您指定的方式回覆。
            </p>
            {consentThisReply && !consentFollowup && (
              <p className="muted" style={{ fontSize: 13 }}>
                ※ 您僅勾選「同意本次回覆」，我們不會將您加入後續行銷名單。
              </p>
            )}
          </div>
        )}

        {status === 'opted_out' && (
          <div style={{ textAlign: 'center', padding: '20px 0' }}>
            <h2 style={{ color: '#0f766e' }}>已設定不再聯絡</h2>
            <p>我們已將貴公司加入永久拒收名單，不會再寄送或致電打擾您。</p>
          </div>
        )}

        {status === 'ready' && (
          <>
            <h1 style={{ fontSize: 20, margin: '6px 0 6px', color: '#1e3a5f' }}>
              新設企業資源需求問卷
            </h1>
            <p className="muted" style={{ marginTop: 0, fontSize: 14 }}>
              花 1 分鐘勾選想了解的服務，顧問會依您指定方式回覆。
            </p>

            {errorMsg && (
              <div className="alert-danger" style={{ padding: 10, borderRadius: 6, marginBottom: 12 }}>
                ⚠️ {errorMsg}
              </div>
            )}

            <form onSubmit={handleSubmit}>
              <div className="survey-section">
                <div className="survey-q-title">1. 目前想了解的協助（可複選）</div>
                {SERVICE_OPTIONS.map((svc) => (
                  <label key={svc} className="survey-opt-row">
                    <input
                      type="checkbox"
                      checked={requestedServices.includes(svc)}
                      onChange={() => toggleService(svc)}
                    />
                    <span>{svc}</span>
                  </label>
                ))}
              </div>

              <div className="survey-section">
                <div className="survey-q-title">2. 希望何時了解</div>
                {TIMELINE_OPTIONS.map((t) => (
                  <label key={t} className="survey-opt-row">
                    <input
                      type="radio"
                      name="timeline"
                      checked={timeline === t}
                      onChange={() => setTimeline(t)}
                    />
                    <span>{t}</span>
                  </label>
                ))}
              </div>

              <div className="survey-section">
                <div className="survey-q-title">3. 偏好回覆方式</div>
                <div className="survey-radio-row">
                  {REPLY_METHOD_OPTIONS.map((m) => (
                    <label key={m} className="survey-chip">
                      <input
                        type="radio"
                        name="replyMethod"
                        checked={replyMethod === m}
                        onChange={() => setReplyMethod(m)}
                      />
                      <span>{m}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="survey-section">
                <div className="survey-q-title">4. 聯絡方式</div>
                <label style={{ marginBottom: 10 }}>
                  公司名稱（選填）
                  <input
                    type="text"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="貴公司名稱"
                  />
                </label>
                <label>
                  稱呼與聯絡方式（Email／電話／LINE）
                  <input
                    type="text"
                    value={contactInfo}
                    onChange={(e) => setContactInfo(e.target.value)}
                    placeholder="例如：陳小姐 0912-345-678"
                  />
                </label>
              </div>

              {/* 兩個同意項分開勾選，預設皆不勾 */}
              <div className="survey-consent-box">
                <label className="survey-opt-row">
                  <input
                    type="checkbox"
                    checked={consentThisReply}
                    onChange={(e) => setConsentThisReply(e.target.checked)}
                  />
                  <span>
                    <strong>同意本次回覆</strong>：同意沃客買就本次詢問回覆與我聯繫
                  </span>
                </label>
                <label className="survey-opt-row" style={{ marginBottom: 0 }}>
                  <input
                    type="checkbox"
                    checked={consentFollowup}
                    onChange={(e) => setConsentFollowup(e.target.checked)}
                  />
                  <span>
                    <strong>同意後續聯繫</strong>：同意後續接收沃客買新創補助、貸款與活動資訊
                  </span>
                </label>
              </div>

              <button
                type="submit"
                className="btn btn-primary survey-submit-btn"
                disabled={submitting}
              >
                {submitting ? '送出中...' : '送出問卷'}
              </button>
            </form>

            <button
              type="button"
              className="btn survey-optout-btn"
              disabled={submitting}
              onClick={handleOptOut}
            >
              不要再聯絡我（永久拒收）
            </button>

            <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
              本服務不保證任何政府補助、貸款或投資核准結果。若僅勾選「同意本次回覆」，回覆後不會自動轉入後續行銷名單。
            </p>
          </>
        )}

        <div
          className="muted"
          style={{
            fontSize: 12,
            marginTop: 16,
            paddingTop: 12,
            borderTop: '1px solid #e2e8f0',
            lineHeight: 1.6,
            textAlign: 'center',
          }}
        >
          <div>{senderInfo.companyName}</div>
          <div>地址：{senderInfo.companyAddress}</div>
          <div>電話：{senderInfo.companyPhone}</div>
        </div>
      </div>
    </div>
  );
};
