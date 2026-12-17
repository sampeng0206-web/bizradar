export const LEAD_STATUSES_V1 = [
  '新名單',
  '待查證',
  '已寄紙本',
  '已聯絡',
  '洽談中',
  '已成交',
  '暫無需求',
  '拒收',
] as const;

export type LeadStatusV1 = (typeof LEAD_STATUSES_V1)[number];

export const ACTIVITY_TYPES_V1 = [
  '寄信',
  '寄紙本',
  '電話',
  '回覆',
  '會議',
  '退件',
] as const;

export type ActivityTypeV1 = (typeof ACTIVITY_TYPES_V1)[number];

export const LEGACY_STATUS_MAP: Record<string, LeadStatusV1> = {
  新線索: '新名單',
  待查核: '待查證',
  待核准: '待查證',
  退件: '待查證',
  已寄Email: '已聯絡',
  已寄紙本: '已寄紙本',
  未回覆: '已聯絡',
  有興趣: '洽談中',
  洽談中: '洽談中',
  已報價: '洽談中',
  成交: '已成交',
  未成交: '暫無需求',
  拒絕: '拒收',
  排除: '拒收',
};

export function mapLegacyStatus(oldStatus: string | undefined): LeadStatusV1 {
  if (!oldStatus) return '待查證';
  if ((LEAD_STATUSES_V1 as readonly string[]).includes(oldStatus)) {
    return oldStatus as LeadStatusV1;
  }
  return LEGACY_STATUS_MAP[oldStatus] || '待查證';
}

export interface D1QuotaStatus {
  usageDateUtc: string;
  writesCount: number;
  dailyWriteLimit: number;
  hardLimit: number;
  remainingWrites: number;
  resetNote: string;
}

export interface BootstrapResponse {
  ok: boolean;
  salesReps: string[];
  sharedSettings: Record<string, unknown>;
  quota: D1QuotaStatus;
  pendingInquiryCount: number;
  counts: {
    companies: number;
    leads: number;
    activities: number;
    suppressions: number;
    customers: number;
  };
}

export interface CompanyListItem {
  taxId: string;
  name: string;
  companyType: '公司' | '行號';
  city: string;
  address: string;
  representative: string;
  capital: number;
  setupDate: string;
  setupMonth: string;
  score: number;
  sameAddressCount?: number;
  isLikelyBusinessCenter?: boolean;
  inLeads: boolean;
  leadStatus: LeadStatusV1 | null;
  ownerName: string;
  nextStep: string;
  nextStepDate: string;
  email: string;
  phone: string;
  website?: string;
  letterSentDate?: string;
  isLetterBounced?: boolean;
  recommendedServices: string[];
}

export interface FollowedLeadItem {
  taxId: string;
  name: string;
  companyType: '公司' | '行號';
  city: string;
  address: string;
  representative: string;
  capital: number;
  setupDate: string;
  score: number;
  sameAddressCount?: number;
  isLikelyBusinessCenter?: boolean;
  status: LeadStatusV1;
  recommendedServices: string[];
  recommendedReasons: string[];
  pendingDecisions: string[];
  nextStep: string;
  nextStepDate: string;
  ownerName: string;
  notes: string;
  email: string;
  phone: string;
  website: string;
  contactCount: number;
  lastContactAt: string;
  letterSentDate?: string;
  isLetterBounced?: boolean;
  marketingConsent: boolean;
  updatedAt: string;
  isOverdue: boolean;
}

export interface ActivityItem {
  id: number;
  taxId: string;
  activityDate: string;
  type: ActivityTypeV1;
  content: string;
  ownerName: string;
  createdAt: string;
}

export interface InquiryItem {
  id: number;
  taxId: string;
  companyName: string;
  requestedServices: string[];
  timeline: string;
  replyMethod: string;
  contactInfo: string;
  consentThisReply: boolean;
  consentFollowup: boolean;
  optedOut: boolean;
  submittedAt: string;
  dueAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  firstReplyAt: string | null;
  firstReplyNote: string;
  leadStatus?: LeadStatusV1 | null;
  marketingConsent?: boolean;
  isOverdue: boolean;
}

export interface CustomerDetailResponse {
  ok: boolean;
  company: {
    taxId: string;
    name: string;
    companyType: '公司' | '行號';
    city: string;
    address: string;
    representative: string;
    capital: number;
    setupDate: string;
    setupMonth: string;
    score: number;
    sameAddressCount?: number;
    isLikelyBusinessCenter?: boolean;
  } | null;
  lead: {
    taxId: string;
    status: LeadStatusV1;
    recommendedServices: string[];
    recommendedReasons: string[];
    pendingDecisions: string[];
    nextStep: string;
    nextStepDate: string;
    ownerName: string;
    notes: string;
    email: string;
    phone: string;
    website: string;
    businessItems: Array<{ code: string; desc: string }>;
    companyStatus: string;
    enrichedAt: string;
    demandFound: boolean;
    contactCount: number;
    lastContactAt: string;
    letterSentDate?: string;
    isLetterBounced?: boolean;
    marketingConsent: boolean;
    createdAt: string;
    updatedAt: string;
  } | null;
  activities: ActivityItem[];
  inquiries: InquiryItem[];
  isSuppressed: boolean;
  suppressionReason: string;
  isCustomer: boolean;
}

export interface TodoLeadItem {
  taxId: string;
  name: string;
  city: string;
  companyType: string;
  score: number;
  status: LeadStatusV1;
  nextStep: string;
  nextStepDate: string;
  ownerName: string;
  recommendedServices: string[];
  isOverdue: boolean;
}

export interface TodayTodosResponse {
  ok: boolean;
  today: string;
  dueLeads: TodoLeadItem[];
  pendingInquiries: InquiryItem[];
}

export interface ImportCheckpointItem {
  job_id: string;
  file_name: string;
  total_rows: number;
  processed_rows: number;
  status: 'in_progress' | 'paused_quota' | 'completed' | 'cancelled';
  updated_at: string;
}
