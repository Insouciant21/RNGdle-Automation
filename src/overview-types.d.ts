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

interface EmailDeliverySummary {
  emailSent?: boolean;
  emailState?: string;
  emailAttempts?: number;
  emailSentAt?: string | null;
  nextEmailRetryAt?: string | null;
  deliveryUnknownAt?: string | null;
  botDelivery?: BotDeliverySummary;
}

export interface BotPlatformDeliverySummary {
  state: string;
  count: number;
  sentCount: number;
  nextRetryAt: string | null;
}

export interface BotDeliverySummary {
  state: string;
  sentCount: number;
  totalCount: number;
  nextRetryAt?: string | null;
  platforms?: Record<string, BotPlatformDeliverySummary>;
}

export interface BotOverviewInfo {
  enabled: boolean;
  configured: boolean;
  unavailable?: boolean;
  boundCount: number;
  byPlatform?: Record<string, number>;
}

export interface RollResultSummary extends EmailDeliverySummary {
  date: string;
  number: number;
  earnedEp: number;
  totalEp: number;
  rarity?: string;
  badges?: BadgeInfo[];
  poem?: string | null;
  poemModel?: string | null;
}

export interface HistoryDay extends EmailDeliverySummary {
  date: string;
  status?: string;
  poemModel?: string | null;
  result?: RollResultSummary | null;
  achievements?: AchievementSnapshot | null;
}

export interface LatestRunSummary extends EmailDeliverySummary {
  date: string;
  status: string;
  attempts?: number;
  poemAttempts?: number;
  nextPoemRetryAt?: string | null;
  nextRngdleRetryAt?: string | null;
  nextRetryAt?: string | null;
  rolledAt?: string | null;
  poemSubmittedAt?: string | null;
  poemModel?: string | null;
  hasPoem?: boolean;
  hasPoemDraft?: boolean;
  lastError?: string | null;
}

export interface OverviewData {
  status?: { state: string; label: string };
  schedule?: { time: string; timezone: string; poemEnabled: boolean; likesEnabled?: boolean };
  rngdle?: { email: string; baseUrl: string };
  inboundAuth?: { configured: boolean; maskedTo: string | null; allowedFrom?: string };
  mail?: { from?: string | null; to: string[]; enabled: boolean; configured: boolean };
  bot?: BotOverviewInfo;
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
