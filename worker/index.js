/**
 * Cloudflare Workers エントリーポイント
 * ・/api        → GAS への中継（worker/api.js）
 * ・それ以外     → ビルド済みの画面ファイル（dist）を配信
 * ※ 画面ファイルに一致するリクエストはこの処理を通らずに直接配信されます（無料・無制限）
 */
import { handleApi } from './api.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api') {
      return handleApi(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
