import React, { useState, useMemo, useRef, useEffect, type FormEvent } from 'react';
import { ENABLE_DEMO_LOGIN, DEMO_ACCOUNTS, type DemoRole } from './demoData';

// ==========================================
// ★ 接続・セキュリティ設定
// ------------------------------------------
// ・GASのURLと秘密キーは Cloudflare の環境変数に保存し、アプリ（ブラウザ）には書かない
// ・アプリは同じサイト内の /api（Cloudflare Pages Functions）とだけ通信する
// ==========================================
const API_ENDPOINT = '/api';

// ★ Cloudflare Turnstile のサイトキー（公開して問題ない値）。空欄の場合はボット判定を使わない
//   ※ 設定する場合は Cloudflare 側の環境変数 TURNSTILE_SECRET も必ず設定すること
const TURNSTILE_SITE_KEY = '';

const API_MAX_WAIT_MS = 60000;   // 混雑時に自動再試行を続ける最大時間（ミリ秒）
const CROWDED_NOTICE_MS = 2500;  // この時間を超えたら「混み合っています」表示に切り替える
const IDLE_LOGOUT_MINUTES = 30;  // 無操作で自動ログアウト（共用端末対策）

// サーバー応答の型
type ApiResponse = ({ success: boolean; code?: string; message?: string; retryable?: boolean } & Record<string, any>) | null;

// Cloudflare Turnstile の型定義
interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

const generateRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
};

// パスワードの条件（サーバー側と同じ条件）
const checkPasswordPolicy = (pw: string, userId: string): string => {
  if (pw.length < 8 || pw.length > 64) return 'パスワードは8文字以上64文字以内で設定してください。';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'パスワードは英字と数字を両方含めてください。';
  if (pw === userId) return '社員番号と同じパスワードは使用できません。';
  if (/\s/.test(pw)) return 'パスワードに空白は使用できません。';
  return '';
};

// ==========================================
// 1. 型定義 (TypeScript)
// ==========================================
type UserRole = 'staff' | 'center_admin' | 'super_admin';
type ShiftSubTab = 'confirmed' | 'submit' | 'history';
type CenterTab = 'shift' | 'skills' | 'absence';
type SuperAdminTab = 'overview' | 'skills' | 'likes';
type CallSubTab = 'call' | 'absence';
type AbsenceType = '当日欠勤' | '遅刻';

interface UserProfile {
  id: string;
  name: string;
  centerId: string;
  center: string;
  role: UserRole;
  hourlyWage: number;
  weeklyLikeLimit: number;
}

interface ConfirmedShiftItem {
  id: string;
  date: string;
  dayOfWeek: string;
  timeRange: string;
  task: string;
}

interface AbsenceReport {
  id: number;
  center: string;
  userId: string;
  userName: string;
  targetDate: string;
  type: AbsenceType;
  arrivalTime?: string;
  reason: string;
  reportedAt: string;
}

interface WorkRecord {
  date: string;
  minutes: number;
  timeRange: string;
  leave?: string;
}

interface MonthData {
  key: string;
  monthLabel: string;
  records: WorkRecord[];
}

interface ActiveCall {
  id: number;
  targetName: string;
  reasonLabel: string;
  priority: string;
  color: string;
  calledAt: string;
  callId?: string;
}

interface CallReason {
  id: number;
  label: string;
  priority: string;
  color: string;
}

interface LikeMessage {
  id: number;
  center: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  text: string;
  sentAt: string;
}

interface MessageGroup {
  label: string;
  options: string[];
}

interface PersonItem {
  id: string;
  name: string;
  center?: string;
}

interface SvgIconProps {
  path: string;
}

interface FastLikeFormProps {
  sentCount: number;
  weeklyLikeLimit: number;
  targetList: PersonItem[];
  sentToIds: string[];
  messageGroups: MessageGroup[];
  onSend: (targetId: string, message: string) => void;
}



// ==========================================
// 2. マスターデータ（初期値・デモフォールバック用）
// ==========================================
const CALL_REASONS: CallReason[] = [
  { id: 1, label: '【緊急】 怪我・トラブル', priority: '高', color: 'bg-red-500 text-white' },
  { id: 2, label: '【優先】 機器不良', priority: '中', color: 'bg-amber-500 text-white' },
  { id: 3, label: '【確認】 在庫確認', priority: '低', color: 'bg-blue-500 text-white' },
  { id: 4, label: '【相談】 その他', priority: '低', color: 'bg-slate-600 text-white' },
];

const SKILL_DEFINITIONS: Array<{ category: string; label: string; icon: string }> = [
  { category: '発注', label: '入力業務', icon: '💻' },
  { category: '発注', label: '新発注補助Ｓ操作', icon: '🖥️' },
  { category: '発注', label: '直送発注', icon: '🚚' },
  { category: '発注', label: '移動対応', icon: '🔄' },
  { category: '入荷', label: '入荷照合', icon: '📥' },
  { category: '棚入', label: '棚入', icon: '📦' },
  { category: '棚入', label: '棚番メンテナンス', icon: '🏷️' },
  { category: '棚入', label: 'セット組み・得意先依頼加工', icon: '🛠️' },
  { category: '出荷', label: '受注引当（集計）', icon: '📊' },
  { category: '出荷', label: 'ピッキング ＨＴ', icon: '📱' },
  { category: '出荷', label: 'ピッキングリスト', icon: '📋' },
  { category: '出荷', label: 'ケースラベル', icon: '🏷️' },
  { category: '出荷', label: '不定形 ＨＴ', icon: '📦' },
  { category: '返品', label: '店返品作業', icon: '↩️' },
  { category: '返品', label: '店返品棚戻', icon: '🔙' },
  { category: '返品', label: '仕入れ返品作業', icon: '📦' },
  { category: '棚卸', label: 'カウント', icon: '🔢' },
  { category: '事務業務', label: '仕入', icon: '📑' },
  { category: '事務業務', label: '売上', icon: '🧾' },
  { category: '事務業務', label: '出荷事務', icon: '📂' },
  { category: 'その他', label: 'フォークリフト乗務', icon: '🚜' },
];

// スキル項目をカテゴリ別にまとめたもの（「準備中」画面で対象スキルの一覧表示に使用）
const SKILL_CATEGORY_LIST: Array<{ category: string; labels: string[] }> = SKILL_DEFINITIONS.reduce(
  (acc, s) => {
    const found = acc.find(c => c.category === s.category);
    if (found) found.labels.push(s.label);
    else acc.push({ category: s.category, labels: [s.label] });
    return acc;
  },
  [] as Array<{ category: string; labels: string[] }>
);

// ログイン前・ログアウト後の空のユーザー情報
const EMPTY_USER: UserProfile = {
  id: '',
  name: '',
  centerId: '',
  center: '',
  role: 'staff',
  hourlyWage: 0,
  weeklyLikeLimit: 0,
};

// ==========================================
// 日付ヘルパー（端末のローカル時刻＝日本時間で日付を扱う）
// ※ toISOString() はUTC基準のため、日本時間0:00〜8:59に前日の日付になる問題があった
// ==========================================
const DAY_NAMES_JA = ['日', '月', '火', '水', '木', '金', '土'];
const pad2 = (n: number): string => String(n).padStart(2, '0');
const toLocalDateKey = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const getTodayKey = (): string => toLocalDateKey(new Date());

// ==========================================
// シフト提出の月別締切設定（当月・翌月を今日の日付から自動生成）
// ★ 翌月分の提出締切日（前月の◯日 23:59）。運用に合わせて変更してください。
// ==========================================
const SHIFT_DEADLINE_DAY = 25;

interface ShiftMonthConfig {
  year: number;
  month: number;
  label: string;
  targetPeriodText: string;
  deadlineText: string;
  deadlineBadge: string;
  isClosed: boolean;
}

const buildShiftMonthConfigs = (base: Date): Record<string, ShiftMonthConfig> => {
  const result: Record<string, ShiftMonthConfig> = {};
  const fmt = (d: Date) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日(${DAY_NAMES_JA[d.getDay()]})`;

  [0, 1].forEach((offset) => {
    const first = new Date(base.getFullYear(), base.getMonth() + offset, 1);
    const year = first.getFullYear();
    const month = first.getMonth() + 1;
    const last = new Date(year, month, 0);
    const deadline = new Date(year, month - 2, SHIFT_DEADLINE_DAY, 23, 59, 59);
    const isDeadlinePassed = base.getTime() > deadline.getTime();
    const isCurrent = offset === 0;

    result[`${year}-${pad2(month)}`] = {
      year,
      month,
      label: `${year}年${month}月分（${isCurrent ? '当月' : '翌月'}）`,
      targetPeriodText: `${year}年${month}月1日(${DAY_NAMES_JA[first.getDay()]}) 〜 ${month}月${last.getDate()}日(${DAY_NAMES_JA[last.getDay()]}) 分`,
      deadlineText: isCurrent
        ? `${fmt(deadline)} 23:59 締切済（本日以降の追加変更のみ）`
        : `${fmt(deadline)} 23:59 ${isDeadlinePassed ? '締切済' : 'まで'}`,
      deadlineBadge: isCurrent ? '当月分・追加変更' : (isDeadlinePassed ? '翌月分・締切済' : '翌月分・受付中'),
      isClosed: isCurrent ? false : isDeadlinePassed,
    };
  });
  return result;
};







const formatMinutes = (totalMinutes: number): string => {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m > 0 ? `${h}時間${m}分` : `${h}時間`;
};

const calculateMinuteSalary = (minutes: number, wage: number): number => {
  return Math.floor((wage / 60) * minutes);
};

// ==========================================
// 3. 共通コンポーネント
// ==========================================
const SvgIcon: React.FC<SvgIconProps> = ({ path }) => (
  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={path} />
  </svg>
);

const IconEye: React.FC = () => (
  <svg className="w-4 h-4 ml-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
  </svg>
);

const IconEyeOff: React.FC = () => (
  <svg className="w-4 h-4 ml-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
  </svg>
);

// 準備中の機能に表示するカード（スプレッドシート連動の完成まで、仮データは表示しない）
const ComingSoonCard: React.FC<{ title: string; description: string; children?: React.ReactNode }> = ({ title, description, children }) => (
  <div className="w-full bg-white p-4 rounded-xl shadow-sm border border-slate-200 box-border">
    <div className="flex items-center justify-between mb-2">
      <h2 className="text-base font-bold text-slate-800">{title}</h2>
      <span className="text-[10px] bg-slate-200 text-slate-600 font-bold px-2 py-0.5 rounded-full">準備中</span>
    </div>
    <p className="text-xs text-slate-500 leading-relaxed">{description}</p>
    {children}
  </div>
);

const NAV_TABS = [
  { id: 'call', label: '呼出・欠勤', color: 'text-red-600', path: 'M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9' },
  { id: 'shift', label: 'シフト・給与', color: 'text-indigo-600', path: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z' },
  { id: 'likes', label: 'いいね', color: 'text-rose-600', path: 'M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z' },
  { id: 'skills', label: 'スキル/分布', color: 'text-amber-600', path: 'M9 12l2 2 4-4M7.835 4.697a3.42 3.42 0 001.946-.806 3.42 3.42 0 014.438 0 3.42 3.42 0 001.946.806 3.42 3.42 0 013.138 3.138 3.42 3.42 0 00.806 1.946 3.42 3.42 0 010 4.438 3.42 3.42 0 00-.806 1.946 3.42 3.42 0 01-3.138 3.138 3.42 3.42 0 00-1.946.806 3.42 3.42 0 01-4.438 0 3.42 3.42 0 00-1.946-.806 3.42 3.42 0 01-3.138-3.138 3.42 3.42 0 00-.806-1.946 3.42 3.42 0 010-4.438 3.42 3.42 0 00.806-1.946 3.42 3.42 0 013.138-3.138z' },
];

// ★ いいね送信フォーム（カテゴリをプルダウン選択 ➔ コメント一覧からタップ選択）
const FastLikeForm: React.FC<FastLikeFormProps> = ({ sentCount, weeklyLikeLimit, targetList, sentToIds, messageGroups, onSend }) => {
  const [selectedTarget, setSelectedTarget] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<string>(messageGroups[0]?.label || '');
  const [selectedMessage, setSelectedMessage] = useState<string>('');

  // 同じ相手には週1回まで：今週送信済みの相手は選択不可
  const availableTargets = targetList.filter(t => !sentToIds.includes(t.id));
  const effectiveTarget = availableTargets.some(t => t.id === selectedTarget) ? selectedTarget : (availableTargets[0]?.id || '');
  const activeGroup = messageGroups.find(g => g.label === selectedCategory) || messageGroups[0];

  const handleCategoryChange = (newCat: string) => {
    setSelectedCategory(newCat);
    setSelectedMessage('');
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!effectiveTarget) {
      alert('送信相手を選択してください。');
      return;
    }
    if (!selectedMessage) {
      alert('下のコメント一覧からメッセージをタップして選択してください。');
      return;
    }
    onSend(effectiveTarget, selectedMessage);
    setSelectedMessage('');
  };

  if (sentCount >= weeklyLikeLimit) {
    return (
      <div className="bg-amber-50 text-amber-700 p-3 rounded-lg text-xs font-medium">
        今週の送信上限数（{weeklyLikeLimit}件）に達しました。来週の月曜日からまた送信できます。
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3.5 w-full">
      <div>
        <label className="text-xs font-bold text-slate-600 block mb-1">1. 送信相手（自センターメンバー）</label>
        {availableTargets.length === 0 && (
          <div className="bg-amber-50 text-amber-700 p-2 rounded-lg text-[11px] font-medium mb-1.5">
            今週送れる相手はいません（全員に送信済みです）。
          </div>
        )}
        <select
          value={effectiveTarget}
          onChange={(e) => setSelectedTarget(e.target.value)}
          className="w-full bg-slate-50 border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-800 focus:border-indigo-500 focus:bg-white"
        >
          {targetList.map((s) => {
            const alreadySent = sentToIds.includes(s.id);
            return (
              <option key={s.id} value={s.id} disabled={alreadySent}>
                {s.name}{alreadySent ? '（今週送信済み）' : ''}
              </option>
            );
          })}
        </select>
        <p className="text-[10px] text-slate-400 mt-1">※ 1週間（月〜日）に{weeklyLikeLimit}件まで。同じ方へは週1回まで送れます</p>
      </div>

      <div>
        <label className="text-xs font-bold text-slate-600 block mb-1">2. メッセージのカテゴリを選択</label>
        <select
          value={activeGroup?.label || ''}
          onChange={(e) => handleCategoryChange(e.target.value)}
          className="w-full bg-rose-50/60 border border-rose-300 rounded-lg p-2.5 text-sm font-bold text-rose-900 focus:border-rose-500 focus:bg-white"
        >
          {messageGroups.map((group) => (
            <option key={group.label} value={group.label}>
              【{group.label}】（{group.options.length}件）
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="text-xs font-bold text-slate-600 block mb-1.5">3. 感謝のコメントをタップして選択</label>
        <div className="space-y-1.5">
          {activeGroup?.options.map((opt, idx) => {
            const isSelected = selectedMessage === opt;
            return (
              <button
                type="button"
                key={idx}
                onClick={() => setSelectedMessage(opt)}
                className={`w-full text-left p-3 rounded-xl border text-xs transition-all flex items-center justify-between ${
                  isSelected
                    ? 'bg-rose-50 border-rose-500 text-rose-950 font-bold ring-1 ring-rose-500 shadow-xs'
                    : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700'
                }`}
              >
                <span className="leading-snug pr-2">{opt}</span>
                <span
                  className={`shrink-0 w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${
                    isSelected ? 'bg-rose-500 text-white' : 'bg-white border border-slate-300 text-transparent'
                  }`}
                >
                  ✓
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="submit"
        disabled={!selectedMessage}
        className={`w-full font-bold py-3 rounded-xl text-sm shadow transition-all ${
          selectedMessage
            ? 'bg-rose-500 hover:bg-rose-600 text-white active:scale-95'
            : 'bg-slate-200 text-slate-400 cursor-not-allowed'
        }`}
      >
        {selectedMessage ? 'この内容で感謝カードを直接送る（いいね +1）' : 'コメントをタップして選択してください'}
      </button>
    </form>
  );
};

// ==========================================
// 4. アプリケーション本体
// ==========================================
export default function App() {
  const [isLoggedIn, setIsLoggedIn] = useState<boolean>(false);
  const [loginId, setLoginId] = useState<string>('');
  const [loginPassword, setLoginPassword] = useState<string>('');
  const [loginError, setLoginError] = useState<string>('');
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);

  const [currentUser, setCurrentUser] = useState<UserProfile>(EMPTY_USER);
  const [staffList, setStaffList] = useState<PersonItem[]>([]);
  const [likeTargetList, setLikeTargetList] = useState<PersonItem[]>([]);
  const [messageGroups, setMessageGroups] = useState<MessageGroup[]>([]);
  const [confirmedShifts, setConfirmedShifts] = useState<ConfirmedShiftItem[]>([]);

  const [currentTab, setCurrentTab] = useState<string>('shift');
  const [callSubTab, setCallSubTab] = useState<CallSubTab>('call');
  const [shiftSubTab, setShiftSubTab] = useState<ShiftSubTab>('submit');
  const [centerTab, setCenterTab] = useState<CenterTab>('shift');
  const [superAdminTab, setSuperAdminTab] = useState<SuperAdminTab>('overview');
  const [syncStatus, setSyncStatus] = useState<string | null>(null);

  const [isMoneyVisible, setIsMoneyVisible] = useState<boolean>(false);

  // 社員呼び出し関連
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
  const [callTargetStaff, setCallTargetStaff] = useState<string>('all');

  // 当日欠勤・遅刻連絡関連（「早退」削除・自由記入のみ・遅刻時は到着時刻あり）
  const [absenceDate, setAbsenceDate] = useState<string>(() => getTodayKey());
  const [absenceType, setAbsenceType] = useState<AbsenceType>('当日欠勤');
  const [arrivalTime, setArrivalTime] = useState<string>('10:00');
  const [absenceReasonText, setAbsenceReasonText] = useState<string>('');
  const [absenceReports, setAbsenceReports] = useState<AbsenceReport[]>([]);

  // いいね（サンクスカード）関連
  const [sentCount, setSentCount] = useState<number>(0);
  const [likeSentTo, setLikeSentTo] = useState<string[]>([]);              // 今週送信済みの相手
  const [likeTotals, setLikeTotals] = useState<{ received: number; sent: number }>({ received: 0, sent: 0 });
  const [olderLikes, setOlderLikes] = useState<LikeMessage[]>([]);          // 「もっと見る」で取得した過去分
  const [likeCursor, setLikeCursor] = useState<string>('');               // 「もっと見る」の続きの位置（保管ファイルまで遡る）
  const [likeHasMore, setLikeHasMore] = useState<boolean>(false);
  const [allMessages, setAllMessages] = useState<LikeMessage[]>([]);

  // ★ 希望シフト入力関連（当月・翌月の2ヶ月管理：今日の日付から自動生成）
  const shiftMonthConfigs = useMemo(() => buildShiftMonthConfigs(new Date()), []);
  const shiftMonthKeys = Object.keys(shiftMonthConfigs);
  const defaultShiftMonth = shiftMonthKeys[1] || shiftMonthKeys[0];
  const [shiftViewMonth, setShiftViewMonth] = useState<string>(defaultShiftMonth);
  const [shiftDates, setShiftDates] = useState<Record<string, number[]>>({});
  const [shiftSubmittedMonths, setShiftSubmittedMonths] = useState<Record<string, boolean>>({});
  const [selectedDateKey, setSelectedDateKey] = useState<string | null>(null);
  const [tempHours, setTempHours] = useState<number[]>([]);
  const HOURS: number[] = [9, 10, 11, 12, 13, 14, 15, 16];

  // 通信中の二重送信防止（'shift' | 'absence' | 'call' | 'like' | 'password' | null）
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // 勤務実績の月度選択
  // 勤務実績（MC事務時管のCSVから毎日11時台に自動取込。パートのみ）
  const [workMonths, setWorkMonths] = useState<MonthData[]>([]);
  const [workUpdatedAt, setWorkUpdatedAt] = useState<string>('');
  const [selectedMonth, setSelectedMonth] = useState<string>('');

  // ==========================================
  // 認証トークン（メモリ上のみで保持。ブラウザの保存領域には残さない）
  // ==========================================
  const tokenRef = useRef<string | null>(null);
  // 報告用の簡単ログイン（デモ用アカウント）でログイン中は true
  const [isDemo, setIsDemo] = useState<boolean>(false);
  const initialPwRef = useRef<string>('');
  const apiQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const sessionExpiredRef = useRef<(message: string) => void>(() => {});
  const lastActivityRef = useRef<number>(Date.now());

  // 待機表示（null=非表示 / processing=処理中 / crowded=混雑のため順番待ち）
  const [waitState, setWaitState] = useState<'processing' | 'crowded' | null>(null);

  // パスワード変更画面（required=初回・再発行後の必須変更 / voluntary=任意の変更）
  const [pwChangeMode, setPwChangeMode] = useState<'required' | 'voluntary' | null>(null);
  const [pwCurrent, setPwCurrent] = useState<string>('');
  const [pwNew, setPwNew] = useState<string>('');
  const [pwConfirm, setPwConfirm] = useState<string>('');
  const [pwError, setPwError] = useState<string>('');

  // Cloudflare Turnstile（ボット判定）
  const [turnstileToken, setTurnstileToken] = useState<string>('');
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  // ==========================================
  // API 共通通信（順番待ち・自動再試行つき）
  //   ・同じ端末からの送信は1件ずつ順番に処理（キュー）
  //   ・サーバーが混雑（BUSY）・一時的な通信エラーの場合は、画面に「処理中」を表示したまま自動で再試行
  //   ・1回の送信には同じ requestId を付けるため、再試行してもサーバー側で二重登録されない
  // ==========================================
  const callApi = (action: string, payload: Record<string, unknown> = {}): Promise<ApiResponse> => {
    const run = async (): Promise<ApiResponse> => {
      const requestId = generateRequestId();
      const startedAt = Date.now();
      let attempt = 0;
      setWaitState('processing');
      const crowdedTimer = window.setTimeout(() => setWaitState('crowded'), CROWDED_NOTICE_MS);
      try {
        while (true) {
          attempt++;
          let res: ApiResponse = null;
          let retryable = false;
          try {
            const r = await fetch(API_ENDPOINT, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...payload, action, requestId, token: tokenRef.current }),
            });
            if (r.status === 429 || r.status >= 500) {
              retryable = true;
            } else {
              res = (await r.json()) as ApiResponse;
            }
          } catch (err) {
            retryable = true;
          }
          if (res && (res.code === 'BUSY' || res.retryable === true)) retryable = true;

          if (!retryable) {
            if (res && res.code === 'AUTH') {
              sessionExpiredRef.current(res.message || 'ログインの有効期限が切れました。再度ログインしてください。');
            }
            return res;
          }
          if (Date.now() - startedAt > API_MAX_WAIT_MS) {
            return {
              success: false,
              code: 'TIMEOUT',
              message: '混み合っているか通信が不安定なため、処理できませんでした。時間をおいて再度お試しください。',
            };
          }
          const delay = Math.min(6000, 700 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 600);
          await sleep(delay);
        }
      } finally {
        window.clearTimeout(crowdedTimer);
        setWaitState(null);
      }
    };
    const p = apiQueueRef.current.then(run, run);
    apiQueueRef.current = p.catch(() => undefined);
    return p;
  };

  // ログイン後の初期データを画面に反映
  const applyInitialData = (res: NonNullable<ApiResponse>) => {
    const user = res.user as UserProfile;
    setCurrentUser(user);
    setSentCount(typeof res.likeSentCount === 'number' ? res.likeSentCount : 0);
    setStaffList(Array.isArray(res.staffList) ? res.staffList : []);
    setLikeTargetList(Array.isArray(res.likeTargets) ? res.likeTargets.filter((t: PersonItem) => t.id !== user.id) : []);
    setMessageGroups(Array.isArray(res.messageGroups) ? res.messageGroups : []);
    setConfirmedShifts(Array.isArray(res.confirmedShifts) ? res.confirmedShifts : []);
    setAllMessages(Array.isArray(res.allMessages) ? res.allMessages : []);
    setAbsenceReports(Array.isArray(res.absenceReports) ? res.absenceReports : []);
    setLikeSentTo(Array.isArray(res.likeSentToThisWeek) ? res.likeSentToThisWeek.map(String) : []);
    setLikeTotals(res.likeTotals && typeof res.likeTotals.received === 'number' ? res.likeTotals : { received: 0, sent: 0 });
    setOlderLikes([]);
    setLikeCursor(typeof res.likeHistoryCursor === 'string' ? res.likeHistoryCursor : '');
    setLikeHasMore(typeof res.likeHistoryCursor === 'string' && res.likeHistoryCursor !== '');
    const wh = res.workHistory;
    const months: MonthData[] = wh && Array.isArray(wh.months) ? wh.months : [];
    setWorkMonths(months);
    setWorkUpdatedAt(wh && typeof wh.updatedAt === 'string' ? wh.updatedAt : '');
    setSelectedMonth(months.length > 0 ? months[0].key : '');
  };

  // ==========================================
  // セッション状態のリセット（共用端末で前の利用者の情報が残らないようにする）
  // ==========================================
  const resetSessionState = () => {
    tokenRef.current = null;
    setIsDemo(false);
    initialPwRef.current = '';
    setCurrentUser(EMPTY_USER);
    setStaffList([]);
    setLikeTargetList([]);
    setMessageGroups([]);
    setConfirmedShifts([]);
    setAllMessages([]);
    setAbsenceReports([]);
    setSentCount(0);
    setLikeSentTo([]);
    setLikeTotals({ received: 0, sent: 0 });
    setOlderLikes([]);
    setLikeCursor('');
    setLikeHasMore(false);
    setShiftDates({});
    setShiftSubmittedMonths({});
    setShiftViewMonth(defaultShiftMonth);
    setSelectedDateKey(null);
    setTempHours([]);
    setSelectedMonth('');
    setWorkMonths([]);
    setWorkUpdatedAt('');
    setActiveCall(null);
    setCallTargetStaff('all');
    setAbsenceDate(getTodayKey());
    setAbsenceType('当日欠勤');
    setArrivalTime('10:00');
    setAbsenceReasonText('');
    setIsMoneyVisible(false);
    setSyncStatus(null);
    setBusyAction(null);
    setCurrentTab('shift');
    setCallSubTab('call');
    setShiftSubTab('submit');
    setCenterTab('shift');
    setSuperAdminTab('overview');
    setPwChangeMode(null);
    setPwCurrent('');
    setPwNew('');
    setPwConfirm('');
    setPwError('');
  };

  // ==========================================
  // Cloudflare Turnstile（ログイン画面のボット判定）
  // ==========================================
  const resetTurnstile = () => {
    if (window.turnstile && turnstileWidgetIdRef.current) {
      window.turnstile.reset(turnstileWidgetIdRef.current);
    }
    setTurnstileToken('');
  };

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY || isLoggedIn || pwChangeMode) return;
    let cancelled = false;
    const render = () => {
      if (cancelled || !window.turnstile || !turnstileContainerRef.current || turnstileWidgetIdRef.current) return;
      turnstileWidgetIdRef.current = window.turnstile.render(turnstileContainerRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        language: 'ja',
        callback: (t: string) => setTurnstileToken(t),
        'expired-callback': () => setTurnstileToken(''),
        'error-callback': () => setTurnstileToken(''),
      });
    };
    let script: HTMLScriptElement | null = null;
    if (window.turnstile) {
      render();
    } else {
      script = document.getElementById('cf-turnstile-script') as HTMLScriptElement | null;
      if (!script) {
        script = document.createElement('script');
        script.id = 'cf-turnstile-script';
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        document.head.appendChild(script);
      }
      script.addEventListener('load', render);
    }
    return () => {
      cancelled = true;
      if (script) script.removeEventListener('load', render);
      if (window.turnstile && turnstileWidgetIdRef.current) window.turnstile.remove(turnstileWidgetIdRef.current);
      turnstileWidgetIdRef.current = null;
      setTurnstileToken('');
    };
  }, [isLoggedIn, pwChangeMode]);

  // ==========================================
  // ログイン処理
  // ==========================================
  const executeLogin = async (rawId: string, rawPw: string) => {
    setLoginError('');
    const id = rawId.trim();
    const pw = rawPw.trim();

    if (id === '' || pw === '') {
      setLoginError('社員番号とパスワードを入力してください。');
      return;
    }
    if (TURNSTILE_SITE_KEY && !turnstileToken) {
      setLoginError('「人間であることの確認」が完了するまでお待ちください。');
      return;
    }

    const tsToken = turnstileToken;
    setIsLoggingIn(true);
    resetSessionState();

    const res = await callApi('login', { id, password: pw, turnstileToken: tsToken });
    setIsLoggingIn(false);
    resetTurnstile();

    if (res && res.success && typeof res.token === 'string' && res.user) {
      tokenRef.current = res.token;
      setLoginPassword('');
      lastActivityRef.current = Date.now();
      if (res.mustChangePassword) {
        initialPwRef.current = pw;
        setCurrentUser(res.user as UserProfile);
        setPwChangeMode('required');
        return;
      }
      applyInitialData(res);
      setIsLoggedIn(true);
      return;
    }
    setLoginError(res?.message || 'ログインできませんでした。通信環境を確認してください。');
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    await executeLogin(loginId, loginPassword);
  };

  // 報告用の簡単ログイン（スプレッドシートに登録されたデモ用アカウントでログイン）
  const handleDemoLogin = async (role: DemoRole) => {
    if (!ENABLE_DEMO_LOGIN || isLoggingIn) return;
    setLoginError('');
    setIsLoggingIn(true);
    resetSessionState();
    const res = await callApi('demoLogin', { role });
    setIsLoggingIn(false);
    if (res && res.success && typeof res.token === 'string' && res.user) {
      tokenRef.current = res.token;
      setLoginId('');
      setLoginPassword('');
      lastActivityRef.current = Date.now();
      applyInitialData(res);
      setIsDemo(true);
      setIsLoggedIn(true);
      return;
    }
    setLoginError(res?.message || '簡単ログインできませんでした。通信環境を確認してください。');
  };

  const handleLogout = () => {
    resetSessionState();
    setIsLoggedIn(false);
    setLoginId('');
    setLoginPassword('');
    setLoginError('');
  };

  // ログイン期限切れ・無操作時の自動ログアウト
  sessionExpiredRef.current = (message: string) => {
    handleLogout();
    setLoginError(message);
  };

  useEffect(() => {
    if (!isLoggedIn && !pwChangeMode) return;
    const markActive = () => {
      lastActivityRef.current = Date.now();
    };
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'touchstart'];
    events.forEach((ev) => window.addEventListener(ev, markActive, { passive: true }));
    const timer = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current > IDLE_LOGOUT_MINUTES * 60 * 1000) {
        sessionExpiredRef.current('一定時間操作がなかったため、自動でログアウトしました。');
      }
    }, 30000);
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, markActive));
      window.clearInterval(timer);
    };
  }, [isLoggedIn, pwChangeMode]);

  // ==========================================
  // パスワード変更
  // ==========================================
  const openVoluntaryPasswordChange = () => {
    setPwCurrent('');
    setPwNew('');
    setPwConfirm('');
    setPwError('');
    setPwChangeMode('voluntary');
  };

  const handlePasswordChange = async (e: FormEvent) => {
    e.preventDefault();
    if (busyAction) return;
    setPwError('');
    const current = pwChangeMode === 'required' ? initialPwRef.current : pwCurrent.trim();
    if (!current) {
      setPwError('現在のパスワードを入力してください。');
      return;
    }
    if (pwNew !== pwConfirm) {
      setPwError('確認用のパスワードが一致しません。');
      return;
    }
    const policyError = checkPasswordPolicy(pwNew, currentUser.id);
    if (policyError) {
      setPwError(policyError);
      return;
    }
    if (pwNew === current) {
      setPwError('現在と異なるパスワードを設定してください。');
      return;
    }

    setBusyAction('password');
    const res = await callApi('changePassword', { currentPassword: current, newPassword: pwNew });
    setBusyAction(null);
    if (res?.code === 'AUTH') return;

    if (res && res.success && typeof res.token === 'string') {
      const wasRequired = pwChangeMode === 'required';
      tokenRef.current = res.token;
      initialPwRef.current = '';
      applyInitialData(res);
      setPwChangeMode(null);
      setPwCurrent('');
      setPwNew('');
      setPwConfirm('');
      lastActivityRef.current = Date.now();
      setIsLoggedIn(true);
      alert(wasRequired ? '新しいパスワードを設定しました。' : 'パスワードを変更しました。');
      return;
    }
    setPwError(res?.message || 'パスワードを変更できませんでした。');
  };

  // ==========================================
  // カレンダー生成（当月・翌月の実曜日に対応）
  // ==========================================
  const activeMonthConfig = shiftMonthConfigs[shiftViewMonth] || shiftMonthConfigs[defaultShiftMonth];
  const todayKey = getTodayKey();

  const calendarCells = useMemo(() => {
    const { year, month } = activeMonthConfig;
    const firstDayOfWeek = new Date(year, month - 1, 1).getDay(); // 0:日 〜 6:土
    const daysInMonth = new Date(year, month, 0).getDate();

    const cells: Array<{
      dateKey: string | null;
      dayNum: number | null;
      isSunday: boolean;
      isPast: boolean;
    }> = [];

    for (let i = 0; i < firstDayOfWeek; i++) {
      cells.push({ dateKey: null, dayNum: null, isSunday: i === 0, isPast: false });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dateKey = `${year}-${pad2(month)}-${pad2(d)}`;
      const dow = new Date(year, month - 1, d).getDay();
      cells.push({ dateKey, dayNum: d, isSunday: dow === 0, isPast: dateKey < todayKey });
    }
    return cells;
  }, [activeMonthConfig, todayKey]);

  // 選択中の表示月における希望日数・希望時間集計
  const { monthPlannedHours, monthPlannedDays } = useMemo(() => {
    let hours = 0;
    let days = 0;
    Object.entries(shiftDates).forEach(([dateKey, list]) => {
      if (dateKey.startsWith(shiftViewMonth) && Array.isArray(list) && list.length > 0) {
        hours += list.length;
        days += 1;
      }
    });
    return { monthPlannedHours: hours, monthPlannedDays: days };
  }, [shiftDates, shiftViewMonth]);

  // ==========================================
  // 勤務実績の計算ロジック
  // ==========================================
  const currentMonthData = useMemo<MonthData>(() => {
    return workMonths.find(m => m.key === selectedMonth) || workMonths[0] || { key: '', monthLabel: '', records: [] };
  }, [workMonths, selectedMonth]);

  const monthlyWorkDays = useMemo(() => {
    return currentMonthData.records.filter(r => r.minutes > 0).length;
  }, [currentMonthData]);

  const monthlyTotalMinutes = useMemo(() => {
    return currentMonthData.records.reduce((acc, r) => acc + r.minutes, 0);
  }, [currentMonthData]);

  // 日別に切り捨てた金額の合計（日別明細の合計と一致させる）
  const monthlySalary = useMemo(() => {
    return currentMonthData.records.reduce((acc, r) => acc + calculateMinuteSalary(r.minutes, currentUser.hourlyWage), 0);
  }, [currentMonthData, currentUser.hourlyWage]);

  // 表示中の月と同じ年（1月〜）の累計
  const cumulativeStats = useMemo(() => {
    const year = (currentMonthData.key || '').slice(0, 4);
    let totalMins = 0;
    let totalPay = 0;
    workMonths.filter(m => year && m.key.startsWith(year)).forEach(month => {
      month.records.forEach(r => {
        totalMins += r.minutes;
        totalPay += calculateMinuteSalary(r.minutes, currentUser.hourlyWage);
      });
    });
    return { year, totalMinutes: totalMins, totalSalary: totalPay };
  }, [workMonths, currentMonthData, currentUser.hourlyWage]);

  const receivedLikes = useMemo(() => {
    const recent = allMessages.filter(m => String(m.toId) === String(currentUser.id));
    const seen = new Set(recent.map(m => m.id));
    return recent.concat(olderLikes.filter(m => !seen.has(m.id)));
  }, [allMessages, olderLikes, currentUser]);

  // 「もっと見る」：過去に届いた感謝カードを追加で読み込む
  const handleLoadOlderLikes = async () => {
    if (busyAction || !likeHasMore) return;
    setBusyAction('likeHistory');
    const res = await callApi('getLikeHistory', { cursor: likeCursor });
    setBusyAction(null);
    if (res?.code === 'AUTH') return;
    if (res && res.success) {
      const items: LikeMessage[] = Array.isArray(res.items) ? res.items : [];
      setOlderLikes(prev => prev.concat(items));
      setLikeCursor(typeof res.nextCursor === 'string' ? res.nextCursor : '');
      setLikeHasMore(res.hasMore === true && typeof res.nextCursor === 'string' && res.nextCursor !== '');
    } else {
      alert(`過去の感謝カードを読み込めませんでした。${res?.message ? `\n（${res.message}）` : ''}`);
    }
  };

  const displayMoney = (amount: number) => isMoneyVisible ? `¥${amount.toLocaleString()}` : '¥***,***';

  // ==========================================
  // アクションハンドラ（スプレッドシート同期付き）
  // ==========================================
  const handleShiftSubmit = async () => {
    if (busyAction) return;
    if (activeMonthConfig.isClosed) {
      alert(`${activeMonthConfig.label}は提出締切を過ぎているため提出できません。`);
      return;
    }
    const { year, month } = activeMonthConfig;
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthShiftDates: Record<string, number[]> = {};
    let hasAnySelectedDay = false;

    for (let d = 1; d <= daysInMonth; d++) {
      const dKey = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const hoursList = Array.isArray(shiftDates[dKey]) ? [...shiftDates[dKey]] : [];
      if (hoursList.length > 0) {
        hasAnySelectedDay = true;
      }
      monthShiftDates[dKey] = hoursList;
    }

    if (!hasAnySelectedDay && !shiftSubmittedMonths[shiftViewMonth]) {
      alert('提出する希望日を選択してください。');
      return;
    }

    setBusyAction('shift');
    setSyncStatus('スプレッドシート集計表へ保存中...');

    const res = await callApi('submitShift', { targetMonth: shiftViewMonth, shiftDates: monthShiftDates });
    setBusyAction(null);
    if (res?.code === 'AUTH') return;
    if (res && res.success) {
      setShiftSubmittedMonths(prev => ({ ...prev, [shiftViewMonth]: true }));
      setSyncStatus('✓ 提出完了（集計表には数分以内に反映されます）');
      setTimeout(() => setSyncStatus(null), 3500);
      alert(`${activeMonthConfig.label}（合計 ${monthPlannedDays}日・${monthPlannedHours}時間）の希望シフトを提出しました。`);
    } else {
      setSyncStatus('⚠ 提出に失敗しました（未保存）');
      setTimeout(() => setSyncStatus(null), 5000);
      alert(`希望シフトを提出できませんでした。入力内容は画面に残っています。${res?.message ? `\n（${res.message}）` : ''}`);
    }
  };

  const handleCallStaff = async (reason: CallReason) => {
    if (busyAction) return;
    const targetName = callTargetStaff === 'all'
      ? `${currentUser.center}センター 社員全員`
      : (staffList.find(s => s.id === callTargetStaff)?.name || '社員');
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    setBusyAction('call');
    setSyncStatus('呼び出しを送信中...');
    const res = await callApi('callStaff', { reasonId: reason.id, targetStaffId: callTargetStaff });
    setBusyAction(null);
    setSyncStatus(null);
    if (res?.code === 'AUTH') return;

    if (!res || !res.success) {
      alert(`呼び出しを送信できませんでした。近くの社員に直接声をかけるか、電話で連絡してください。${res?.message ? `\n（${res.message}）` : ''}`);
      return;
    }

    setActiveCall({
      id: Date.now(),
      targetName,
      reasonLabel: reason.label,
      priority: reason.priority,
      color: reason.color,
      calledAt: timeStr,
      callId: typeof res.callId === 'string' ? res.callId : undefined,
    });

    // notified: true=通知成功 / false=通知失敗 / null=通知先未設定（記録のみ）
    if (res.notified === false) {
      alert('呼び出しは記録されましたが、社員へのチャット通知に失敗しました。近くの社員に直接声をかけてください。');
    } else if (res.notified === null) {
      setSyncStatus('呼び出しを記録しました（チャット通知は停止中）');
      setTimeout(() => setSyncStatus(null), 3500);
    }
  };

  const handleClearCall = async (isResolved: boolean) => {
    if (busyAction) return;
    const call = activeCall;
    if (call?.callId) {
      setBusyAction('call');
      const res = await callApi('resolveCall', {
        callId: call.callId,
        status: isResolved ? '対応済' : '取消',
      });
      setBusyAction(null);
      if (res?.code === 'AUTH') return;
      if (!res || !res.success) {
        alert(`解除をサーバーに記録できませんでした。時間をおいて再度お試しください。${res?.message ? `\n（${res.message}）` : ''}`);
        return;
      }
    }
    setActiveCall(null);
    alert(isResolved ? '社員の対応が完了し、解除されました。' : '呼び出しを取り消しました。');
  };

  const handleAbsenceSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busyAction) return;
    const trimmedReason = absenceReasonText.trim();
    if (!trimmedReason) {
      alert('理由を入力してください。');
      return;
    }
    if (absenceType === '遅刻' && !arrivalTime) {
      alert('到着予定時刻を入力してください。');
      return;
    }

    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const newReport: AbsenceReport = {
      id: Date.now(),
      center: currentUser.center,
      userId: currentUser.id,
      userName: currentUser.name,
      targetDate: absenceDate,
      type: absenceType,
      arrivalTime: absenceType === '遅刻' ? arrivalTime : undefined,
      reason: trimmedReason,
      reportedAt: timeStr,
    };

    setBusyAction('absence');
    setSyncStatus('欠勤・遅刻連絡を送信中...');
    const res = await callApi('reportAbsence', {
      targetDate: absenceDate,
      type: absenceType,
      arrivalTime: absenceType === '遅刻' ? arrivalTime : '',
      reason: trimmedReason,
    });
    setBusyAction(null);
    if (res?.code === 'AUTH') return;

    if (res && res.success) {
      setAbsenceReports(prev => [newReport, ...prev]);
      setAbsenceReasonText('');
      setSyncStatus('✓ センターへの連絡を記録しました');
      setTimeout(() => setSyncStatus(null), 3000);
      alert(`${absenceDate} の「${absenceType}」連絡を${currentUser.center}センターへ送信しました。`);
    } else {
      setSyncStatus('⚠ 連絡の送信に失敗しました');
      setTimeout(() => setSyncStatus(null), 5000);
      alert(`連絡を送信できませんでした。お手数ですが、電話などでセンターへ直接連絡してください。${res?.message ? `\n（${res.message}）` : ''}`);
    }
  };

  const handleSendLike = async (targetId: string, message: string) => {
    if (busyAction) return;
    if (sentCount >= currentUser.weeklyLikeLimit) {
      alert(`今週の送信上限（${currentUser.weeklyLikeLimit}件）に達しています。来週の月曜日からまた送信できます。`);
      return;
    }
    if (targetId === currentUser.id) {
      alert('自分自身には送信できません。');
      return;
    }
    const targetObj = likeTargetList.find(s => s.id === targetId);
    if (!targetObj) return;

    const now = new Date();
    const sentAt = `${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const newMessage: LikeMessage = {
      id: Date.now(),
      center: currentUser.center,
      fromId: currentUser.id,
      fromName: currentUser.name,
      toId: targetObj.id,
      toName: targetObj.name,
      text: message,
      sentAt,
    };

    setBusyAction('like');
    const res = await callApi('sendLike', { toId: targetObj.id, text: message });
    setBusyAction(null);
    if (res?.code === 'AUTH') return;

    if (res && res.success) {
      setAllMessages(prev => [newMessage, ...prev]);
      setSentCount(prev => (typeof res.sentCount === 'number' ? res.sentCount : prev + 1));
      setLikeSentTo(prev => (prev.includes(targetObj.id) ? prev : [...prev, targetObj.id]));
      setLikeTotals(prev => ({ ...prev, sent: prev.sent + 1 }));
      alert(`${targetObj.name} さんへサンクスカードを直接送信しました！`);
    } else {
      if (res && typeof res.sentCount === 'number') setSentCount(res.sentCount);
      if (res?.code === 'ALREADY_SENT') setLikeSentTo(prev => (prev.includes(targetObj.id) ? prev : [...prev, targetObj.id]));
      alert(`サンクスカードを送信できませんでした。${res?.message ? `\n（${res.message}）` : ''}`);
    }
  };

  const openShiftModal = (dateKey: string, isSunday: boolean) => {
    if (activeMonthConfig.isClosed || isSunday || dateKey < todayKey) return;
    setSelectedDateKey(dateKey);
    setTempHours(shiftDates[dateKey] ? [...shiftDates[dateKey]] : []);
  };
  const toggleHour = (h: number) => {
    setTempHours(prev => prev.includes(h) ? prev.filter(x => x !== h) : [...prev, h].sort((a, b) => a - b));
  };
  const saveHours = () => {
    if (selectedDateKey !== null) {
      const nextHours = Array.isArray(tempHours) ? [...tempHours] : [];
      setShiftDates(prev => ({
        ...prev,
        [selectedDateKey]: nextHours,
      }));
    }
    setSelectedDateKey(null);
  };

  const formatModalDateTitle = (dateKey: string) => {
    const parts = dateKey.split('-');
    if (parts.length !== 3) return dateKey;
    return `${Number(parts[1])}月${Number(parts[2])}日`;
  };

  const myCenterAbsenceReports = absenceReports.filter(a => a.center === currentUser.center);

  // ==========================================
  // レンダリング
  // ==========================================
  return (
    <div className="flex flex-col h-screen w-full max-w-md mx-auto bg-slate-100 select-none overflow-hidden text-slate-800 relative">

      {/* ==========================================
          通信中・混雑時の待機表示（裏で順番に処理し、終わり次第自動で閉じる）
         ========================================== */}
      {waitState && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/30 backdrop-blur-[1px]" aria-live="polite">
          <div className="bg-white rounded-2xl shadow-xl px-6 py-5 mx-6 max-w-xs w-full text-center">
            <div className="mx-auto mb-3 h-9 w-9 rounded-full border-4 border-indigo-200 border-t-indigo-600 animate-spin" />
            <p className="text-sm font-bold text-slate-800">
              {waitState === 'crowded' ? 'ただいま混み合っています' : '処理中です'}
            </p>
            <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
              {waitState === 'crowded'
                ? '順番に処理していますので、画面を閉じずにそのままお待ちください。'
                : '少々お待ちください。'}
            </p>
          </div>
        </div>
      )}

      {/* ==========================================
          パスワード変更画面（初回・再発行後は必須）
         ========================================== */}
      {pwChangeMode && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900">
          <div className="bg-white w-full max-w-md p-6 rounded-2xl shadow-xl border border-slate-200">
            <div className="text-center mb-5">
              <h1 className="text-lg font-black text-slate-800">
                {pwChangeMode === 'required' ? '新しいパスワードの設定' : 'パスワードの変更'}
              </h1>
              <p className="text-xs text-slate-500 mt-1">
                {pwChangeMode === 'required'
                  ? `${currentUser.name} さん、初回ログインのため新しいパスワードを設定してください。`
                  : '現在のパスワードと新しいパスワードを入力してください。'}
              </p>
            </div>
            <form onSubmit={handlePasswordChange} className="space-y-3.5">
              {pwChangeMode === 'voluntary' && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">現在のパスワード</label>
                  <input
                    type="password"
                    value={pwCurrent}
                    onChange={(e) => setPwCurrent(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-sm focus:border-indigo-500 focus:bg-white"
                    autoComplete="current-password"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">新しいパスワード</label>
                <input
                  type="password"
                  value={pwNew}
                  onChange={(e) => setPwNew(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-sm focus:border-indigo-500 focus:bg-white"
                  autoComplete="new-password"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">新しいパスワード（確認）</label>
                <input
                  type="password"
                  value={pwConfirm}
                  onChange={(e) => setPwConfirm(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-sm focus:border-indigo-500 focus:bg-white"
                  autoComplete="new-password"
                />
              </div>
              <p className="text-[10px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-2 leading-relaxed">
                ・8文字以上（英字と数字を両方含める）<br />
                ・社員番号と同じものは使用できません
              </p>
              {pwError && (
                <div className="text-xs font-bold text-red-600 bg-red-50 p-2.5 rounded-lg border border-red-200 text-center">
                  {pwError}
                </div>
              )}
              <button
                type="submit"
                disabled={busyAction !== null}
                className="w-full bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white font-bold py-3 rounded-xl text-sm shadow-md"
              >
                {pwChangeMode === 'required' ? '設定してはじめる' : '変更する'}
              </button>
              <button
                type="button"
                onClick={() => (pwChangeMode === 'required' ? handleLogout() : setPwChangeMode(null))}
                className="w-full border-2 border-slate-200 text-slate-600 py-2.5 rounded-xl text-sm font-bold"
              >
                {pwChangeMode === 'required' ? 'ログイン画面に戻る' : 'キャンセル'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ==========================================
          ログイン画面
         ========================================== */}
      {!isLoggedIn && !pwChangeMode && (
        <div className="flex-1 overflow-y-auto flex items-center justify-center p-4 bg-slate-900">
          <div className="bg-white w-full p-6 rounded-2xl shadow-xl border border-slate-200">
            <div className="text-center mb-6">
              <div className="inline-block bg-indigo-600 text-white text-[10px] font-bold px-2.5 py-0.5 rounded-full mb-2">
                LOGISTICS PORTAL
              </div>
              <h1 className="text-xl font-black text-slate-800 tracking-tight">シフト・スキル統合管理</h1>
              <p className="text-xs text-slate-500 mt-1">社員番号とパスワードでログインしてください</p>
            </div>

            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">社員番号（ID）</label>
                <input
                  type="text"
                  value={loginId}
                  onChange={(e) => setLoginId(e.target.value)}
                  placeholder="社員番号を入力"
                  inputMode="numeric"
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-sm focus:border-indigo-500 focus:bg-white transition-colors"
                  autoComplete="username"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">パスワード</label>
                <input
                  type="password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="パスワードを入力"
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-sm focus:border-indigo-500 focus:bg-white transition-colors"
                  autoComplete="current-password"
                />
              </div>

              {TURNSTILE_SITE_KEY && <div ref={turnstileContainerRef} className="flex justify-center" />}

              {loginError && (
                <div className="text-xs font-bold text-red-600 bg-red-50 p-2.5 rounded-lg border border-red-200 text-center">
                  {loginError}
                </div>
              )}

              <button
                type="submit"
                disabled={isLoggingIn}
                className="w-full bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white font-bold py-3 rounded-xl text-sm shadow-md transition-colors mt-2"
              >
                {isLoggingIn ? '認証中...' : 'ログイン'}
              </button>
            </form>

            {ENABLE_DEMO_LOGIN && (
              <div className="mt-6 pt-4 border-t border-slate-100">
                <p className="text-[10px] font-bold text-slate-500 mb-1 text-center">【報告用】簡単ログイン（デモ用アカウント）</p>
                <p className="text-[9px] text-slate-400 mb-2 text-center">架空の社員でログインします。操作はスプレッドシートに「デモ」センターとして記録されます。</p>
                <div className="grid grid-cols-3 gap-1.5">
                  {DEMO_ACCOUNTS.map((a) => (
                    <button
                      key={a.role}
                      type="button"
                      disabled={isLoggingIn}
                      onClick={() => handleDemoLogin(a.role)}
                      className="text-[10px] bg-slate-100 hover:bg-indigo-50 text-slate-700 font-bold py-2 px-1 rounded border border-slate-200"
                    >
                      {a.icon} {a.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <p className="mt-5 text-[10px] text-slate-400 text-center leading-relaxed">
              パスワードを忘れた場合は、センターの社員に再発行を依頼してください。<br />
              ログインは{IDLE_LOGOUT_MINUTES}分間操作がないと自動で終了します。
            </p>
          </div>
        </div>
      )}

      {/* ==========================================
          ログイン後画面
         ========================================== */}
      {isLoggedIn && (
        <>
          {isDemo && (
            <div className="bg-amber-400 text-amber-950 text-[10px] font-bold text-center px-2 py-1 shrink-0 w-full">
              デモ用アカウントで操作中：架空の社員です。操作は「デモ」センターとして記録されます
            </div>
          )}

          {/* 1時間単位選択モーダル */}
          {selectedDateKey !== null && (
            <div className="fixed inset-0 bg-slate-900/60 z-50 flex items-end sm:items-center justify-center sm:p-4 pb-0">
              <div className="bg-white w-full sm:max-w-sm rounded-t-2xl sm:rounded-xl p-5 shadow-2xl">
                <h3 className="font-bold text-lg mb-4 text-center text-slate-800">
                  {formatModalDateTitle(selectedDateKey)} の希望時間
                </h3>
                <div className="grid grid-cols-2 gap-2 mb-4 w-full">
                  {HOURS.map(h => {
                    const isSelected = tempHours.includes(h);
                    return (
                      <button key={h} onClick={() => toggleHour(h)} className={`py-2 rounded-lg text-xs font-bold border transition-colors ${isSelected ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm' : 'bg-slate-50 text-slate-600 border-slate-200'}`}>
                        {h}:00 - {h + 1}:00
                      </button>
                    );
                  })}
                </div>
                <div className="flex justify-between space-x-2 mb-5 w-full">
                  <button onClick={() => setTempHours([...HOURS])} className="flex-1 bg-slate-200 hover:bg-slate-300 text-slate-700 py-2 rounded-lg text-xs font-bold transition">フル一括 (8h)</button>
                  <button onClick={() => setTempHours([])} className="flex-1 bg-slate-100 text-slate-500 py-2 rounded-lg text-xs font-bold border border-slate-200">クリア (休み)</button>
                </div>
                <div className="flex space-x-2.5 w-full">
                  <button onClick={() => setSelectedDateKey(null)} className="flex-1 border-2 border-slate-200 text-slate-600 py-2.5 rounded-xl text-sm font-bold">キャンセル</button>
                  <button onClick={saveHours} className="flex-[2] bg-indigo-600 text-white py-2.5 rounded-xl text-sm font-bold shadow-md active:scale-95 transition-transform">決定 ({tempHours.length}時間)</button>
                </div>
              </div>
            </div>
          )}

          {/* ==========================================
              画面1：パート個人画面
             ========================================== */}
          {currentUser.role === 'staff' && (
            <>
              <header className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between shadow-md shrink-0 w-full">
                <div>
                  <div className="text-xs text-slate-400">{currentUser.center}センター（ID: {currentUser.id}）</div>
                  <div className="text-sm font-bold flex items-center">
                    {currentUser.name} さん
                    <button
                      onClick={() => setIsMoneyVisible(!isMoneyVisible)}
                      className="ml-2 flex items-center text-[11px] font-normal text-slate-300 hover:text-white transition-colors bg-slate-800 px-2 py-0.5 rounded-full"
                    >
                      時給 {displayMoney(currentUser.hourlyWage)}
                      {isMoneyVisible ? <IconEye /> : <IconEyeOff />}
                    </button>
                  </div>
                </div>
                <div className="flex flex-col items-end space-y-1">
                  <button
                    onClick={handleLogout}
                    className="text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-2.5 py-1 rounded-lg border border-slate-700"
                  >
                    ログアウト
                  </button>
                  <button
                    onClick={openVoluntaryPasswordChange}
                    className="text-[10px] text-slate-400 hover:text-white underline"
                  >
                    パスワード変更
                  </button>
                </div>
              </header>

              {syncStatus && (
                <div className="bg-indigo-600 text-white text-[11px] px-3 py-1 font-bold text-center transition-all animate-pulse">
                  {syncStatus}
                </div>
              )}

              {activeCall && (
                <div className="bg-red-600 text-white px-4 py-2.5 shadow-md shrink-0 w-full flex items-center justify-between animate-pulse">
                  <div className="text-xs font-bold flex items-center space-x-1.5 truncate">
                    <span role="img" aria-label="alert">🚨</span>
                    <span className="truncate">【呼出中】{activeCall.targetName} へ [{activeCall.priority}優先] {activeCall.reasonLabel}</span>
                  </div>
                  <span className="text-[10px] bg-black/30 px-2 py-0.5 rounded shrink-0 ml-2 font-mono">{activeCall.calledAt}発信</span>
                </div>
              )}

              <main className="flex-1 overflow-y-auto px-4 py-4 pb-24 w-full box-border">
                {/* タブ1：社員呼出 ＆ 当日欠勤・遅刻連絡 */}
                {currentTab === 'call' && (
                  <div className="w-full space-y-3">
                    <div className="flex bg-slate-200 p-1 rounded-xl w-full box-border">
                      <button
                        onClick={() => setCallSubTab('call')}
                        className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${callSubTab === 'call' ? 'bg-white text-red-600 shadow-sm' : 'text-slate-600'}`}
                      >
                        現場での社員呼出
                      </button>
                      <button
                        onClick={() => setCallSubTab('absence')}
                        className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${callSubTab === 'absence' ? 'bg-white text-rose-700 shadow-sm' : 'text-slate-600'}`}
                      >
                        当日欠勤・遅刻連絡
                      </button>
                    </div>

                    {callSubTab === 'call' && (
                      <div className="w-full space-y-4">
                        {activeCall ? (
                          <div className="w-full bg-red-50 border-2 border-red-400 rounded-xl p-4 shadow-sm box-border">
                            <div className="flex items-center justify-between mb-2">
                              <span className="text-xs font-black text-red-700 uppercase tracking-wider flex items-center">
                                <span className="w-2.5 h-2.5 bg-red-600 rounded-full inline-block mr-1.5 animate-ping"></span>
                                社員の対応をお待ちください
                              </span>
                              <span className="text-xs font-mono font-bold text-red-600 bg-red-100 px-2 py-0.5 rounded">{activeCall.calledAt} 発信</span>
                            </div>
                            <div className="bg-white p-3 rounded-lg border border-red-200 mb-3 space-y-1">
                              <div className="text-xs text-slate-600">呼び出し宛先：<span className="font-bold text-slate-800">{activeCall.targetName}</span></div>
                              <div className="text-xs text-slate-600">内容：<span className="font-bold text-red-600">[{activeCall.priority}優先] {activeCall.reasonLabel}</span></div>
                            </div>
                            <div className="flex space-x-2">
                              <button onClick={() => handleClearCall(true)} disabled={busyAction !== null} className="flex-[2] bg-emerald-600 disabled:opacity-60 text-white font-bold py-2.5 rounded-lg text-xs shadow">✓ 社員が対応完了（解除）</button>
                              <button onClick={() => handleClearCall(false)} disabled={busyAction !== null} className="flex-1 bg-slate-200 disabled:opacity-60 text-slate-700 font-bold py-2.5 rounded-lg text-xs">取消</button>
                            </div>
                          </div>
                        ) : (
                          <div className="w-full bg-white p-4 rounded-xl shadow-sm border border-slate-200 box-border">
                            <h2 className="text-base font-bold text-slate-800 mb-4">{currentUser.center}センター 社員呼び出し</h2>
                            <div className="mb-5 bg-slate-50 p-3 rounded-lg border border-slate-200">
                              <label className="text-xs font-bold text-slate-600 block mb-2">1. 誰を呼び出しますか？</label>
                              <select value={callTargetStaff} onChange={(e) => setCallTargetStaff(e.target.value)} className="w-full bg-white border border-slate-300 rounded-lg p-2 text-sm font-bold text-slate-700 shadow-sm">
                                <option value="all">{currentUser.center}センター 社員全員（手が空いている人）</option>
                                {staffList.map((s) => (
                                  <option key={s.id} value={s.id}>{s.name} 社員</option>
                                ))}
                              </select>
                            </div>
                            <label className="text-xs font-bold text-slate-600 block mb-2">2. トラブル・質問内容（優先度順）</label>
                            <div className="grid grid-cols-1 gap-2.5 w-full">
                              {CALL_REASONS.map((r) => (
                                <button key={r.id} onClick={() => handleCallStaff(r)} disabled={busyAction !== null} className={`${r.color} disabled:opacity-60 w-full p-4 rounded-xl text-left font-bold shadow flex items-center justify-between box-border active:scale-98 transition-transform`}>
                                  <span>{r.label}</span><span className="text-xs bg-black/20 px-2 py-1 rounded shrink-0">優先度: {r.priority}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* ★ 当日急遽欠勤・遅刻連絡フォーム */}
                    {callSubTab === 'absence' && (
                      <div className="w-full bg-white p-4 rounded-xl shadow-sm border border-slate-200 box-border">
                        <div className="mb-3">
                          <h2 className="text-base font-bold text-slate-800">当日欠勤・遅刻の緊急連絡</h2>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            送信すると{currentUser.center}センターの欠勤連絡に記録されます（社員画面には次回ログイン時に反映）。
                          </p>
                        </div>

                        <form onSubmit={handleAbsenceSubmit} className="space-y-3.5">
                          <div>
                            <label className="text-xs font-bold text-slate-600 block mb-1">対象日</label>
                            <input
                              type="date"
                              value={absenceDate}
                              onChange={(e) => setAbsenceDate(e.target.value)}
                              className="w-full bg-slate-50 border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-800"
                              required
                            />
                          </div>

                          <div>
                            <label className="text-xs font-bold text-slate-600 block mb-1">連絡区分</label>
                            <div className="grid grid-cols-2 gap-2">
                              {(['当日欠勤', '遅刻'] as const).map((t) => (
                                <button
                                  type="button"
                                  key={t}
                                  onClick={() => setAbsenceType(t)}
                                  className={`py-2.5 rounded-lg text-xs font-bold border transition-colors ${
                                    absenceType === t
                                      ? 'bg-rose-600 text-white border-rose-600 shadow-xs'
                                      : 'bg-slate-50 text-slate-600 border-slate-200'
                                  }`}
                                >
                                  {t}
                                </button>
                              ))}
                            </div>
                          </div>

                          {absenceType === '遅刻' && (
                            <div>
                              <label className="text-xs font-bold text-slate-600 block mb-1">到着予定時刻</label>
                              <input
                                type="time"
                                value={arrivalTime}
                                onChange={(e) => setArrivalTime(e.target.value)}
                                className="w-full bg-slate-50 border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-800"
                                required
                              />
                            </div>
                          )}

                          <div>
                            <label className="text-xs font-bold text-slate-600 block mb-1">
                              {absenceType === '当日欠勤' ? '欠勤理由' : '遅刻理由'}
                            </label>
                            <textarea
                              value={absenceReasonText}
                              onChange={(e) => setAbsenceReasonText(e.target.value)}
                              rows={3}
                              className="w-full bg-slate-50 border border-slate-300 rounded-lg p-2.5 text-sm focus:border-rose-500 focus:bg-white"
                              required
                            />
                          </div>

                          <button
                            type="submit"
                            disabled={busyAction !== null}
                            className="w-full bg-rose-600 hover:bg-rose-700 disabled:bg-rose-300 text-white font-bold py-3 rounded-xl text-sm shadow-md active:scale-95 transition-all"
                          >
                            {busyAction === 'absence' ? '送信中...' : `${currentUser.center}センター社員へ連絡を送信`}
                          </button>
                        </form>
                      </div>
                    )}
                  </div>
                )}

                {/* タブ2：シフト・給与（希望提出 / 確定シフト / 勤務実績） */}
                {currentTab === 'shift' && (
                  <div className="w-full space-y-3">
                    <div className="flex bg-slate-200 p-1 rounded-xl w-full box-border">
                      <button
                        onClick={() => setShiftSubTab('submit')}
                        className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${shiftSubTab === 'submit' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                      >
                        希望提出
                      </button>
                      <button
                        onClick={() => setShiftSubTab('confirmed')}
                        className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${shiftSubTab === 'confirmed' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                      >
                        確定シフト
                      </button>
                      <button
                        onClick={() => setShiftSubTab('history')}
                        className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${shiftSubTab === 'history' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                      >
                        勤務実績
                      </button>
                    </div>

                    {/* サブタブA：希望シフト提出 */}
                    {shiftSubTab === 'submit' && (
                      <div className="space-y-3 w-full">
                        <div className="grid grid-cols-2 gap-1.5 bg-white p-1.5 rounded-xl border border-slate-200 shadow-xs">
                          {Object.entries(shiftMonthConfigs).map(([mKey, cfg]) => {
                            const isSelected = shiftViewMonth === mKey;
                            return (
                              <button
                                key={mKey}
                                onClick={() => setShiftViewMonth(mKey)}
                                className={`py-2 px-2 rounded-lg text-xs font-bold transition-all flex flex-col items-center ${
                                  isSelected
                                    ? 'bg-indigo-600 text-white shadow-xs'
                                    : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
                                }`}
                              >
                                <span>{cfg.label}</span>
                                <span className={`text-[9px] mt-0.5 px-1.5 rounded-full ${
                                  isSelected ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-500'
                                }`}>
                                  {cfg.deadlineBadge}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <div className="p-3.5 rounded-xl shadow-sm border-2 border-amber-400 bg-amber-50/90 box-border">
                          <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[11px] font-black text-amber-900 bg-amber-200 px-2 py-0.5 rounded">
                              ⏰ 提出締切の対象期間
                            </span>
                            <span className="text-[11px] font-bold text-indigo-800">
                              {activeMonthConfig.label}
                            </span>
                          </div>
                          <div className="bg-white p-2.5 rounded-lg border border-amber-200 space-y-1">
                            <div className="text-xs text-slate-700">
                              対象シフト：<span className="font-black text-indigo-950">{activeMonthConfig.targetPeriodText}</span>
                            </div>
                            <div className="text-xs text-slate-700">
                              提出締切日：<span className="font-black text-red-600 text-sm underline decoration-red-400 decoration-2">{activeMonthConfig.deadlineText}</span>
                            </div>
                          </div>
                        </div>

                        <div className="bg-gradient-to-r from-indigo-700 to-indigo-900 text-white p-4 rounded-xl shadow-md w-full box-border">
                          <div className="text-[11px] text-indigo-200 mb-1">{activeMonthConfig.label} 希望入力集計</div>
                          <div className="flex justify-between items-end">
                            <div>
                              <div className="text-xs text-indigo-200">希望出勤日数</div>
                              <div className="text-2xl font-black">{monthPlannedDays} <span className="text-xs font-normal">日</span></div>
                            </div>
                            <div className="text-right">
                              <div className="text-xs text-indigo-200">月間希望合計時間</div>
                              <div className="text-2xl font-black text-amber-300">{monthPlannedHours} <span className="text-xs font-normal text-white">時間</span></div>
                            </div>
                          </div>
                        </div>

                        <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-200 w-full box-border">
                          <div className="text-center font-black text-sm text-slate-800 mb-2">
                            {activeMonthConfig.year}年 {activeMonthConfig.month}月
                          </div>
                          <div className="grid grid-cols-7 gap-1 text-center mb-4 w-full">
                            {['日', '月', '火', '水', '木', '金', '土'].map((d, i) => (
                              <span key={d} className={`text-[10px] font-bold py-1 ${i === 0 ? 'text-red-500' : i === 6 ? 'text-blue-500' : 'text-slate-500'}`}>{d}</span>
                            ))}
                            {calendarCells.map((cell, idx) => {
                              if (!cell.dateKey || !cell.dayNum) {
                                return <div key={`empty_${idx}`} className="h-12" />;
                              }

                              const hoursSelected = shiftDates[cell.dateKey] || [];
                              const isFull = hoursSelected.length === 8;
                              const isPartial = hoursSelected.length > 0 && !isFull;

                              if (cell.isPast && !cell.isSunday) {
                                return (
                                  <div key={cell.dateKey} className="h-12 min-w-0 w-full rounded-lg flex flex-col items-center justify-center bg-slate-100/80 border border-slate-200 text-slate-400 cursor-not-allowed opacity-60">
                                    <span className="text-xs font-bold leading-tight text-slate-400">{cell.dayNum}</span>
                                    <span className="text-[8px] font-medium leading-none mt-0.5 scale-95">{isFull ? '8h' : isPartial ? `${hoursSelected.length}h` : '-'}</span>
                                  </div>
                                );
                              }

                              if (cell.isSunday) {
                                return (
                                  <div key={cell.dateKey} className="h-12 min-w-0 w-full rounded-lg flex flex-col items-center justify-center bg-slate-100/80 border border-slate-200 text-slate-400 cursor-not-allowed opacity-70">
                                    <span className="text-xs font-bold leading-tight text-slate-400">{cell.dayNum}</span>
                                    <span className="text-[8px] font-bold text-red-400 mt-0.5 scale-95">定休</span>
                                  </div>
                                );
                              }

                              return (
                                <button
                                  key={cell.dateKey}
                                  onClick={() => openShiftModal(cell.dateKey!, cell.isSunday)}
                                  className={`h-12 min-w-0 w-full rounded-lg flex flex-col items-center justify-center transition-all border ${
                                    isFull ? 'bg-indigo-600 text-white border-indigo-700 shadow-sm' :
                                    isPartial ? 'bg-indigo-100 text-indigo-900 border-indigo-300' :
                                    'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                                  }`}
                                >
                                  <span className="text-xs font-bold leading-tight">{cell.dayNum}</span>
                                  <span className="text-[8px] font-medium leading-none mt-0.5 scale-95">{isFull ? '8h' : isPartial ? `${hoursSelected.length}h` : '-'}</span>
                                </button>
                              );
                            })}
                          </div>

                          <button
                            onClick={handleShiftSubmit}
                            disabled={busyAction !== null || activeMonthConfig.isClosed}
                            className="w-full bg-indigo-600 disabled:bg-slate-300 disabled:text-slate-500 text-white font-bold py-3 rounded-xl text-sm shadow-md active:scale-95 transition-transform"
                          >
                            {activeMonthConfig.isClosed
                              ? `${activeMonthConfig.month}月分は提出締切済みです`
                              : busyAction === 'shift'
                              ? '送信中...'
                              : shiftSubmittedMonths[shiftViewMonth]
                              ? `✓ ${activeMonthConfig.month}月分 提出完了（再提出する）`
                              : `${activeMonthConfig.month}月分の希望シフトを提出する`}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* サブタブB：確定シフト確認 */}
                    {shiftSubTab === 'confirmed' && (
                      <div className="space-y-3 w-full">
                        <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-200">
                          <div className="flex justify-between items-center mb-3">
                            <div>
                              <h3 className="text-sm font-bold text-slate-800">確定済み出勤予定</h3>
                              <p className="text-[10px] text-slate-500">スプレッドシートの確定シフト表と連動しています</p>
                            </div>
                            <span className="text-xs bg-emerald-100 text-emerald-800 font-bold px-2.5 py-0.5 rounded-full">
                              計 {confirmedShifts.length} 日
                            </span>
                          </div>

                          {confirmedShifts.length === 0 ? (
                            <div className="text-center py-8 text-xs text-slate-400">
                              現在確定しているシフトはありません。
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {confirmedShifts.map((item) => (
                                <div key={item.id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between">
                                  <div>
                                    <div className="flex items-center space-x-1.5">
                                      <span className="text-sm font-black text-slate-800">
                                        {item.date.replace(/-/g, '/')} ({item.dayOfWeek})
                                      </span>
                                      <span className="text-[10px] bg-indigo-100 text-indigo-800 font-bold px-2 py-0.5 rounded">
                                        {item.task}
                                      </span>
                                    </div>
                                    <div className="text-xs font-bold text-slate-600 mt-1">
                                      ⏰ {item.timeRange}
                                    </div>
                                  </div>
                                  <button
                                    onClick={() => {
                                      setAbsenceDate(item.date);
                                      setCurrentTab('call');
                                      setCallSubTab('absence');
                                    }}
                                    className="text-[10px] text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 font-bold px-2 py-1.5 rounded-lg shrink-0"
                                  >
                                    欠勤・遅刻連絡
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {/* サブタブC：勤務実績（MC事務時管から毎日自動取込） */}
                    {shiftSubTab === 'history' && (
                      <div className="space-y-3 w-full">
                        {workMonths.length === 0 ? (
                          <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-xs text-center">
                            <p className="text-sm font-bold text-slate-700">勤務実績はまだありません</p>
                            <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                              勤怠システム（MC事務時管）の実績が、毎日11時ごろに前日分まで反映されます。
                            </p>
                          </div>
                        ) : (
                          <>
                            <div className="flex justify-between items-center bg-white p-3 rounded-xl border border-slate-200 shadow-xs">
                              <div>
                                <span className="text-xs font-bold text-slate-700 block">表示月度を選択</span>
                                <span className="text-[10px] text-slate-400">
                                  前日分までを反映{workUpdatedAt ? `（${workUpdatedAt} 更新）` : ''}
                                </span>
                              </div>
                              <select
                                value={currentMonthData.key}
                                onChange={(e) => setSelectedMonth(e.target.value)}
                                className="bg-indigo-50 border border-indigo-300 rounded-lg px-2.5 py-1.5 text-xs font-bold text-indigo-900 focus:outline-none"
                              >
                                {workMonths.map((m) => (
                                  <option key={m.key} value={m.key}>
                                    {m.monthLabel}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div className="grid grid-cols-2 gap-2.5 w-full">
                              <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-sm">
                                <div className="text-[10px] font-bold text-indigo-600 mb-1">【月次実績】{currentMonthData.monthLabel}</div>
                                <div className="text-xs text-slate-500">実働勤務時間</div>
                                <div className="text-lg font-black text-slate-800">
                                  {formatMinutes(monthlyTotalMinutes)}
                                </div>
                                <div className="text-xs text-slate-500 mt-2 flex items-center cursor-pointer" onClick={() => setIsMoneyVisible(!isMoneyVisible)}>
                                  概算額 {isMoneyVisible ? <IconEye /> : <IconEyeOff />}
                                </div>
                                <div className="text-lg font-black text-emerald-600">{displayMoney(monthlySalary)}</div>
                              </div>
                              <div className="bg-slate-900 text-white p-3.5 rounded-xl border border-slate-800 shadow-sm">
                                <div className="text-[10px] font-bold text-amber-400 mb-1">【{cumulativeStats.year}年 累計実績】</div>
                                <div className="text-xs text-slate-400">累計実働時間</div>
                                <div className="text-lg font-black">
                                  {formatMinutes(cumulativeStats.totalMinutes)}
                                </div>
                                <div className="text-xs text-slate-400 mt-2 flex items-center cursor-pointer" onClick={() => setIsMoneyVisible(!isMoneyVisible)}>
                                  累計概算額 {isMoneyVisible ? <IconEye /> : <IconEyeOff />}
                                </div>
                                <div className="text-lg font-black text-amber-300">{displayMoney(cumulativeStats.totalSalary)}</div>
                              </div>
                            </div>
                            <p className="text-[10px] text-slate-400 px-1 leading-relaxed">
                              ※ 概算額は「時給 ÷ 60 × 実働分」の目安です。残業等の割増、手当、交通費、税・社会保険料の控除は含みません。実際の支給額は給与明細でご確認ください。
                            </p>

                            <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-200 w-full box-border">
                              <div className="flex justify-between items-center mb-2">
                                <h3 className="text-xs font-bold text-slate-700">日別実績明細（{monthlyWorkDays}日稼働）</h3>
                                <button onClick={() => setIsMoneyVisible(!isMoneyVisible)} className="text-[10px] flex items-center text-slate-400 border border-slate-200 px-2 py-0.5 rounded bg-slate-50">
                                  金額表示 {isMoneyVisible ? <IconEye /> : <IconEyeOff />}
                                </button>
                              </div>
                              <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto pr-1">
                                {currentMonthData.records.map((r, idx) => {
                                  const dailyPay = calculateMinuteSalary(r.minutes, currentUser.hourlyWage);
                                  const isLeaveOnly = !!r.leave && r.minutes === 0;
                                  const isMissingPunch = r.timeRange.includes('打刻なし');
                                  return (
                                    <div key={idx} className="py-2.5 flex justify-between items-center text-xs">
                                      <div>
                                        <div className="font-bold text-slate-800 flex items-center space-x-1.5">
                                          <span>{r.date}</span>
                                          {r.leave && (
                                            <span className="text-[9px] bg-sky-100 text-sky-800 px-1.5 py-0.5 rounded font-bold">{r.leave}</span>
                                          )}
                                        </div>
                                        <div className={`text-[10px] ${isMissingPunch ? 'text-rose-500 font-bold' : 'text-slate-400'}`}>{r.timeRange}</div>
                                      </div>
                                      <div className="text-right">
                                        <div className="font-bold text-slate-700">{isLeaveOnly ? '-' : formatMinutes(r.minutes)}</div>
                                        {!isLeaveOnly && (
                                          <div className="text-[11px] font-bold text-emerald-600">{displayMoney(dailyPay)}</div>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                              <p className="text-[10px] text-slate-400 mt-2 leading-relaxed">
                                打刻漏れ・誤りがある場合は、センターの社員に修正を依頼してください（修正は翌日以降に反映されます）。
                              </p>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* タブ3：いいね */}
                {currentTab === 'likes' && (
                  <div className="w-full space-y-4">
                    <div className="w-full bg-white p-4 rounded-xl shadow-sm border border-slate-200 box-border">
                      <div className="flex justify-between items-center mb-3">
                        <h2 className="text-base font-bold text-slate-800">サンクスカードを送る</h2>
                        <span className="text-xs font-bold text-slate-500">今週: {sentCount} / {currentUser.weeklyLikeLimit} 件</span>
                      </div>
                      <FastLikeForm
                        sentCount={sentCount}
                        weeklyLikeLimit={currentUser.weeklyLikeLimit}
                        targetList={likeTargetList}
                        sentToIds={likeSentTo}
                        messageGroups={messageGroups}
                        onSend={handleSendLike}
                      />
                    </div>

                    <div className="w-full bg-white p-4 rounded-xl shadow-sm border border-slate-200 box-border">
                      <div className="flex justify-between items-center mb-3">
                        <h3 className="text-sm font-bold text-slate-800">あなたに届いた感謝カード</h3>
                        <span className="text-xs bg-rose-100 text-rose-700 font-bold px-2 py-0.5 rounded-full">
                          累計 {Math.max(likeTotals.received, receivedLikes.length)} 通
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-400 -mt-2 mb-3">
                        これまでに送った感謝カード：累計 {likeTotals.sent} 通
                      </p>

                      {receivedLikes.length === 0 ? (
                        <div className="text-center py-6 text-xs text-slate-400">
                          まだ届いたカードはありません。
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {receivedLikes.map((m) => (
                            <div key={m.id} className="p-3 bg-rose-50/60 border border-rose-200 rounded-xl text-xs">
                              <div className="flex justify-between items-center mb-1">
                                <span className="font-bold text-rose-900">From: {m.fromName} さん</span>
                                <span className="text-[10px] text-slate-400">{m.sentAt}</span>
                              </div>
                              <p className="text-slate-700 bg-white p-2.5 rounded-lg border border-rose-100 font-medium">
                                「{m.text}」
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                      {likeHasMore && (
                        <button
                          onClick={handleLoadOlderLikes}
                          disabled={busyAction !== null}
                          className="w-full mt-3 py-2.5 rounded-xl border border-rose-200 text-rose-700 bg-white hover:bg-rose-50 disabled:opacity-60 text-xs font-bold"
                        >
                          {busyAction === 'likeHistory' ? '読み込み中...' : 'もっと見る（過去の感謝カード）'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* タブ4：スキル/分布 */}
                {currentTab === 'skills' && (
                  <div className="w-full space-y-4">
                    <ComingSoonCard
                      title="保有スキル申請・スキル分布"
                      description="スキルの申請・承認、全国のスキル分布と順位は、現在準備中です。スプレッドシートとの連動が完了しだい、ご利用いただけるようになります。"
                    >
                      <div className="mt-3 border-t border-slate-100 pt-3">
                        <p className="text-[11px] font-bold text-slate-600 mb-2">申請できるようになる予定のスキル（{SKILL_DEFINITIONS.length}項目）</p>
                        <div className="space-y-1.5">
                          {SKILL_CATEGORY_LIST.map((c) => (
                            <div key={c.category} className="text-[11px] bg-slate-50 border border-slate-200 rounded-lg p-2">
                              <span className="font-bold text-slate-700">【{c.category}】</span>
                              <span className="text-slate-500">{c.labels.join('、')}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </ComingSoonCard>
                  </div>
                )}
              </main>

              <nav className="fixed bottom-0 left-0 right-0 max-w-md mx-auto w-full bg-white/95 backdrop-blur border-t border-slate-200 flex justify-around py-2 shadow-lg z-40">
                {NAV_TABS.map((tab) => (
                  <button key={tab.id} onClick={() => setCurrentTab(tab.id)} className={`flex flex-col items-center p-1 text-xs font-medium ${currentTab === tab.id ? `${tab.color} font-bold` : 'text-slate-400'}`}>
                    <SvgIcon path={tab.path} /><span className="text-[10px] mt-1">{tab.label}</span>
                  </button>
                ))}
              </nav>
            </>
          )}

          {/* ==========================================
              画面2：センター社員画面（自センターのみ）
             ========================================== */}
          {currentUser.role === 'center_admin' && (
            <div className="flex-1 overflow-y-auto px-4 py-4 pb-12 w-full box-border">
              <div className="bg-amber-600 text-white p-4 rounded-2xl shadow-md mb-4">
                <div className="flex justify-between items-center mb-1">
                  <span className="text-xs bg-black/20 px-2 py-0.5 rounded font-bold">センター社員管理画面</span>
                  <div className="flex items-center space-x-1.5">
                    <button
                      onClick={openVoluntaryPasswordChange}
                      className="text-[10px] text-amber-100 hover:text-white underline"
                    >
                      PW変更
                    </button>
                    <button
                      onClick={handleLogout}
                      className="text-[11px] bg-black/25 hover:bg-black/40 text-white px-2.5 py-0.5 rounded-lg"
                    >
                      ログアウト
                    </button>
                  </div>
                </div>
                <h1 className="text-lg font-black">{currentUser.center}センター 管理ダッシュボード</h1>
                <p className="text-xs text-amber-100 mt-1">担当: {currentUser.name}（自センターデータのみ閲覧可能）</p>
              </div>

              <div className="flex bg-slate-200 p-1 rounded-xl mb-4 w-full">
                <button
                  onClick={() => setCenterTab('shift')}
                  className={`flex-1 py-2 text-xs font-bold rounded-lg ${centerTab === 'shift' ? 'bg-white text-amber-700 shadow-sm' : 'text-slate-600'}`}
                >
                  シフト集計
                </button>
                <button
                  onClick={() => setCenterTab('absence')}
                  className={`flex-1 py-2 text-xs font-bold rounded-lg relative ${centerTab === 'absence' ? 'bg-white text-amber-700 shadow-sm' : 'text-slate-600'}`}
                >
                  欠勤・遅刻連絡
                  {myCenterAbsenceReports.length > 0 && (
                    <span className="ml-1 bg-rose-600 text-white px-1.5 py-0.5 rounded-full text-[9px]">
                      {myCenterAbsenceReports.length}
                    </span>
                  )}
                </button>
                <button
                  onClick={() => setCenterTab('skills')}
                  className={`flex-1 py-2 text-xs font-bold rounded-lg relative ${centerTab === 'skills' ? 'bg-white text-amber-700 shadow-sm' : 'text-slate-600'}`}
                >
                  スキル承認
                </button>
              </div>

              {centerTab === 'shift' && (
                <div className="space-y-4">
                  <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
                    <div className="flex justify-between items-center mb-2">
                      <h3 className="font-bold text-sm text-slate-800">{currentUser.center}センター シフト提出状況</h3>
                      <span className="text-[10px] bg-slate-200 text-slate-600 font-bold px-2 py-0.5 rounded-full">準備中</span>
                    </div>
                    <p className="text-xs text-slate-500 mb-3 leading-relaxed">
                      アプリ上での提出人数・未提出者の表示は準備中です。提出状況は、スプレッドシートの「希望シフト集計表」でご確認ください。
                    </p>

                    <div className="bg-indigo-50/70 p-3 rounded-lg border border-indigo-200 text-[11px] text-indigo-950 space-y-1">
                      <p className="font-bold">📊 スプレッドシート自動集計連動中</p>
                      <p className="text-[10px] text-slate-600">
                        提出された希望シフトはスプレッドシートの「希望シフト集計表」に【日別・時間帯別累計人数】と【担当者別・日別時間帯一覧】として自動反映されます。
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {centerTab === 'absence' && (
                <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
                  <h3 className="font-bold text-sm text-slate-800 mb-3">{currentUser.center}センター 当日欠勤・遅刻連絡一覧</h3>
                  {myCenterAbsenceReports.length === 0 ? (
                    <div className="text-center py-6 text-slate-400 text-xs">欠勤・遅刻連絡はありません。</div>
                  ) : (
                    <div className="space-y-2.5">
                      {myCenterAbsenceReports.map((rep) => (
                        <div key={rep.id} className="p-3 bg-rose-50/70 border border-rose-200 rounded-xl text-xs">
                          <div className="flex justify-between items-center mb-1">
                            <div className="flex items-center space-x-1.5">
                              <span className="bg-rose-600 text-white font-bold text-[10px] px-2 py-0.5 rounded">{rep.type}</span>
                              <span className="font-bold text-slate-800">{rep.userName} さん</span>
                            </div>
                            <span className="text-[10px] text-slate-500 font-mono">{rep.targetDate} ({rep.reportedAt}受信)</span>
                          </div>
                          {rep.arrivalTime && (
                            <div className="text-rose-800 font-bold mt-1">到着予定時刻: {rep.arrivalTime}</div>
                          )}
                          <p className="text-slate-700 bg-white p-2 rounded border border-rose-100 mt-1.5">
                            {rep.reason}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {centerTab === 'skills' && (
                <div className="space-y-3">
                  <ComingSoonCard
                    title="パートからのスキル習得申請"
                    description="スキル申請の承認・差戻しは、現在準備中です。スプレッドシートとの連動が完了しだい、ここに自センターの申請が表示されます。"
                  />
                </div>
              )}
            </div>
          )}

          {/* ==========================================
              画面3：本部社員画面（全19センター）
             ========================================== */}
          {currentUser.role === 'super_admin' && (
            <div className="flex-1 overflow-y-auto px-4 py-4 pb-12 w-full box-border">
              <div className="bg-slate-900 text-white p-4 rounded-2xl shadow-md mb-3 border border-slate-800">
                <div className="flex justify-between items-center mb-1">
                  <span className="text-xs bg-emerald-600 px-2 py-0.5 rounded font-bold">SC本部 統括管理画面</span>
                  <div className="flex items-center space-x-1.5">
                    <button
                      onClick={openVoluntaryPasswordChange}
                      className="text-[10px] text-slate-400 hover:text-white underline"
                    >
                      PW変更
                    </button>
                    <button
                      onClick={handleLogout}
                      className="text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-2.5 py-0.5 rounded-lg border border-slate-700"
                    >
                      ログアウト
                    </button>
                  </div>
                </div>
                <h1 className="text-lg font-black">全国センター 総合管理</h1>
                <p className="text-xs text-slate-300 mt-0.5">担当者: {currentUser.name}</p>
              </div>

              <div className="flex bg-slate-200 p-1 rounded-xl mb-3 w-full">
                <button
                  onClick={() => setSuperAdminTab('overview')}
                  className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-all ${superAdminTab === 'overview' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                >
                  拠点サマリー
                </button>
                <button
                  onClick={() => setSuperAdminTab('skills')}
                  className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-all ${superAdminTab === 'skills' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                >
                  スキル習得率
                </button>
                <button
                  onClick={() => setSuperAdminTab('likes')}
                  className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-all ${superAdminTab === 'likes' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600'}`}
                >
                  いいね履歴
                </button>
              </div>

              {superAdminTab === 'overview' && (
                <div className="space-y-3">
                  <ComingSoonCard
                    title="拠点サマリー"
                    description="全センターの在籍人数・シフト提出状況・充足率の集計は、現在準備中です。スプレッドシートの社員マスタとシフト提出データから自動で集計する形で作成します。"
                  />
                </div>
              )}

              {superAdminTab === 'skills' && (
                <div className="space-y-3">
                  <ComingSoonCard
                    title="スキル習得率"
                    description="センター別のスキル習得状況と1人あたりの平均保有数は、現在準備中です。スキル申請・承認の機能とあわせて作成します。"
                  />
                </div>
              )}

              {superAdminTab === 'likes' && (
                <div className="space-y-3">
                  <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-sm">
                    <div className="flex justify-between items-center mb-2">
                      <h3 className="font-bold text-xs text-slate-800">全国サンクスカード メッセージ履歴（全社）</h3>
                      <span className="text-[10px] text-slate-400">最新順</span>
                    </div>

                    <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                      {allMessages.map((m) => (
                        <div key={m.id} className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                          <div className="flex justify-between items-center mb-1">
                            <div className="flex items-center space-x-1.5">
                              <span className="bg-slate-800 text-white font-bold text-[9px] px-1.5 py-0.5 rounded">{m.center}</span>
                              <span className="font-bold text-slate-800">{m.fromName} ➔ {m.toName}</span>
                            </div>
                            <span className="text-[9px] text-slate-400">{m.sentAt}</span>
                          </div>
                          <p className="text-slate-600 bg-white p-2 rounded border border-slate-100 leading-tight">{m.text}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
