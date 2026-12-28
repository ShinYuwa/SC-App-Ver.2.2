/**
 * ==========================================================================
 * Cloudflare Workers：/api（GAS への中継）
 * --------------------------------------------------------------------------
 * ・ブラウザには GAS の URL と秘密キーを一切渡さない
 * ・GAS へ転送する際に PROXY_SECRET を付与（GAS は秘密キーのない要求を拒否）
 * ・ログイン時は Cloudflare Turnstile（ボット判定）を検証（TURNSTILE_SECRET 設定時）
 * ・GAS が混雑・一時エラーのときは数回再試行し、それでも駄目なら BUSY を返す
 *   （アプリ側が画面に「処理中」を表示したまま自動で再試行する）
 *
 * 必要な環境変数（Workers ＞ 対象のWorker ＞ 設定 ＞ 変数とシークレット）
 *   GAS_URL           … GAS WebアプリのURL（https://script.google.com/macros/s/.../exec）
 *   PROXY_SECRET      … GAS の setupProduction() 実行時にログへ表示された値（暗号化して保存）
 *   TURNSTILE_SECRET  … Turnstile のシークレットキー（任意。設定時のみログインで検証）
 * ==========================================================================
 */

const MAX_BODY_BYTES = 64 * 1024;
const GAS_ATTEMPTS = 3;
const ALLOWED_ACTIONS = new Set([
  'login', 'demoLogin', 'getInitialData', 'getLikeHistory', 'changePassword',
  'submitShift', 'sendLike', 'reportAbsence', 'callStaff', 'resolveCall',
]);

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: SECURITY_HEADERS });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyTurnstile(secret, token, ip) {
  if (!token) return false;
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const data = await res.json();
    return data && data.success === true;
  } catch (e) {
    return false;
  }
}

export async function handleApi(request, env) {

  if (request.method !== 'POST') {
    return json({ success: false, code: 'METHOD_NOT_ALLOWED', message: '不正なリクエストです。' }, 405);
  }
  if (!env.GAS_URL || !env.PROXY_SECRET) {
    return json({ success: false, code: 'CONFIG', message: 'サーバーの設定が完了していません。管理者に連絡してください。' });
  }

  // 同じサイト以外（他サイトに埋め込まれたフォーム等）からの送信を拒否
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) {
    return json({ success: false, code: 'FORBIDDEN', message: '不正なリクエストです。' }, 403);
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return json({ success: false, code: 'TOO_LARGE', message: '送信データが大きすぎます。' }, 413);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return json({ success: false, code: 'BAD_REQUEST', message: '不正なリクエストです。' }, 400);
  }
  if (!body || typeof body !== 'object' || !ALLOWED_ACTIONS.has(body.action)) {
    return json({ success: false, code: 'BAD_REQUEST', message: '不正なリクエストです。' }, 400);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || '';

  if (body.action === 'login' && env.TURNSTILE_SECRET) {
    const ok = await verifyTurnstile(env.TURNSTILE_SECRET, body.turnstileToken, clientIp);
    if (!ok) {
      return json({ success: false, code: 'BOT_CHECK', message: '確認に失敗しました。画面を再読み込みしてもう一度お試しください。' });
    }
  }

  // 利用者側から送られた値で上書きされないよう、中継側の値を最後に設定
  const { turnstileToken, proxySecret, clientIp: _ignored, ...rest } = body;
  const forward = JSON.stringify({ ...rest, proxySecret: env.PROXY_SECRET, clientIp });

  for (let attempt = 1; attempt <= GAS_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(env.GAS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: forward,
        redirect: 'follow',
      });
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        return json(data);
      } catch (e) {
        // JSON以外（GASの同時実行上限・一時障害のエラーページ等）は再試行
      }
    } catch (e) {
      // 通信エラーは再試行
    }
    if (attempt < GAS_ATTEMPTS) await sleep(400 * attempt + Math.floor(Math.random() * 300));
  }

  return json({ success: false, code: 'BUSY', retryable: true, message: '混み合っています。' });
}
