-- BizRadar Lite v1 (沃客買業務即用版) D1 Schema Migration
-- 保留 0001_init.sql 既有 4 張表：suppressions, survey_responses, send_log, email_events

-- 1. companies：僅存名單畫面必要欄位，建立常用篩選與排序索引
CREATE TABLE IF NOT EXISTS companies (
  tax_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company_type TEXT NOT NULL DEFAULT '公司', -- '公司' | '行號'
  city TEXT NOT NULL DEFAULT '未知縣市',
  address TEXT NOT NULL DEFAULT '',
  representative TEXT NOT NULL DEFAULT '',
  capital INTEGER NOT NULL DEFAULT 0,
  setup_date TEXT NOT NULL DEFAULT '',       -- yyyy-mm-dd
  setup_month TEXT NOT NULL DEFAULT '',      -- yyyy-mm
  score INTEGER NOT NULL DEFAULT 0           -- 預先計算分數，預設由高到低排序
);

CREATE INDEX IF NOT EXISTS idx_companies_score ON companies(score DESC, setup_date DESC);
CREATE INDEX IF NOT EXISTS idx_companies_city ON companies(city);
CREATE INDEX IF NOT EXISTS idx_companies_type ON companies(company_type);
CREATE INDEX IF NOT EXISTS idx_companies_setup_month ON companies(setup_month);
CREATE INDEX IF NOT EXISTS idx_companies_setup_date ON companies(setup_date DESC);

-- 2. leads：跟進中的商機客戶（7 種狀態）
CREATE TABLE IF NOT EXISTS leads (
  tax_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT '新名單', -- 新名單 | 待查證 | 已聯絡 | 洽談中 | 已成交 | 暫無需求 | 拒收
  recommended_services TEXT NOT NULL DEFAULT '[]', -- JSON array
  recommended_reasons TEXT NOT NULL DEFAULT '[]',  -- JSON array
  pending_decisions TEXT NOT NULL DEFAULT '[]',    -- 尚待決定事項 JSON array
  next_step TEXT NOT NULL DEFAULT '',
  next_step_date TEXT,                             -- yyyy-mm-dd
  owner_name TEXT NOT NULL DEFAULT '',             -- 負責業務名字
  notes TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  business_items TEXT NOT NULL DEFAULT '[]',       -- GCIS 補抓營業項目 JSON
  company_status TEXT NOT NULL DEFAULT '',
  enriched_at TEXT,
  demand_found INTEGER NOT NULL DEFAULT 0,
  contact_count INTEGER NOT NULL DEFAULT 0,
  last_contact_at TEXT,
  marketing_consent INTEGER NOT NULL DEFAULT 0,    -- 0=不可自動轉持續行銷, 1=已同意後續聯繫
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
CREATE INDEX IF NOT EXISTS idx_leads_owner ON leads(owner_name);
CREATE INDEX IF NOT EXISTS idx_leads_next_step_date ON leads(next_step_date);

-- 3. activities：跟進活動紀錄（寄信／寄紙本／電話／回覆／會議）
CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tax_id TEXT NOT NULL,
  activity_date TEXT NOT NULL,
  type TEXT NOT NULL,        -- 寄信 | 寄紙本 | 電話 | 回覆 | 會議
  content TEXT NOT NULL DEFAULT '',
  owner_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activities_tax_id ON activities(tax_id, activity_date DESC);

-- 4. inquiries：公開問卷回覆與待回覆認領（token 唯一確保每個 token 最多寫入一筆）
CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT UNIQUE NOT NULL,
  tax_id TEXT NOT NULL,
  company_name TEXT NOT NULL DEFAULT '',
  requested_services TEXT NOT NULL DEFAULT '[]', -- JSON array
  timeline TEXT NOT NULL DEFAULT '',
  reply_method TEXT NOT NULL DEFAULT '',
  contact_info TEXT NOT NULL DEFAULT '',
  consent_this_reply INTEGER NOT NULL DEFAULT 0, -- 同意本次回覆（預設 0）
  consent_followup INTEGER NOT NULL DEFAULT 0,   -- 同意後續聯繫（預設 0）
  opted_out INTEGER NOT NULL DEFAULT 0,          -- 拒收（0/1）
  submitted_at TEXT NOT NULL,
  due_at TEXT NOT NULL,                          -- 下一個工作日 18:00 (台灣時間)
  claimed_by TEXT,                               -- 認領業務名字（NULL=未認領）
  claimed_at TEXT,
  first_reply_at TEXT,                           -- 首答時間
  first_reply_note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_inquiries_tax_id ON inquiries(tax_id);
CREATE INDEX IF NOT EXISTS idx_inquiries_pending ON inquiries(first_reply_at, due_at);
CREATE INDEX IF NOT EXISTS idx_inquiries_claimed ON inquiries(claimed_by);

-- 5. invite_tokens：邀請函與開發信專屬問卷 token
CREATE TABLE IF NOT EXISTS invite_tokens (
  token TEXT PRIMARY KEY,
  tax_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'letter',
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_tokens_tax_id ON invite_tokens(tax_id);

-- 6. customers：既有客戶排除表
CREATE TABLE IF NOT EXISTS customers (
  tax_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);

-- 7. 共用設定（業務名單、公司簽名、服務字典、信件範本）、D1 每日寫入計數與匯入續傳點
CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS d1_daily_usage (
  usage_date TEXT PRIMARY KEY, -- YYYY-MM-DD (UTC，對應台灣 08:00 重置)
  writes_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_checkpoints (
  job_id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  total_rows INTEGER NOT NULL,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  added_rows INTEGER NOT NULL DEFAULT 0,
  updated_rows INTEGER NOT NULL DEFAULT 0,
  skipped_suppressed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'in_progress', -- in_progress | paused_quota | completed
  updated_at TEXT NOT NULL
);
