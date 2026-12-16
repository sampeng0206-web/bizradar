import React, { useState } from 'react';
import {
  fetchBootstrap,
  getStoredConfig,
  saveStoredConfig,
} from '../lib/api';
import { BootstrapResponse } from '../types/v1';

interface OnboardingGateProps {
  initialStep: 'token' | 'rep';
  salesReps: string[];
  onCompleted: (bootstrap: BootstrapResponse, repName: string) => void;
}

export const OnboardingGate: React.FC<OnboardingGateProps> = ({
  initialStep,
  salesReps: initialReps,
  onCompleted,
}) => {
  const cfg = getStoredConfig();
  const [step, setStep] = useState<'token' | 'rep'>(initialStep);
  const [workerUrl, setWorkerUrl] = useState(cfg.workerUrl);
  const [appToken, setAppToken] = useState(cfg.appToken);
  const [salesReps, setSalesReps] = useState<string[]>(initialReps);
  const [bootstrapData, setBootstrapData] = useState<BootstrapResponse | null>(
    null
  );
  const [customRep, setCustomRep] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleVerifyToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appToken.trim()) {
      setError('請輸入團隊共用的 APP_TOKEN');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = await fetchBootstrap({
        workerUrl: workerUrl.trim(),
        appToken: appToken.trim(),
      });
      saveStoredConfig({
        workerUrl: workerUrl.trim(),
        appToken: appToken.trim(),
      });
      setBootstrapData(data);
      setSalesReps(data.salesReps);

      if (cfg.salesRep && data.salesReps.includes(cfg.salesRep)) {
        onCompleted(data, cfg.salesRep);
      } else {
        setStep('rep');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '連線失敗，請檢查設定');
    } finally {
      setLoading(false);
    }
  };

  const handleSelectRep = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    saveStoredConfig({ salesRep: trimmed });
    if (bootstrapData) {
      onCompleted(bootstrapData, trimmed);
    } else {
      setLoading(true);
      try {
        const data = await fetchBootstrap();
        onCompleted(data, trimmed);
      } catch (err) {
        setError(err instanceof Error ? err.message : '載入失敗');
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div className="onboarding-backdrop">
      <div className="onboarding-card">
        <div className="onboarding-brand">📡 沃客買商機雷達 BizRadar</div>

        {step === 'token' ? (
          <form onSubmit={handleVerifyToken} className="edit-lead-form">
            <h2>團隊連線驗證</h2>
            <p className="muted" style={{ margin: '0 0 8px' }}>
              輸入一次團隊共用的 APP_TOKEN，之後會自動記住在本機瀏覽器。
            </p>
            <label>
              APP_TOKEN
              <input
                type="password"
                value={appToken}
                onChange={(e) => setAppToken(e.target.value)}
                placeholder="請輸入 APP_TOKEN"
                autoFocus
              />
            </label>
            <details style={{ fontSize: 12, color: '#64748b' }}>
              <summary style={{ cursor: 'pointer' }}>進階：Worker 伺服器網址</summary>
              <input
                type="text"
                style={{ marginTop: 6 }}
                value={workerUrl}
                onChange={(e) => setWorkerUrl(e.target.value)}
              />
            </details>
            {error && <p className="text-danger" style={{ margin: 0 }}>{error}</p>}
            <button
              type="submit"
              className="btn btn-primary btn-lg"
              disabled={loading}
            >
              {loading ? '連線中...' : '連線進入'}
            </button>
          </form>
        ) : (
          <div className="edit-lead-form">
            <h2>請問您是哪位業務？</h2>
            <p className="muted" style={{ margin: '0 0 8px' }}>
              點選您的名字，之後認領問卷、負責客戶與活動紀錄都會自動帶入（隨時可在右上角切換）。
            </p>
            <div className="rep-grid">
              {salesReps.map((rep) => (
                <button
                  key={rep}
                  type="button"
                  className="btn btn-outline rep-choice-btn"
                  disabled={loading}
                  onClick={() => handleSelectRep(rep)}
                >
                  👤 {rep}
                </button>
              ))}
            </div>
            <div className="inline-inputs" style={{ marginTop: 8 }}>
              <input
                type="text"
                value={customRep}
                onChange={(e) => setCustomRep(e.target.value)}
                placeholder="名單沒有我？直接輸入名字"
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={!customRep.trim() || loading}
                onClick={() => handleSelectRep(customRep)}
              >
                確認
              </button>
            </div>
            {error && <p className="text-danger" style={{ margin: 0 }}>{error}</p>}
          </div>
        )}
      </div>
    </div>
  );
};
