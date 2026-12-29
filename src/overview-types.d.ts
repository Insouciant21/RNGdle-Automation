export interface BadgeInfo {
  id?: string;
  label?: string;
  emoji?: string;
  description?: string;
  score?: number;
  rarity?: string;
  isNew?: boolean;
}

export interface AchievementItem {
  key?: string;
  symbol?: string;
  name?: string;
  label?: string;
  title?: string;
}

export interface AchievementSnapshot {
  fetchedAt?: string;
  displayName?: string;
  profileUrl?: string;
  equippedTitle?: string | null;
  totalAwards?: number;
  newlyUnlocked?: AchievementItem[];
  poetry?: {
    total?: number;
    currentRun?: number;
    bestRun?: number;
    nextMilestone?: { target: number; label: string; remaining: number } | null;
    nextStreakTitle?: { title: string; target: number; remaining: number } | null;
  } | null;
}

export interface RollResultSummary {
  date: string;
  number: number;
  earnedEp: number;
  totalEp: number;
  rarity?: string;
  badges?: BadgeInfo[];
  poem?: string | null;
  poemModel?: string | null;
}

export interface HistoryDay {
  date: string;
  status?: string;
  emailSent?: boolean;
  emailState?: "sent" | "pending" | "delivery_unknown" | string;
  poemModel?: string | null;
  result?: RollResultSummary | null;
  achievements?: AchievementSnapshot | null;
}

export interface LatestRunSummary {
  date: string;
  status: string;
  attempts?: number;
  emailAttempts?: number;
  poemAttempts?: number;
  nextPoemRetryAt?: string | null;
  nextRngdleRetryAt?: string | null;
  nextEmailRetryAt?: string | null;
  nextRetryAt?: string | null;
  rolledAt?: string | null;
  poemSubmittedAt?: string | null;
  emailSentAt?: string | null;
  poemModel?: string | null;
  hasPoemDraft?: boolean;
  lastError?: string | null;
  emailSent?: boolean;
  emailState?: "sent" | "pending" | "delivery_unknown" | string;
  deliveryUnknownAt?: string | null;
}

export interface OverviewData {
  status?: { state: string; label: string };
  schedule?: { time: string; timezone: string; poemEnabled: boolean; likesEnabled?: boolean };
  rngdle?: { email: string; baseUrl: string };
  inboundAuth?: { configured: boolean; maskedTo: string | null; allowedFrom?: string };
  mail?: { from?: string; to: string[] };
  latest?: LatestRunSummary | null;
  result?: RollResultSummary | null;
  achievements?: AchievementSnapshot | null;
  history?: HistoryDay[];
  likes?: {
    enabled: boolean;
    maxPerDay: number;
    todayCount: number;
    lastCheckedAt?: string | null;
    lastActor?: string | null;
    baselineCompleted?: boolean;
    lastError?: string | null;
  };
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: string;
  message: string;
  fields?: Record<string, unknown> | null;
}

export interface SettingsField {
  value: string | number | boolean | null;
  baseValue: string | number | boolean | null;
  source: "override" | "default" | string;
  type: "boolean" | "enum" | "integer" | string;
  group: string;
  label: string;
  description: string;
  unit?: string;
  min?: number;
  max?: number;
  options?: string[];
}

export interface SettingsSnapshot {
  fields: Record<string, SettingsField>;
}
