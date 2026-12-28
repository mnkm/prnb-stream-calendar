import { bindings, defineConfig, defineWorker, triggers } from 'cf/config';

const worker = defineWorker({
  name: 'prnb-youtube-calendar',
  entrypoint: 'src/worker/index.ts',
  compatibilityDate: '2026-09-01',
  compatibilityFlags: ['nodejs_compat'],
  // workers.dev の URL(prnb-youtube-calendar.<アカウント>.workers.dev)を閉じる。入口は、プロキシの Worker からの
  // サービスバインディング(https://mnkm.page/prnb-stream-calendar/)だけにする。
  // previewUrls を書いていないので、本番のバージョンごとの URL(<バージョン>-prnb-youtube-calendar.…)も
  // 一緒に閉じる(previewUrls の既定は workersDev と同じ値)。ブランチのプレビュー(下の isPreview)は別の仕組み
  workersDev: false,
  // ログ。コードが console で出すもの(同期の結果、エラー)は記録する。リクエスト 1 件ごとに自動で記録されるログ
  // (invocation logs)は止める(ログの量を抑えるため)
  observability: { enabled: true, logs: { invocationLogs: false } },

  // React SPA の配信。/api/* だけ Worker(Hono)で処理する。
  // 存在しないパスには 404(public/404.html)を返す。画面はパスを持たない(状態はクエリだけ)ので、どのパスにも
  // index.html を返す設定(single-page-application)は要らない。そのうえ、画面のファイルと API は相対指定
  // (vite.config.ts の base)なので、「/foo/bar」に index.html を返すと「/foo/assets/…」を読みに行って真っ白になる
  assets: { notFoundHandling: '404-page', runWorkerFirst: ['/api/*'] },

  // 毎分動かす。5 分に 1 回は全体の同期(全チャンネルの差分同期など)、それ以外の回は、配信の開始・終了だけを見る
  // 軽い確認(src/worker/index.ts の scheduled)。Workers Paid プランが前提(CPU 時間・サブリクエストの上限)
  triggers: [triggers.scheduled({ schedule: '* * * * *' })],

  env: {
    DB: bindings.d1({ name: 'prnb-youtube-calendar', id: '135d926c-0427-409d-8fcd-ab3d296bcc63' }),

    // 公開 API のレート制限(1 つの IP から 1 分間に受け付ける回数。src/worker/index.ts)。
    // 検索はデータベースを全件読むので、キャッシュに無い検索はさらに少なく抑える。
    // namespace はアカウントの中で重ならない任意の数。数える単位は Cloudflare の拠点ごとなので、厳密な上限でもない
    API_LIMITER: bindings.rateLimit({ namespace: '1001', simple: { limit: 200, period: 60 } }),
    SEARCH_LIMITER: bindings.rateLimit({ namespace: '1002', simple: { limit: 30, period: 60 } }),

    // セトリの点検で、問題が見つかったときに Issue を作るリポジトリ
    GITHUB_REPO: bindings.text('mnkm/prnb-stream-calendar'),

    // シークレット。値はコミットしない(本番は cf workers secrets update、手元は .dev.vars)。
    // ここに書いたものだけが .dev.vars から読み込まれる。本番ではすべて必須で、登録が無いとデプロイが失敗する
    // (使わないものは行ごと消す)
    YOUTUBE_API_KEY: bindings.secret(), // YouTube Data API v3 の API キー
    ADMIN_TOKEN: bindings.secret(), // POST /api/admin/sync 用のトークン
    TWITCH_CLIENT_ID: bindings.secret(), // Twitch のアプリの Client ID
    TWITCH_CLIENT_SECRET: bindings.secret(), // Twitch のアプリの Client Secret(ID とともに消すと Twitch は同期しない)
    GITHUB_TOKEN: bindings.secret(), // セトリの点検の Issue を作るトークン(このリポジトリの Issues の読み書きだけを許可)。消すと通知しない
  },
});

export default defineConfig(({ isPreview }) => ({
  // main 以外のブランチの push で Workers Builds が作るプレビュー(cf previews deploy)には、D1 などを渡さない。
  // プレビューは本番のデータベースを読み書きしない(API は動かず、画面の確認だけに使える)。
  // as は、型(Env)を本番の設定に合わせるため
  worker: isPreview ? ({ ...worker, triggers: [], env: {} } as unknown as typeof worker) : worker,
}));
