// ==========================================================================
// 報告用の簡単ログイン
// --------------------------------------------------------------------------
// ・ボタンを押すと、スプレッドシートの社員マスタに登録された「デモ用アカウント」
//   （社員番号が demo- で始まる架空の社員。センターは「デモ」）でログインします。
// ・操作した内容（シフト提出・いいね・欠勤連絡・呼出）は、本番のスプレッドシートに
//   「デモ」センターとして記録されます。
// ・氏名などのデータはこのファイルにもアプリにも持たず、すべてスプレッドシートから取得します。
// ・ボタンを消す：下の ENABLE_DEMO_LOGIN を false にする
//   （サーバー側でも止める場合は、GASで disableDemoLogin() を実行）
// ==========================================================================

export const ENABLE_DEMO_LOGIN = true;

export type DemoRole = 'staff' | 'center_admin' | 'super_admin';

export const DEMO_ACCOUNTS: Array<{ role: DemoRole; label: string; icon: string }> = [
  { role: 'super_admin', label: '本部 管理者', icon: '🌐' },
  { role: 'center_admin', label: 'センター所長', icon: '🏢' },
  { role: 'staff', label: 'パート', icon: '👤' },
];
