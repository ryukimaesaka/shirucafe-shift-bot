// audit-import.js — シフト監査用に「作成シフト(予定)」を少し先まで取り込む専用ジョブ
// ------------------------------------------------------------------
// なぜ別ジョブか：本番の日次取込(main.js, 前日〜+16日)を重くせず壊さないため（①②④や遅刻の土台）。
//   監査は 前半=前月19日 / 後半=当月5日 に行われ、対象は最大+27〜31日先。→ 今日〜+35日を取得。
// 方式：保存セッション(JC_STATE)を復元 → downloadWork(今日-1 〜 今日+35日) → 監査コピーのGAS(doPost)へ
//   { secret, future: CSV } を送信 → 監査コピー側GASが別タブ「取込_予定future」に全置換で書く。
//   ※本番のシフト取込GAS(Code.gs)・本番シート(13PwyH)は一切触らない（監査はコピー内で完結）。
//   送信先は AUDIT_GAS_URL（監査コピーのバインドGASをWebアプリ公開したURL）。
// ※ main.js と同じく パスワードログインはしない（人が login.js で JC_STATE を作成・自動更新）。
const fs = require('fs');
const { chromium } = require('playwright');
const { checkLoggedIn, downloadWork, jstNow } = require('./jobcan');

const STATE_B64 = process.env.JC_STATE || '';
const WEBHOOK = process.env.SLACK_WEBHOOK_URL || '';
const REPO = process.env.GITHUB_REPOSITORY || '';
const SECRETS_URL = REPO ? `https://github.com/${REPO}/settings/secrets/actions` : '(リポジトリのSecrets設定)';
const AUDIT_AHEAD_DAYS = parseInt(process.env.AUDIT_AHEAD_DAYS || '35', 10); // 取得する未来日数

async function slack(text) {
  console.log('SLACK:', text);
  if (!WEBHOOK) return;
  try { await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }); }
  catch (e) { console.error('slack失敗', e.message); }
}

(async () => {
  if (!STATE_B64) { await slack('⚠️ 監査用取込: セッション未設定(JC_STATE)。`node login.js`を: ' + SECRETS_URL); process.exit(1); }
  const missing = ['AUDIT_GAS_URL', 'RUN_SECRET'].filter((k) => !process.env[k]);
  if (missing.length) { await slack('⚠️ 監査用取込: Secret未設定（' + missing.join(', ') + '）: ' + SECRETS_URL); process.exit(1); }
  fs.writeFileSync('jc_state.json', Buffer.from(STATE_B64, 'base64'));

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({
    storageState: 'jc_state.json', locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
    viewport: { width: 1280, height: 900 }, acceptDownloads: true,
  });
  const page = await ctx.newPage();
  try {
    if (!(await checkLoggedIn(page))) {
      // セッション切れ通知は本番 main.js/shift-watch 側で出るため、ここでは静かに失敗（二重通知を避ける）。
      console.log('セッション切れ。監査用取込をスキップ（通知は本番側に委譲）');
      await ctx.close(); await browser.close(); process.exit(20);
    }
    const now = jstNow();
    const from = new Date(now.getTime() - 1 * 24 * 3600 * 1000);                  // 前日〜（小さな余裕）
    const to = new Date(now.getTime() + AUDIT_AHEAD_DAYS * 24 * 3600 * 1000);     // 今日+35日（監査対象の前半/後半を常にカバー）
    const futureCsv = await downloadWork(page, from, to);

    const GAS = process.env.AUDIT_GAS_URL, SECRET = process.env.RUN_SECRET;
    const res = await fetch(GAS, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: SECRET, future: futureCsv }),
    }).then((r) => r.json());
    if (!res || !res.ok) throw new Error('GAS取込(future) 失敗: ' + ((res && res.error) || 'unknown'));

    const n = (res.wrote && res.wrote.future) || 0;
    console.log('監査用取込 完了 future=' + n + '行');
    await ctx.close(); await browser.close();
  } catch (e) {
    if (/NEED_LOGIN/.test(e.message)) { console.log('セッション切れ（監査用取込・通知は本番側）'); }
    else { await slack('⚠️ 監査用取込 失敗: ' + e.message); }
    console.error(e);
    try { await ctx.close(); await browser.close(); } catch (_) {}
    process.exit(1);
  }
})();
