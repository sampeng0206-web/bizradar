import React, { useEffect, useState } from 'react';
import {
  HashRouter,
  NavLink,
  Route,
  Routes,
  useLocation,
} from 'react-router-dom';
import { OnboardingGate } from './components/OnboardingGate';
import {
  fetchBootstrap,
  getMigrationRecord,
  hydrateConfigFromLegacyIndexedDB,
  onQuotaError,
  saveStoredConfig,
} from './lib/api';
import {
  hasLegacyData,
  migrateLegacySnapshotToD1,
  MigrationProgress,
  MigrationResultSummary,
  readLegacyIndexedDBSnapshot,
} from './lib/legacyMigration';
import { ApprovalQueuePage } from './pages/ApprovalQueuePage';
import { CompaniesPage } from './pages/CompaniesPage';
import { CustomerPage } from './pages/CustomerPage';
import { ImportPage } from './pages/ImportPage';
import { InquiriesPage } from './pages/InquiriesPage';
import { PublicSurveyPage } from './pages/PublicSurveyPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { TodayPage } from './pages/TodayPage';
import { BootstrapResponse } from './types/v1';

const AppShell: React.FC = () => {
  const location = useLocation();
  const isPublicSurvey = location.pathname.startsWith('/q/');

  const [bootState, setBootState] = useState<'loading' | 'need_token' | 'need_rep' | 'ready'>('loading');
  const [salesReps, setSalesReps] = useState<string[]>(['Sam', '業務A', '業務B']);
  const [currentRep, setCurrentRep] = useState('');
  const [pendingInquiryCount, setPendingInquiryCount] = useState(0);
  const [quotaBanner, setQuotaBanner] = useState('');

  // 自動舊資料搬遷通知
  const [autoMigrating, setAutoMigrating] = useState(false);
  const [autoMigProgress, setAutoMigProgress] = useState<MigrationProgress | null>(null);
  const [autoMigResult, setAutoMigResult] = useState<MigrationResultSummary | null>(null);

  useEffect(() => {
    return onQuotaError((msg) => setQuotaBanner(msg));
  }, []);

  const runAutoMigrationIfNeeded = async (repName: string) => {
    if (getMigrationRecord()) return;
    const snap = await readLegacyIndexedDBSnapshot();
    if (!hasLegacyData(snap)) return;

    setAutoMigrating(true);
    try {
      const result = await migrateLegacySnapshotToD1(snap, {
        defaultOwner: repName,
        onProgress: setAutoMigProgress,
      });
      setAutoMigResult(result);
    } catch {
      // 若額度不足，由全局 quotaBanner 顯示提示，可之後在設定頁重試
    } finally {
      setAutoMigrating(false);
    }
  };

  useEffect(() => {
    if (isPublicSurvey) return;

    const init = async () => {
      const cfg = await hydrateConfigFromLegacyIndexedDB();
      if (!cfg.appToken) {
        setBootState('need_token');
        return;
      }

      try {
        const boot = await fetchBootstrap();
        setSalesReps(boot.salesReps);
        setPendingInquiryCount(boot.pendingInquiryCount);
        if (boot.quota.remainingWrites <= 0) {
          setQuotaBanner('今日資料庫額度已用完，明天 08:00 後恢復');
        }

        if (!cfg.salesRep) {
          setBootState('need_rep');
        } else {
          setCurrentRep(cfg.salesRep);
          setBootState('ready');
          runAutoMigrationIfNeeded(cfg.salesRep);
        }
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401) {
          setBootState('need_token');
        } else {
          setQuotaBanner(
            err instanceof Error ? err.message : '無法連線共享資料庫'
          );
          if (cfg.salesRep) {
            setCurrentRep(cfg.salesRep);
            setBootState('ready');
          } else {
            setBootState('need_token');
          }
        }
      }
    };

    init();
  }, [isPublicSurvey]);

  // 公開問卷頁（/q/:token）完全免登入、無後台導覽列
  if (isPublicSurvey) {
    return (
      <Routes>
        <Route path="/q/:token" element={<PublicSurveyPage />} />
      </Routes>
    );
  }

  const handleOnboardingComplete = (boot: BootstrapResponse, repName: string) => {
    setSalesReps(boot.salesReps);
    setPendingInquiryCount(boot.pendingInquiryCount);
    setCurrentRep(repName);
    setBootState('ready');
    runAutoMigrationIfNeeded(repName);
  };

  const handleQuickSwitchRep = (newRep: string) => {
    saveStoredConfig({ salesRep: newRep });
    setCurrentRep(newRep);
  };

  if (bootState === 'loading') {
    return (
      <div className="onboarding-backdrop">
        <div className="onboarding-card" style={{ textAlign: 'center' }}>
          <div className="onboarding-brand">📡 沃客買商機雷達</div>
          <p className="muted">正在連線共享資料庫...</p>
        </div>
      </div>
    );
  }

  if (bootState === 'need_token' || bootState === 'need_rep') {
    return (
      <OnboardingGate
        initialStep={bootState === 'need_token' ? 'token' : 'rep'}
        salesReps={salesReps}
        onCompleted={handleOnboardingComplete}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="top-nav no-print">
        <div className="brand-group">
          <span>📡 商機雷達</span>
        </div>
        <nav className="nav-links">
          <NavLink
            to="/"
            end
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            今日待辦
          </NavLink>
          <NavLink
            to="/leads"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            名單
          </NavLink>
          <NavLink
            to="/inquiries"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            待回覆
            {pendingInquiryCount > 0 && (
              <span className="nav-badge">{pendingInquiryCount}</span>
            )}
          </NavLink>
          <NavLink
            to="/invitations"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            邀請函
          </NavLink>
          <NavLink
            to="/import"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            匯入
          </NavLink>
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            設定
          </NavLink>
          <NavLink
            to="/reports"
            className={({ isActive }) =>
              `nav-link ${isActive ? 'nav-link-active' : ''}`
            }
          >
            報表
          </NavLink>
        </nav>
        <div className="nav-rep-switcher">
          <select
            aria-label="切換目前業務"
            value={currentRep}
            onChange={(e) => handleQuickSwitchRep(e.target.value)}
          >
            {Array.from(new Set([...salesReps, currentRep].filter(Boolean))).map(
              (rep) => (
                <option key={rep} value={rep}>
                  👤 {rep}
                </option>
              )
            )}
          </select>
        </div>
      </header>

      {/* D1 免費額度用完或連線異常全局中文提示 */}
      {quotaBanner && (
        <div className="global-quota-banner no-print">
          <span>⚠️ {quotaBanner}</span>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => setQuotaBanner('')}
          >
            關閉
          </button>
        </div>
      )}

      {/* 自動搬遷舊版 IndexedDB 進度與完成通知 */}
      {autoMigrating && (
        <div className="global-info-banner no-print">
          ⏳ 偵測到本機舊資料，已自動下載備份並正在搬遷至共享資料庫：
          {autoMigProgress?.stage || '準備中...'}
        </div>
      )}
      {autoMigResult && (
        <div className="global-info-banner no-print">
          <span>
            ✅ 舊資料搬遷完成（已自動備份 {autoMigResult.backupFileName}）：企業{' '}
            {autoMigResult.companies} 筆、跟進 {autoMigResult.leads} 筆、活動{' '}
            {autoMigResult.activities} 筆、拒收 {autoMigResult.suppressions} 筆
          </span>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => setAutoMigResult(null)}
          >
            知道了
          </button>
        </div>
      )}

      <main>
        <Routes>
          <Route path="/" element={<TodayPage />} />
          <Route path="/leads" element={<CompaniesPage />} />
          <Route path="/lead/:taxId" element={<CustomerPage />} />
          <Route path="/inquiries" element={<InquiriesPage />} />
          <Route path="/invitations" element={<ApprovalQueuePage />} />
          <Route path="/import" element={<ImportPage />} />
          <Route
            path="/settings"
            element={
              <SettingsPage
                onRepChanged={setCurrentRep}
                onSalesRepsUpdated={setSalesReps}
              />
            }
          />
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/q/:token" element={<PublicSurveyPage />} />
        </Routes>
      </main>
    </div>
  );
};

export const App: React.FC = () => (
  <HashRouter>
    <AppShell />
  </HashRouter>
);

export default App;
