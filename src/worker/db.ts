import { normalizeForSearch, songKey } from '../shared/search';
import { isRecommendedPlaylist } from '../shared/playlist';
import { MORNING_MANUAL_VOICES } from './morning-manual';
import { toIsoSeconds } from './time';
import type {
  CalendarEvent,
  Clip,
  ClipPage,
  ClipSort,
  Channel,
  EventFilter,
  LiveStatus,
  MatchedSong,
  SongHistory,
  SongHistoryEntry,
  SongHistoryStream,
  MembersFilter,
  MorningCommentPage,
  Platform,
  Playlist,
  PlaylistDetail,
  SearchPage,
  Setlist,
  VideoListCounts,
  VideoListPage,
  VideoType,
} from '../shared/types';

export type BackfillStage = 'uploads' | 'shorts' | 'done';

export interface ChannelRow {
  id: string;
  title: string;
  icon_url: string | null;
  color: string;
  enabled: number;
  sort_order: number;
  backfill_stage: BackfillStage;
  backfill_page_token: string | null;
  backfilled_at: string | null;
  description: string | null;
  custom_url: string | null;
  banner_url: string | null;
  subscriber_count: number | null;
  video_count: number | null;
  label: string | null;
  profile_updated_at: string | null;
  playlists_synced_at: string | null;
  premieres_page_token: string | null;
  premieres_scanned_at: string | null;
  members_page_token: string | null;
  members_scanned_at: string | null;
  synced_at: string | null;
  twitch_login: string | null;
  twitch_user_id: string | null;
  twitch_follower_count: number | null;
  twitch_profile_updated_at: string | null;
  twitch_synced_at: string | null;
  twitch_clips_synced_at: string | null;
  twitch_clips_cursor: string | null;
  twitch_clips_backfilled_at: string | null;
  songlist_talent: string | null;
}

export interface VideoRow {
  id: string;
  channel_id: string;
  type: VideoType;
  live_status: LiveStatus | null;
  title: string;
  thumbnail_url: string | null;
  duration_sec: number | null;
  event_at: string;
  ended_at: string | null;
  published_at: string;
}

/** 書き込み用の行。listed_premiere は列ではなく、upsert で種別を決めるのに使う */
export interface VideoWriteRow extends VideoRow {
  /** UULF / UUMF に含まれることを確かめたプレミア公開 */
  listed_premiere: boolean;
}

/** DB から読み出した行。members_only は markMembersOnly でだけ立てるので、書き込み用の VideoRow には含めない */
interface StoredVideoRow extends VideoRow {
  members_only: number;
  platform: Platform;
  twitch_video_id: string | null;
  unavailable_at: string | null;
  unlisted: number;
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');
/** 番号付きのプレースホルダ(?3,?4,…)。from は最初の番号(前に別の値を ?1・?2 で渡すとき) */
const numberedPlaceholders = (n: number, from: number) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(',');

export function toChannel(row: ChannelRow): Channel {
  return {
    id: row.id,
    title: row.title,
    label: row.label,
    iconUrl: row.icon_url,
    color: row.color,
    description: row.description,
    customUrl: row.custom_url,
    bannerUrl: row.banner_url,
    subscriberCount: row.subscriber_count,
    videoCount: row.video_count,
    twitchLogin: row.twitch_login,
    twitchFollowerCount: row.twitch_follower_count,
    songlistTalent: row.songlist_talent,
  };
}

function toEvent(row: StoredVideoRow): CalendarEvent {
  // プレミア公開は type = 'video' のまま live_status で状態を追跡している。画面には通常の動画として返す
  const isLive = row.type === 'live';
  return {
    id: row.id,
    channelId: row.channel_id,
    platform: row.platform,
    twitchVideoId: row.twitch_video_id,
    unavailableAt: row.unavailable_at,
    unlisted: row.unlisted === 1,
    type: row.type,
    liveStatus: isLive ? row.live_status : null,
    title: row.title,
    thumbnailUrl: row.thumbnail_url,
    durationSec: row.duration_sec,
    eventAt: row.event_at,
    endedAt: isLive ? row.ended_at : null,
    publishedAt: row.published_at,
    membersOnly: row.members_only === 1,
  };
}

export async function listEnabledChannels(db: D1Database): Promise<ChannelRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM channels WHERE enabled = 1 ORDER BY sort_order, id')
    .all<ChannelRow>();
  return results;
}

export interface ChannelProfile {
  title: string;
  iconUrl: string | null;
  description: string | null;
  customUrl: string | null;
  bannerUrl: string | null;
  subscriberCount: number | null;
  videoCount: number | null;
}

export async function updateChannelProfile(db: D1Database, id: string, p: ChannelProfile, now: string) {
  await db
    .prepare(
      `UPDATE channels
          SET title = ?, icon_url = ?, description = ?, custom_url = ?, banner_url = ?,
              subscriber_count = ?, video_count = ?, profile_updated_at = ?
        WHERE id = ?`,
    )
    .bind(p.title, p.iconUrl, p.description, p.customUrl, p.bannerUrl, p.subscriberCount, p.videoCount, now, id)
    .run();
}

export async function saveBackfillProgress(
  db: D1Database,
  id: string,
  stage: BackfillStage,
  pageToken: string | null,
  now: string,
) {
  await db
    .prepare(
      `UPDATE channels
          SET backfill_stage = ?, backfill_page_token = ?, synced_at = ?,
              backfilled_at = CASE WHEN ? = 'done' THEN ? ELSE backfilled_at END
        WHERE id = ?`,
    )
    .bind(stage, pageToken, now, stage, now, id)
    .run();
}

/**
 * 一度だけの補正(premieres = プレミア公開の判定、members = メンバー限定の取り込み)の進み具合を残す。
 * pageToken が null なら最後まで見たので、終わった日時を入れる
 */
export async function saveScanProgress(db: D1Database, id: string, scan: 'premieres' | 'members', pageToken: string | null, now: string) {
  // 列の名前は scan から決める(利用者の入力は入らない)
  await db
    .prepare(
      `UPDATE channels
          SET ${scan}_page_token = ?,
              ${scan}_scanned_at = CASE WHEN ? IS NULL THEN ? ELSE ${scan}_scanned_at END
        WHERE id = ?`,
    )
    .bind(pageToken, pageToken, now, id)
    .run();
}

/**
 * 書き込みをまとめて 1 回の batch() で行う(null は飛ばす)。
 * D1 の呼び出し回数は 1 回の実行あたりの予算(RequestBudget)に数えるので、書き込みはできるだけまとめる
 */
export async function writeBatch(db: D1Database, stmts: (D1PreparedStatement | null)[]) {
  const list = stmts.filter((s): s is D1PreparedStatement => s !== null);
  if (list.length > 0) await db.batch(list);
}

export function markChannelSyncedStmt(db: D1Database, id: string, now: string) {
  return db.prepare('UPDATE channels SET synced_at = ? WHERE id = ?').bind(now, id);
}

export async function findExistingVideoIds(db: D1Database, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { results } = await db
    .prepare(`SELECT id FROM videos WHERE id IN (${placeholders(ids.length)})`)
    .bind(...ids)
    .all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

/**
 * チャンネルに、since 以降に公開されたライブ以外の動画があるか。
 * 公開されたばかりのショートは、ショートの一覧(UUSH)に載るのが遅れて、いったん動画として登録されることがある。
 * 公開からしばらくのあいだは、種別を確かめ直すために使う
 */
export async function hasRecentUpload(db: D1Database, channelId: string, since: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM videos
        WHERE channel_id = ? AND platform = 'youtube' AND type != 'live' AND published_at >= ?
        LIMIT 1`,
    )
    .bind(channelId, since)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * 開始・終了を細かく見る配信(全チャンネル)。配信中のものと、開始の予定が from〜to にある配信予定。
 * 何か月も先の予定で置かれている待機所は、始まる時刻が近づくまで入らない
 */
export async function findLivesToWatch(db: D1Database, from: string, to: string, limit: number) {
  const { results } = await db
    .prepare(
      `SELECT id FROM videos
        WHERE platform = 'youtube'
          AND (live_status = 'live' OR (live_status = 'upcoming' AND event_at >= ? AND event_at <= ?))
        ORDER BY event_at
        LIMIT ?`,
    )
    .bind(from, to, limit)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** 状態が変わりうる YouTube のライブ(予定・配信中)の ID。Twitch の配信は videos.list に返ってこないので含めない */
export async function findActiveLives(db: D1Database, channelId: string) {
  const { results } = await db
    .prepare(
      `SELECT id, live_status FROM videos
        WHERE channel_id = ? AND platform = 'youtube' AND live_status IN ('upcoming', 'live')`,
    )
    .bind(channelId)
    .all<{ id: string; live_status: 'upcoming' | 'live' }>();
  return results;
}

/**
 * 配信中に返ってこなくなった(配信のあとすぐ非公開・削除された)配信を、記録を残して再生できないものにする。
 * 再び公開されたら、再生できるかの確認(checkAvailability)で元に戻る
 */
export function markVanishedLivesStmt(db: D1Database, ids: string[], now: string) {
  if (ids.length === 0) return null;
  return db
    .prepare(
      `UPDATE videos
          SET live_status = 'ended', ended_at = COALESCE(ended_at, ?1), unavailable_at = ?1, missing_count = 2,
              availability_checked_at = ?1, updated_at = ?1
        WHERE id IN (${numberedPlaceholders(ids.length, 2)})`,
    )
    .bind(now, ...ids);
}

/** 再生できるかを確認する YouTube の動画。まだ確認していないもの、最後の確認が before より前のものを、古い順に */
export async function findAvailabilityTargets(db: D1Database, before: string, limit: number) {
  const { results } = await db
    .prepare(
      `SELECT id, unavailable_at FROM videos
        WHERE platform = 'youtube' AND (live_status IS NULL OR live_status = 'ended')
          AND (availability_checked_at IS NULL OR availability_checked_at < ?)
        ORDER BY availability_checked_at
        LIMIT ?`,
    )
    .bind(before, limit)
    .all<{ id: string; unavailable_at: string | null }>();
  return results;
}

/**
 * 再生できるかの確認の結果を残す。返ってきたものは再生できる(限定公開かどうかも残す)。
 * 返ってこなかったものは、2 回続いたら再生できないとみなす。1 回目は確認した日時を進めず、次の実行でもう一度確認する
 */
export function availabilityStmts(
  db: D1Database,
  r: { publicIds: string[]; unlistedIds: string[]; missingIds: string[] },
  now: string,
): (D1PreparedStatement | null)[] {
  const found = (ids: string[], unlisted: number) =>
    ids.length === 0
      ? null
      : db
          .prepare(
            `UPDATE videos
                SET unavailable_at = NULL, missing_count = 0, unlisted = ?1, availability_checked_at = ?2
              WHERE id IN (${numberedPlaceholders(ids.length, 3)})`,
          )
          .bind(unlisted, now, ...ids);
  const missing =
    r.missingIds.length === 0
      ? null
      : db
          .prepare(
            `UPDATE videos
                SET missing_count = missing_count + 1,
                    unavailable_at = CASE WHEN missing_count >= 1 THEN COALESCE(unavailable_at, ?1) ELSE unavailable_at END,
                    availability_checked_at = CASE WHEN missing_count >= 1 THEN ?1 ELSE availability_checked_at END
              WHERE id IN (${numberedPlaceholders(r.missingIds.length, 2)})`,
          )
          .bind(now, ...r.missingIds);
  return [found(r.publicIds, 0), found(r.unlistedIds, 1), missing];
}

/**
 * YouTube で変わったタイトルを反映する(検索用の列も)。同じタイトルの行は書き換えない
 * (updated_at は iCal の LAST-MODIFIED に使うので、変わったときだけ進める)
 */
export function updateTitlesStmt(db: D1Database, videos: { id: string; title: string }[], now: string) {
  if (videos.length === 0) return null;
  // 1 つの UPDATE 文でまとめて書き込めるよう、JSON で渡す
  const values = JSON.stringify(videos.map((v) => ({ id: v.id, title: v.title, search: normalizeForSearch(v.title) })));
  return db
    .prepare(
      `UPDATE videos SET title = n.title, search_title = n.search, updated_at = ?2
         FROM (SELECT value ->> '$.id' AS id, value ->> '$.title' AS title, value ->> '$.search' AS search
                 FROM json_each(?1)) AS n
        WHERE videos.id = n.id AND videos.title IS NOT n.title`,
    )
    .bind(values, now);
}

export function upsertVideoStmts(db: D1Database, rows: VideoWriteRow[], now: string): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  const stmt = db.prepare(
    `INSERT INTO videos (id, channel_id, type, live_status, title, search_title, thumbnail_url, duration_sec,
                         event_at, ended_at, published_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       -- UUSH で判定済みのショートは、通常の再取得で 'video' に戻さない。
       -- プレミア公開(type = 'video' かつ live_status あり)も、公開後の再取得で 'live' に戻さない。
       -- ライブとして登録済みのものは、長さだけでプレミア公開に変えない(配信の終わった直後に長さが入ることがある)。
       -- UULF / UUMF に含まれると分かったとき(?13 = 1)だけ動画にする
       type          = CASE
                         WHEN videos.type = 'short' AND excluded.type = 'video' THEN 'short'
                         WHEN videos.type = 'video' AND videos.live_status IS NOT NULL AND excluded.type = 'live' THEN 'video'
                         WHEN videos.type = 'live' AND excluded.type = 'video' AND excluded.live_status IS NOT NULL
                              AND ?13 = 0 THEN 'live'
                         ELSE excluded.type
                       END,
       live_status   = excluded.live_status,
       title         = excluded.title,
       search_title  = excluded.search_title,
       thumbnail_url = excluded.thumbnail_url,
       duration_sec  = excluded.duration_sec,
       event_at      = excluded.event_at,
       ended_at      = excluded.ended_at,
       published_at  = excluded.published_at,
       updated_at    = excluded.updated_at`,
  );
  return rows.map((r) =>
    stmt.bind(
      r.id, r.channel_id, r.type, r.live_status, r.title, normalizeForSearch(r.title), r.thumbnail_url,
      r.duration_sec, r.event_at, r.ended_at, r.published_at, now, r.listed_premiere ? 1 : 0,
    ),
  );
}

/** search_title が空の行(列を追加する前に登録したもの)を埋める。1 回あたり limit 件まで */
export async function fillSearchTitles(db: D1Database, limit: number): Promise<number> {
  const { results } = await db
    .prepare('SELECT id, title FROM videos WHERE search_title IS NULL LIMIT ?')
    .bind(limit)
    .all<{ id: string; title: string }>();
  if (results.length === 0) return 0;
  // { id: 正規化したタイトル } を JSON で渡し、1 つの UPDATE 文でまとめて書き込む
  const values = JSON.stringify(Object.fromEntries(results.map((r) => [r.id, normalizeForSearch(r.title)])));
  await db
    .prepare(
      `UPDATE videos SET search_title = (SELECT value FROM json_each(?1) WHERE key = videos.id)
        WHERE id IN (SELECT key FROM json_each(?1))`,
    )
    .bind(values)
    .run();
  return results.length;
}

export function markShortsStmt(db: D1Database, ids: string[]) {
  if (ids.length === 0) return null;
  return db
    .prepare(`UPDATE videos SET type = 'short' WHERE type = 'video' AND id IN (${placeholders(ids.length)})`)
    .bind(...ids);
}

/** UULF に含まれるライブ扱いの動画はプレミア公開なので、動画に分類し直す */
export function markPremieresStmt(db: D1Database, ids: string[]) {
  if (ids.length === 0) return null;
  return db
    .prepare(`UPDATE videos SET type = 'video' WHERE type = 'live' AND id IN (${placeholders(ids.length)})`)
    .bind(...ids);
}

export function markMembersOnlyStmt(db: D1Database, ids: string[]) {
  if (ids.length === 0) return null;
  return db
    .prepare(`UPDATE videos SET members_only = 1 WHERE members_only = 0 AND id IN (${placeholders(ids.length)})`)
    .bind(...ids);
}

export function deleteVideosStmt(db: D1Database, ids: string[]) {
  if (ids.length === 0) return null;
  return db.prepare(`DELETE FROM videos WHERE id IN (${placeholders(ids.length)})`).bind(...ids);
}

export interface EventQuery {
  from: string;
  to: string;
  channelIds: string[];
  types: VideoType[];
}

export async function queryEvents(db: D1Database, q: EventQuery): Promise<CalendarEvent[]> {
  const where = ['event_at >= ?', 'event_at < ?'];
  const params: string[] = [q.from, q.to];
  if (q.channelIds.length > 0) {
    where.push(`channel_id IN (${placeholders(q.channelIds.length)})`);
    params.push(...q.channelIds);
  }
  if (q.types.length > 0) {
    where.push(`type IN (${placeholders(q.types.length)})`);
    params.push(...q.types);
  }
  const { results } = await db
    .prepare(`SELECT * FROM videos WHERE ${where.join(' AND ')} ORDER BY event_at LIMIT 2000`)
    .bind(...params)
    .all<StoredVideoRow>();
  return results.map(toEvent);
}

export interface SearchQuery {
  terms: string[];
  channelIds: string[];
  types: VideoType[];
  /** false なら Twitch の配信を除く */
  includeTwitch: boolean;
  /** 前のページの nextCursor。最初のページなら null */
  cursor: string | null;
  limit: number;
}

// ページの区切り。event_at は固定長の ISO 8601、動画 ID に ~ は含まれない
const encodeCursor = (row: Pick<VideoRow, 'event_at' | 'id'>) => `${row.event_at}~${row.id}`;
function decodeCursor(cursor: string): { eventAt: string; id: string } | null {
  const at = cursor.indexOf('~');
  return at > 0 ? { eventAt: cursor.slice(0, at), id: cursor.slice(at + 1) } : null;
}

/**
 * 新しい順(event_at DESC, id DESC)の一覧で、前のページの続きから読む条件を where と params に足す。
 * column は列の前に付ける名前(「v.」など)
 */
function addCursorCondition(where: string[], params: (string | number)[], cursor: string | null, column = '') {
  const c = cursor ? decodeCursor(cursor) : null;
  if (!c) return;
  where.push(`(${column}event_at < ? OR (${column}event_at = ? AND ${column}id < ?))`);
  params.push(c.eventAt, c.eventAt, c.id);
}

/** limit + 1 件読んだ結果を、1 ページ分と、続きがあるか(次のページの cursor)に分ける */
function splitPage<T extends Pick<VideoRow, 'event_at' | 'id'>>(results: T[], limit: number): { rows: T[]; nextCursor: string | null } {
  const rows = results.slice(0, limit);
  return { rows, nextCursor: results.length > limit ? encodeCursor(rows[rows.length - 1]) : null };
}

/**
 * タイトルに全てのキーワード(splitSearchTerms で正規化済み)を含むものを、新しい順に 1 ページ分返す。
 * 最初のページでは、切り替えの単位ごとの件数(種別・Twitch の絞り込み前)も数える。
 * Twitch の配信は twitch に数え、live には入れない
 */
export async function searchEvents(db: D1Database, q: SearchQuery): Promise<SearchPage> {
  // それぞれの語が、タイトルかセトリ(曲名・アーティスト)のどこかにあれば一致とする。
  // LIKE ではなく instr で探す(D1 の LIKE はパターンが 50 バイトまでで、日本語 17 文字以上の語がエラーになる。
  // % と _ をエスケープする必要もない)。search_title がまだ空の行は、元のタイトルを小文字にして探す
  const match = q.terms.map(
    () => `(instr(COALESCE(v.search_title, lower(v.title)), ?) > 0 OR instr(s.search_songs, ?) > 0)`,
  );
  const matchParams: string[] = q.terms.flatMap((t) => [t, t]);
  if (q.channelIds.length > 0) {
    match.push(`v.channel_id IN (${placeholders(q.channelIds.length)})`);
    matchParams.push(...q.channelIds);
  }

  const where = [...match];
  const params: (string | number)[] = [...matchParams];
  if (q.types.length > 0) {
    where.push(`v.type IN (${placeholders(q.types.length)})`);
    params.push(...q.types);
  }
  if (!q.includeTwitch) where.push(`v.platform != 'twitch'`);
  addCursorCondition(where, params, q.cursor, 'v.');

  const pageStmt = db
    .prepare(
      `SELECT v.*, s.songs AS setlist_songs
         FROM videos v LEFT JOIN setlists s ON s.video_id = v.id
        WHERE ${where.join(' AND ')} ORDER BY v.event_at DESC, v.id DESC LIMIT ?`,
    )
    .bind(...params, q.limit + 1);
  const countStmt = db
    .prepare(
      `SELECT CASE WHEN v.platform = 'twitch' THEN 'twitch' ELSE v.type END AS filter, COUNT(*) AS n
         FROM videos v LEFT JOIN setlists s ON s.video_id = v.id
        WHERE ${match.join(' AND ')} GROUP BY filter`,
    )
    .bind(...matchParams);

  const [page, countRows] = await Promise.all([
    pageStmt.all<StoredVideoRow & { setlist_songs: string | null }>(),
    q.cursor ? null : countStmt.all<{ filter: EventFilter; n: number }>(),
  ]);

  const { rows, nextCursor } = splitPage(page.results, q.limit);
  let counts: Record<EventFilter, number> | undefined;
  if (countRows) {
    counts = { live: 0, video: 0, short: 0, twitch: 0 };
    for (const { filter, n } of countRows.results) counts[filter] = n;
  }
  const events = rows.map((row) => {
    const matchedSongs = row.setlist_songs ? matchSongs(row.setlist_songs, q.terms) : [];
    return matchedSongs.length > 0 ? { ...toEvent(row), matchedSongs } : toEvent(row);
  });
  return { events, nextCursor, counts };
}

export interface VideoListQuery {
  channelIds: string[];
  types: VideoType[];
  members: MembersFilter;
  /** この日時より前のものだけを返す(年月を選んで読み始めるため)。無ければ null */
  before: string | null;
  /** 前のページの nextCursor。最初のページなら null */
  cursor: string | null;
  limit: number;
}

/**
 * 動画の一覧を、新しい順に 1 ページ分返す。キーワードを使わずに全期間をたどるためのもの(ファンサイトのアーカイブなど)。
 * 返すのは YouTube の、配信が終わったものと公開済みのものだけ。配信予定・配信中・公開前のプレミア公開と、
 * 再生できなくなったもの・限定公開は含めない(YouTube で今見られるものとそろえる)。
 * 最初のページでは、種別ごとの件数とメンバー限定の件数(種別・メンバー限定・before の絞り込み前)も数える
 */
export async function listVideos(db: D1Database, q: VideoListQuery): Promise<VideoListPage> {
  // platform = 'youtube' はそのまま書く(idx_videos_youtube_channel は、この条件の部分インデックス)
  const base = [
    `platform = 'youtube'`,
    'unavailable_at IS NULL',
    'unlisted = 0',
    `(live_status IS NULL OR live_status = 'ended')`,
  ];
  const baseParams: string[] = [];
  if (q.channelIds.length > 0) {
    base.push(`channel_id IN (${placeholders(q.channelIds.length)})`);
    baseParams.push(...q.channelIds);
  }

  const where = [...base];
  const params: (string | number)[] = [...baseParams];
  if (q.types.length > 0) {
    where.push(`type IN (${placeholders(q.types.length)})`);
    params.push(...q.types);
  }
  if (q.members === 'only') where.push('members_only = 1');
  if (q.members === 'exclude') where.push('members_only = 0');
  if (q.before) {
    where.push('event_at < ?');
    params.push(q.before);
  }
  addCursorCondition(where, params, q.cursor);

  const pageStmt = db
    .prepare(`SELECT * FROM videos WHERE ${where.join(' AND ')} ORDER BY event_at DESC, id DESC LIMIT ?`)
    .bind(...params, q.limit + 1);
  const countStmt = db
    .prepare(`SELECT type, COUNT(*) AS n, SUM(members_only) AS m FROM videos WHERE ${base.join(' AND ')} GROUP BY type`)
    .bind(...baseParams);

  const [page, countRows] = await Promise.all([
    pageStmt.all<StoredVideoRow>(),
    q.cursor ? null : countStmt.all<{ type: VideoType; n: number; m: number }>(),
  ]);

  const { rows, nextCursor } = splitPage(page.results, q.limit);
  let counts: VideoListCounts | undefined;
  if (countRows) {
    counts = { live: 0, video: 0, short: 0, members: 0 };
    for (const { type, n, m } of countRows.results) {
      counts[type] = n;
      counts.members += m;
    }
  }
  return { events: rows.map(toEvent), nextCursor, counts };
}

/** iCal のフィードに入れる予定の 1 件(ical.ts が VEVENT にする) */
export interface IcalEventRow {
  id: string;
  type: VideoType;
  live_status: LiveStatus | null;
  title: string;
  duration_sec: number | null;
  event_at: string;
  ended_at: string | null;
  updated_at: string;
  members_only: number;
  channel_name: string;
}

/**
 * iCal のフィードに入れる予定。YouTube のライブ(予定・配信中・終了)とプレミア公開(type = 'video' で live_status があるもの)を、
 * 開始が from 以上 to 未満のものだけ、古い順に。channelId が null なら有効なチャンネルすべて。
 * 限定公開と再生できないものは入れない。始まらずに消えた予定枠は、同期のときに行ごと消しているので、ここには出てこない
 */
export async function listIcalEvents(db: D1Database, channelId: string | null, from: string, to: string, limit: number) {
  const where = [
    `v.platform = 'youtube'`,
    `(v.type = 'live' OR (v.type = 'video' AND v.live_status IS NOT NULL))`,
    'v.unavailable_at IS NULL',
    'v.unlisted = 0',
    'v.event_at >= ?',
    'v.event_at < ?',
    'c.enabled = 1',
  ];
  const params: (string | number)[] = [from, to];
  if (channelId !== null) {
    where.push('v.channel_id = ?');
    params.push(channelId);
  }
  const { results } = await db
    .prepare(
      `SELECT v.id, v.type, v.live_status, v.title, v.duration_sec, v.event_at, v.ended_at, v.updated_at, v.members_only,
              COALESCE(NULLIF(c.label, ''), NULLIF(c.title, ''), c.id) AS channel_name
         FROM videos v JOIN channels c ON c.id = v.channel_id
        WHERE ${where.join(' AND ')}
        ORDER BY v.event_at, v.id
        LIMIT ?`,
    )
    .bind(...params, limit)
    .all<IcalEventRow>();
  return results;
}

/**
 * チャンネルの歌唱履歴。YouTube の終わった配信のうち、セトリから曲を読み取れたものを、曲ごとにまとめる。
 * メンバー限定・限定公開・再生できないものは除く(歌った位置から再生できないため)。曲は、最後に歌った日の新しい順
 */
export async function getSongHistory(db: D1Database, channelId: string, now: Date): Promise<SongHistory> {
  const { results } = await db
    .prepare(
      `SELECT v.id, v.title, v.event_at, s.songs
         FROM setlists s JOIN videos v ON v.id = s.video_id
        WHERE v.channel_id = ? AND v.platform = 'youtube' AND v.live_status = 'ended'
          AND v.members_only = 0 AND v.unlisted = 0 AND v.unavailable_at IS NULL
          AND s.songs IS NOT NULL
        ORDER BY v.event_at DESC, v.id DESC`,
    )
    .bind(channelId)
    .all<{ id: string; title: string; event_at: string; songs: string }>();

  const byKey = new Map<string, SongHistoryEntry>();
  const streams: Record<string, SongHistoryStream> = {};
  for (const row of results) {
    let songs: StoredSong[];
    try {
      songs = JSON.parse(row.songs) as StoredSong[];
    } catch {
      continue;
    }
    for (const song of songs) {
      const key = songKey(song.title);
      if (!key) continue;
      const performance = { videoId: row.id, time: song.time ?? null, artist: song.artist ?? null };
      streams[row.id] ??= { title: row.title, eventAt: row.event_at };
      const entry = byKey.get(key);
      // 配信は新しい順に読むので、最初に見つけた回が、いちばん新しい回
      if (!entry) {
        byKey.set(key, { title: song.title, artist: song.artist ?? null, key, count: 1, lastAt: row.event_at, performances: [performance] });
      } else {
        entry.count += 1;
        entry.artist ??= song.artist ?? null;
        entry.performances.push(performance);
      }
    }
  }
  return { songs: [...byKey.values()], streams, updatedAt: toIsoSeconds(now) };
}

/** setlists.songs に保存する 1 曲。time(開始の秒)は読み取りの版 3 から。それより前に保存した行には無い */
export interface StoredSong {
  title: string;
  artist: string | null;
  time?: number;
}

/** 保存してある曲(setlists.songs の JSON)のうち、曲名かアーティストに検索語のどれかを含むもの */
function matchSongs(songsJson: string, terms: string[]): MatchedSong[] {
  let songs: StoredSong[];
  try {
    songs = JSON.parse(songsJson) as StoredSong[];
  } catch {
    return [];
  }
  // 検索の結果には、曲名とアーティストだけを返す(開始の秒は返さない)
  return songs
    .filter((song) => {
      const text = songSearchText(song);
      return terms.some((t) => text.includes(t));
    })
    .map(({ title, artist }) => ({ title, artist }));
}

/** 1 曲分の検索用の文字列。曲名とアーティストをタブで区切る(検索語は空白を含まないので、またいで一致しない) */
const songSearchText = (song: StoredSong) => normalizeForSearch(`${song.title}\t${song.artist ?? ''}`);

/**
 * まだ曲を読み取っていない、または読み取りの規則が変わる前に読み取ったセトリ。
 * 本文は、読み取りが読む maxChars 文字までを返す(読まない分まで受け取らない)
 */
export async function findSetlistsToParse(db: D1Database, version: number, limit: number, maxChars: number) {
  const { results } = await db
    .prepare(
      `SELECT video_id, substr(text, 1, ?) AS text FROM setlists
        WHERE text IS NOT NULL AND (songs_version IS NULL OR songs_version != ?)
        ORDER BY video_id
        LIMIT ?`,
    )
    .bind(maxChars, version, limit)
    .all<{ video_id: string; text: string }>();
  return results;
}

/** 読み取った曲と、検索用にそろえた文字列を保存する */
export function saveSetlistSongsStmt(db: D1Database, videoId: string, songs: StoredSong[], version: number) {
  return db
    .prepare('UPDATE setlists SET songs = ?, search_songs = ?, songs_version = ? WHERE video_id = ?')
    .bind(JSON.stringify(songs), songs.map(songSearchText).join('\n'), version, videoId);
}

/**
 * セトリを確認する配信。まだ確認していないもの、または次に確認する日時を過ぎたものを、歌枠を先に、新しい順に。
 * セトリが見つかったあとも、次に確認する日時があるあいだは確認し直す(より良いコメントに差し替えるため)。
 * タイトルに「歌枠」が無い配信(お知らせや雑談のあとに歌った配信など)は、終了が recentSince 以降のものだけ
 * (過去の配信をさかのぼって確認しない)。確認の途中のもの(次に確認する日時があるもの)は続ける。
 * 最初の確認は、歌枠は notBefore、それ以外は otherNotBefore より前に終わったもの
 */
export async function findSetlistTargets(
  db: D1Database,
  q: { now: string; notBefore: string; otherNotBefore: string; recentSince: string; limit: number },
) {
  const { results } = await db
    .prepare(
      `SELECT v.id, v.channel_id, v.ended_at, v.title LIKE '%歌枠%' AS is_utawaku, s.text IS NOT NULL AS has_setlist,
              s.comment_id AS saved_comment_id, length(s.text) AS saved_chars
         FROM videos v LEFT JOIN setlists s ON s.video_id = v.id
        WHERE v.platform = 'youtube' AND v.type = 'live' AND v.live_status = 'ended' AND v.members_only = 0
          AND v.ended_at IS NOT NULL AND v.unavailable_at IS NULL
          AND (v.title LIKE '%歌枠%' OR v.ended_at >= ?1 OR s.next_check_at IS NOT NULL)
          AND ((s.video_id IS NULL AND v.ended_at <= CASE WHEN v.title LIKE '%歌枠%' THEN ?2 ELSE ?3 END)
               OR s.next_check_at <= ?4)
        ORDER BY is_utawaku DESC, v.ended_at DESC
        LIMIT ?5`,
    )
    .bind(q.recentSince, q.notBefore, q.otherNotBefore, q.now, q.limit)
    .all<{
      id: string;
      channel_id: string;
      ended_at: string;
      /** タイトルに「歌枠」があるか */
      is_utawaku: number;
      /** すでにセトリが保存されているか。保存されていれば、そのコメントの ID と、本文の文字数(コードポイントの数) */
      has_setlist: number;
      saved_comment_id: string | null;
      saved_chars: number | null;
    }>();
  return results;
}

export interface SetlistResult {
  videoId: string;
  comment: { id: string; author: string; text: string } | null;
  checkedAt: string;
  nextCheckAt: string | null;
}

/**
 * 確認の結果を保存する。今回セトリのコメントが見つからなくても、前に見つけたものは残す。
 * 読み取った曲は、コメントが変わったとき(別のコメントになった・書き直された)だけ消して、読み取り直す
 */
export function saveSetlistStmt(db: D1Database, r: SetlistResult) {
  return db
    .prepare(
      `INSERT INTO setlists (video_id, comment_id, author, text, checked_at, next_check_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (video_id) DO UPDATE SET
         comment_id = CASE WHEN excluded.text IS NULL THEN comment_id ELSE excluded.comment_id END,
         author = CASE WHEN excluded.text IS NULL THEN author ELSE excluded.author END,
         text = COALESCE(excluded.text, text),
         checked_at = excluded.checked_at, next_check_at = excluded.next_check_at,
         -- 右辺の列は更新前の値。コメントが変わったら、同じ実行の中で読み取り直す(parseSetlistSongs)
         songs = CASE WHEN excluded.text IS NULL OR excluded.text IS text THEN songs ELSE NULL END,
         search_songs = CASE WHEN excluded.text IS NULL OR excluded.text IS text THEN search_songs ELSE NULL END,
         songs_version = CASE WHEN excluded.text IS NULL OR excluded.text IS text THEN songs_version ELSE NULL END`,
    )
    .bind(r.videoId, r.comment?.id ?? null, r.comment?.author ?? null, r.comment?.text ?? null, r.checkedAt, r.nextCheckAt);
}

/**
 * 再び公開された歌枠のうち、セトリが見つかっていないものを、もう一度確認するようにする。
 * 確認の予定が残っているもの(終了が recentSince 以降)はすぐに、過ぎているものは later に 1 回だけ確認する
 * (非公開のあいだはコメントを書けないので、書かれるのを待つ。すぐに確認して終えると「見つからない」と知らせてしまう)
 */
export function recheckRestoredSetlistsStmt(
  db: D1Database,
  videoIds: string[],
  q: { now: string; recentSince: string; later: string },
) {
  if (videoIds.length === 0) return null;
  return db
    .prepare(
      `INSERT INTO setlists (video_id, checked_at, next_check_at)
       SELECT id, ?1, CASE WHEN ended_at >= ?2 THEN ?1 ELSE ?3 END
         FROM videos
        WHERE type = 'live' AND live_status = 'ended' AND members_only = 0 AND title LIKE '%歌枠%'
          AND ended_at IS NOT NULL AND id IN (${numberedPlaceholders(videoIds.length, 4)})
       ON CONFLICT (video_id) DO UPDATE SET next_check_at = excluded.next_check_at WHERE setlists.text IS NULL`,
    )
    .bind(q.now, q.recentSince, q.later, ...videoIds);
}

export async function getSetlist(db: D1Database, videoId: string): Promise<Setlist | null> {
  const row = await db
    .prepare('SELECT author, text FROM setlists WHERE video_id = ? AND text IS NOT NULL')
    .bind(videoId)
    .first<{ author: string; text: string }>();
  return row ? { author: row.author, text: row.text } : null;
}

// ---------- 朝活のコメント ----------

/** タイトルで朝活の配信を見分ける条件(v. は videos) */
const MORNING_TITLE = `v.title LIKE '%朝活%'`;

/**
 * コメントを確認する朝活の配信。次の確認の日時を過ぎたものと、まだ一度も確認していないもの(過去の配信の取り込み)を、
 * 新しい順に。まだ一度も確認していないものは、配信終了から firstAfter 以上たったものだけ
 */
export async function findMorningTargets(db: D1Database, q: { now: string; firstBefore: string; limit: number }) {
  const { results } = await db
    .prepare(
      `SELECT v.id, v.ended_at
         FROM videos v LEFT JOIN morning_checks m ON m.video_id = v.id
        WHERE v.platform = 'youtube' AND v.type = 'live' AND v.live_status = 'ended' AND v.members_only = 0
          AND v.unlisted = 0 AND v.ended_at IS NOT NULL AND v.unavailable_at IS NULL AND ${MORNING_TITLE}
          AND ((m.video_id IS NULL AND v.ended_at <= ?1) OR m.next_check_at <= ?2)
        ORDER BY v.ended_at DESC
        LIMIT ?3`,
    )
    .bind(q.firstBefore, q.now, q.limit)
    .all<{ id: string; ended_at: string }>();
  return results;
}

/** 1 本の配信で保存するコメントの数の上限(実際は 1〜2 件。1 件ごとに書き込みの文が 1 つ増える) */
export const MORNING_MAX_PER_VIDEO = 10;

export interface MorningCheckResult {
  videoId: string;
  /** 選んだコメント(関連性順)。null なら、今回は読めなかったので保存済みのものを残す */
  comments: { id: string; author: string; authorChannelId: string | null; text: string; likeCount: number }[] | null;
  /**
   * 配信のコメントを全部見られたか。見られたときだけ、保存済みのうち今回選ばなかったものを消す
   * (見られなかった分に、前に選んだコメントが残っているかもしれないので)
   */
  complete: boolean;
  checkedAt: string;
  nextCheckAt: string | null;
}

/**
 * 確認の結果を保存する。コメントが読めたときは、今回選んだものを書き込む。全部見られたときは、その配信の分を
 * 今回選んだものに入れ替える(消された・書き直されたものを反映する)
 */
export function saveMorningCheckStmts(db: D1Database, r: MorningCheckResult): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  if (r.comments) {
    if (r.complete) stmts.push(db.prepare('DELETE FROM morning_comments WHERE video_id = ?').bind(r.videoId));
    r.comments.forEach((c, i) =>
      stmts.push(
        db
          .prepare(
            `INSERT INTO morning_comments (comment_id, video_id, author, author_channel_id, text, like_count, position)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (comment_id) DO UPDATE SET video_id = excluded.video_id, author = excluded.author,
               author_channel_id = excluded.author_channel_id, text = excluded.text,
               like_count = excluded.like_count, position = excluded.position`,
          )
          .bind(c.id, r.videoId, c.author, c.authorChannelId, c.text, c.likeCount, i),
      ),
    );
  }
  if (r.comments && !r.complete) {
    // 書き足したときは、関連性順で上のものから上限の数までを残す(確認のたびに違うコメントが選ばれても増え続けないように)
    stmts.push(
      db
        .prepare(
          `DELETE FROM morning_comments WHERE video_id = ?1 AND comment_id NOT IN (
             SELECT comment_id FROM morning_comments WHERE video_id = ?1 ORDER BY position, comment_id LIMIT ?2)`,
        )
        .bind(r.videoId, MORNING_MAX_PER_VIDEO),
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO morning_checks (video_id, checked_at, next_check_at) VALUES (?, ?, ?)
         ON CONFLICT (video_id) DO UPDATE SET checked_at = excluded.checked_at, next_check_at = excluded.next_check_at`,
      )
      .bind(r.videoId, r.checkedAt, r.nextCheckAt),
  );
  return stmts;
}

export interface MorningCommentQuery {
  channelIds: string[];
  cursor: string | null;
  limit: number;
}

/**
 * 選んだコメントか、目で確かめて足したボイス(morning-manual.ts)がある朝活の配信を、新しい順に 1 ページ分返す。今は見られない配信(非公開・削除・メンバー限定・限定公開)は除く。
 * 配信の ID の一覧を先に 1 ページ分決めてから、そのコメントを読む
 */
export async function listMorningComments(db: D1Database, q: MorningCommentQuery): Promise<MorningCommentPage> {
  const where = [
    `v.platform = 'youtube'`,
    'v.unavailable_at IS NULL',
    'v.members_only = 0',
    'v.unlisted = 0',
    'v.ended_at IS NOT NULL',
    MORNING_TITLE,
    // 目で確かめて足したボイスがある配信は、保存したコメントが無くても返す
    '(EXISTS (SELECT 1 FROM morning_comments c WHERE c.video_id = v.id) OR v.id IN (SELECT value FROM json_each(?)))',
  ];
  const params: (string | number)[] = [JSON.stringify(Object.keys(MORNING_MANUAL_VOICES))];
  if (q.channelIds.length > 0) {
    where.push(`v.channel_id IN (${placeholders(q.channelIds.length)})`);
    params.push(...q.channelIds);
  }
  addCursorCondition(where, params, q.cursor, 'v.');
  const page = await db
    .prepare(
      `SELECT v.id, v.channel_id, v.title, v.event_at, v.ended_at FROM videos v
        WHERE ${where.join(' AND ')} ORDER BY v.event_at DESC, v.id DESC LIMIT ?`,
    )
    .bind(...params, q.limit + 1)
    .all<{ id: string; channel_id: string; title: string; event_at: string; ended_at: string }>();
  const { rows, nextCursor } = splitPage(page.results, q.limit);
  if (rows.length === 0) return { videos: [], nextCursor: null };

  const { results: comments } = await db
    .prepare(
      `SELECT comment_id, video_id, author, author_channel_id, text, like_count FROM morning_comments
        WHERE video_id IN (${placeholders(rows.length)}) ORDER BY video_id, position, comment_id`,
    )
    .bind(...rows.map((r) => r.id))
    .all<{ comment_id: string; video_id: string; author: string; author_channel_id: string | null; text: string; like_count: number }>();
  return {
    videos: rows.map((r) => ({
      videoId: r.id,
      channelId: r.channel_id,
      title: r.title,
      eventAt: r.event_at,
      endedAt: r.ended_at,
      comments: comments
        .filter((c) => c.video_id === r.id)
        .map((c) => ({ id: c.comment_id, author: c.author, authorChannelId: c.author_channel_id, text: c.text, likeCount: c.like_count })),
      manualVoices: [...(MORNING_MANUAL_VOICES[r.id] ?? [])],
    })),
    nextCursor,
  };
}

// ---------- セトリの点検 ----------

export interface SetlistToAudit {
  video_id: string;
  comment_id: string | null;
  text: string | null;
  checked_at: string;
  duration_sec: number | null;
  /** タイトルに「歌枠」があるか */
  is_utawaku: number;
}

/**
 * 点検するセトリ。見つかったセトリと、あきらめた(7 日たっても見つからない)ものを、取得・確認してから
 * まだ点検していない順に。まだ確認を続けているもの(見つかっていない・次の確認がある)は点検しない
 */
export async function findSetlistsToAudit(db: D1Database, limit: number) {
  const { results } = await db
    .prepare(
      `SELECT s.video_id, s.comment_id, s.text, s.checked_at, v.duration_sec, v.title LIKE '%歌枠%' AS is_utawaku
         FROM setlists s JOIN videos v ON v.id = s.video_id
        WHERE (s.audited_at IS NULL OR s.audited_at < s.checked_at)
          AND (s.text IS NOT NULL OR s.next_check_at IS NULL)
        ORDER BY s.checked_at, s.video_id
        LIMIT ?`,
    )
    .bind(limit)
    .all<SetlistToAudit>();
  return results;
}

/** 点検の結果を残す。問題が無ければ行を消し、同じ問題(目印が同じ)なら、知らせた日時はそのまま残す */
export function saveSetlistAuditStmts(
  db: D1Database,
  r: { videoId: string; problems: unknown[]; signature: string; checkedAt: string; now: string },
) {
  const audited = db.prepare('UPDATE setlists SET audited_at = ? WHERE video_id = ?').bind(r.checkedAt, r.videoId);
  if (r.problems.length === 0) {
    return [db.prepare('DELETE FROM setlist_audits WHERE video_id = ?').bind(r.videoId), audited];
  }
  return [
    db
      .prepare(
        `INSERT INTO setlist_audits (video_id, problems, signature, found_at, notified_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT (video_id) DO UPDATE SET
           problems = excluded.problems,
           signature = excluded.signature,
           found_at = CASE WHEN signature = excluded.signature THEN found_at ELSE excluded.found_at END,
           notified_at = CASE WHEN signature = excluded.signature THEN notified_at ELSE NULL END`,
      )
      .bind(r.videoId, JSON.stringify(r.problems), r.signature, r.now),
    audited,
  ];
}

export interface SetlistAuditToNotify {
  video_id: string;
  problems: string;
  title: string;
  channel_title: string;
  event_at: string;
  author: string | null;
  text: string | null;
}

/**
 * まだ知らせていない問題。since 以降にすでに知らせていれば(1 日 1 回まで)、何も返さない。
 * 再生できなくなったものと、セトリが見つからず確認し直すもの(再び公開されたなど)は、まだ知らせない
 */
export async function findSetlistAuditsToNotify(db: D1Database, since: string, limit: number) {
  const { results } = await db
    .prepare(
      `SELECT a.video_id, a.problems, v.title, c.title AS channel_title, v.event_at, s.author, s.text
         FROM setlist_audits a
         JOIN videos v ON v.id = a.video_id
         JOIN channels c ON c.id = v.channel_id
         LEFT JOIN setlists s ON s.video_id = a.video_id
        WHERE a.notified_at IS NULL AND v.unavailable_at IS NULL
          AND (s.text IS NOT NULL OR s.next_check_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM setlist_audits WHERE notified_at >= ?)
        ORDER BY v.event_at
        LIMIT ?`,
    )
    .bind(since, limit)
    .all<SetlistAuditToNotify>();
  return results;
}

export function markSetlistAuditsNotifiedStmts(db: D1Database, videoIds: string[], now: string) {
  return videoIds.map((id) => db.prepare('UPDATE setlist_audits SET notified_at = ? WHERE video_id = ?').bind(now, id));
}

// ---------- 再生リスト ----------

interface PlaylistRow {
  id: string;
  channel_id: string;
  title: string;
  thumbnail_url: string | null;
  item_count: number;
}

const toPlaylist = (row: PlaylistRow): Playlist => ({
  id: row.id,
  channelId: row.channel_id,
  title: row.title,
  thumbnailUrl: row.thumbnail_url,
  itemCount: row.item_count,
  recommended: isRecommendedPlaylist(row.title),
});

/** 並べ替えに使う日時(最後に動画が追加された日時。まだ中身を読んでいなければ、再生リストを作った日時)も読む行 */
type SortablePlaylistRow = PlaylistRow & { last_added_at: string | null; published_at: string | null };

/** おすすめを先頭に、残りは最後に動画が追加された順 */
const sortPlaylists = (rows: SortablePlaylistRow[]): Playlist[] =>
  rows
    .map((r) => ({ playlist: toPlaylist(r), lastAddedAt: r.last_added_at ?? r.published_at ?? '' }))
    .sort(
      (a, b) => Number(b.playlist.recommended) - Number(a.playlist.recommended) || b.lastAddedAt.localeCompare(a.lastAddedAt),
    )
    .map((p) => p.playlist);

export async function listChannelPlaylists(db: D1Database, channelId: string): Promise<Playlist[]> {
  const { results } = await db
    .prepare('SELECT * FROM playlists WHERE channel_id = ? AND item_count > 0')
    .bind(channelId)
    .all<SortablePlaylistRow>();
  return sortPlaylists(results);
}

export async function getPlaylistDetail(db: D1Database, playlistId: string): Promise<PlaylistDetail | null> {
  const [playlist, videos] = await Promise.all([
    db.prepare('SELECT * FROM playlists WHERE id = ?').bind(playlistId).first<PlaylistRow>(),
    db
      .prepare(
        `SELECT v.* FROM playlist_items i JOIN videos v ON v.id = i.video_id
          WHERE i.playlist_id = ? ORDER BY i.position`,
      )
      .bind(playlistId)
      .all<StoredVideoRow>(),
  ]);
  return playlist ? { playlist: toPlaylist(playlist), events: videos.results.map(toEvent) } : null;
}

/** 動画が入っている再生リスト */
export async function listVideoPlaylists(db: D1Database, videoId: string): Promise<Playlist[]> {
  const { results } = await db
    .prepare(
      `SELECT p.* FROM playlist_items i JOIN playlists p ON p.id = i.playlist_id
        WHERE i.video_id = ?`,
    )
    .bind(videoId)
    .all<SortablePlaylistRow>();
  return sortPlaylists(results);
}

export async function listPlaylistIds(db: D1Database, channelId: string): Promise<string[]> {
  const { results } = await db.prepare('SELECT id FROM playlists WHERE channel_id = ?').bind(channelId).all<{ id: string }>();
  return results.map((r) => r.id);
}

/**
 * 再生リストを保存する。本数が変わったものだけ、中身を読み直す(items_synced_at を NULL にする)
 */
export function upsertPlaylistStmt(
  db: D1Database,
  channelId: string,
  p: { id: string; title: string; thumbnailUrl: string | null; itemCount: number; publishedAt: string },
  now: string,
) {
  return db
    .prepare(
      `INSERT INTO playlists (id, channel_id, title, thumbnail_url, item_count, published_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         title = excluded.title,
         thumbnail_url = excluded.thumbnail_url,
         published_at = excluded.published_at,
         updated_at = excluded.updated_at,
         items_synced_at  = CASE WHEN playlists.item_count = excluded.item_count THEN playlists.items_synced_at ELSE NULL END,
         items_page_token = CASE WHEN playlists.item_count = excluded.item_count THEN playlists.items_page_token ELSE NULL END,
         item_count = excluded.item_count`,
    )
    .bind(p.id, channelId, p.title, p.thumbnailUrl, p.itemCount, p.publishedAt, now);
}

export function deletePlaylistsStmt(db: D1Database, ids: string[]) {
  if (ids.length === 0) return null;
  return db.prepare(`DELETE FROM playlists WHERE id IN (${placeholders(ids.length)})`).bind(...ids);
}

export function markPlaylistsSyncedStmt(db: D1Database, channelId: string, now: string) {
  return db.prepare('UPDATE channels SET playlists_synced_at = ? WHERE id = ?').bind(now, channelId);
}

/** 中身を読む必要がある再生リスト(1 件) */
export async function findPendingPlaylist(db: D1Database) {
  return db
    .prepare('SELECT id, items_page_token FROM playlists WHERE items_synced_at IS NULL ORDER BY channel_id, id LIMIT 1')
    .first<{ id: string; items_page_token: string | null }>();
}

/**
 * 再生リストの中身の 1 ページ分を書き込む文。最初のページでは古い中身を消し、最後のページでは読み終わった印を付ける
 */
export function playlistItemsPageStmts(
  db: D1Database,
  playlistId: string,
  page: { items: { videoId: string; position: number; addedAt: string }[]; nextPageToken?: string } | null,
  firstPage: boolean,
  now: string,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  if (firstPage) stmts.push(db.prepare('DELETE FROM playlist_items WHERE playlist_id = ?').bind(playlistId));
  const insert = db.prepare(
    'INSERT OR REPLACE INTO playlist_items (playlist_id, video_id, position, added_at) VALUES (?, ?, ?, ?)',
  );
  for (const i of page?.items ?? []) stmts.push(insert.bind(playlistId, i.videoId, i.position, i.addedAt));
  if (page?.nextPageToken) {
    stmts.push(db.prepare('UPDATE playlists SET items_page_token = ? WHERE id = ?').bind(page.nextPageToken, playlistId));
  } else {
    stmts.push(
      db
        .prepare(
          `UPDATE playlists SET items_page_token = NULL, items_synced_at = ?,
             last_added_at = (SELECT MAX(added_at) FROM playlist_items WHERE playlist_id = ?)
           WHERE id = ?`,
        )
        .bind(now, playlistId, playlistId),
    );
  }
  return stmts;
}

// ---------- Twitch ----------

/** Twitch の行の ID。配信(stream)の ID から作り、配信中の行とアーカイブの行を同じものにする */
export const twitchEventId = (streamId: string) => `twitch:${streamId}`;

export interface TwitchState {
  /** 保存してあるアクセストークン。無ければ null */
  token: { access_token: string; expires_at: string } | null;
  /** 配信中として登録されている Twitch の配信 */
  activeLives: { id: string; channel_id: string }[];
  /** 今もあるかを確認するクリップの ID(まだ確認していないもの、最後の確認が古いものから順に) */
  clipIdsToCheck: string[];
}

/**
 * Twitch の同期の前に必要なものを 1 回の batch で読む。
 * クリップは、最後の確認が clipsCheckedBefore より前のものを clipsLimit 件まで
 */
export async function readTwitchState(db: D1Database, clipsCheckedBefore: string, clipsLimit: number): Promise<TwitchState> {
  const [token, lives, clips] = await db.batch<Record<string, string>>([
    db.prepare('SELECT access_token, expires_at FROM twitch_auth WHERE id = 1'),
    db.prepare(`SELECT id, channel_id FROM videos WHERE platform = 'twitch' AND live_status = 'live'`),
    db
      .prepare('SELECT id FROM twitch_clips WHERE checked_at IS NULL OR checked_at < ? ORDER BY checked_at LIMIT ?')
      .bind(clipsCheckedBefore, clipsLimit),
  ]);
  return {
    token: (token.results[0] as TwitchState['token'] | undefined) ?? null,
    activeLives: lives.results as TwitchState['activeLives'],
    clipIdsToCheck: clips.results.map((r) => r.id),
  };
}

/**
 * クリップが今もあるかの確認の結果を残す。返ってこなかったものは、2 回続いたら一覧から外す(行を消す)。
 * 1 回目は確認した日時を進めず、次の実行でもう一度確認する
 */
export function twitchClipCheckStmts(db: D1Database, foundIds: string[], missingIds: string[], now: string) {
  const stmts: D1PreparedStatement[] = [];
  if (foundIds.length > 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE twitch_clips SET missing_count = 0, checked_at = ?1
            WHERE id IN (${numberedPlaceholders(foundIds.length, 2)})`,
        )
        .bind(now, ...foundIds),
    );
  }
  if (missingIds.length > 0) {
    const list = placeholders(missingIds.length);
    stmts.push(
      db.prepare(`DELETE FROM twitch_clips WHERE missing_count >= 1 AND id IN (${list})`).bind(...missingIds),
      db.prepare(`UPDATE twitch_clips SET missing_count = missing_count + 1 WHERE id IN (${list})`).bind(...missingIds),
    );
  }
  return stmts;
}

export function saveTwitchTokenStmt(db: D1Database, accessToken: string, expiresAt: string) {
  return db
    .prepare(
      `INSERT INTO twitch_auth (id, access_token, expires_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET access_token = excluded.access_token, expires_at = excluded.expires_at`,
    )
    .bind(accessToken, expiresAt);
}

/** トークンが使えなくなったとき(401)に消す。次の実行で取り直す */
export async function clearTwitchToken(db: D1Database) {
  await db.prepare('DELETE FROM twitch_auth').run();
}

export interface TwitchLiveRow {
  streamId: string;
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  startedAt: string;
}

/** 配信中のライブを保存する。配信中のあいだは何度も呼ばれるので、変わったときだけ書き込む */
export function upsertTwitchLiveStmts(db: D1Database, rows: TwitchLiveRow[], now: string): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  const stmt = db.prepare(
    `INSERT INTO videos (id, channel_id, platform, type, live_status, title, search_title, thumbnail_url,
                         event_at, published_at, updated_at)
     VALUES (?, ?, 'twitch', 'live', 'live', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       live_status   = 'live',
       title         = excluded.title,
       search_title  = excluded.search_title,
       thumbnail_url = excluded.thumbnail_url,
       duration_sec  = NULL,
       ended_at      = NULL,
       updated_at    = excluded.updated_at
     WHERE videos.live_status IS NOT 'live' OR videos.title IS NOT excluded.title`,
  );
  return rows.map((r) =>
    stmt.bind(
      twitchEventId(r.streamId), r.channelId, r.title, normalizeForSearch(r.title), r.thumbnailUrl,
      r.startedAt, r.startedAt, now,
    ),
  );
}

/** 配信中の一覧から消えた配信を、配信済みにする。終了日時は、アーカイブがあればその長さで後から直す */
export function endTwitchLivesStmt(db: D1Database, ids: string[], now: string) {
  if (ids.length === 0) return null;
  return db
    .prepare(
      `UPDATE videos SET live_status = 'ended', ended_at = ?, updated_at = ?
        WHERE live_status = 'live' AND id IN (${placeholders(ids.length)})`,
    )
    .bind(now, now, ...ids);
}

/** 配信中の配信に、作られたアーカイブの動画 ID を結び付ける(タイトルなどは配信中の情報を優先する) */
export function linkTwitchArchiveStmt(db: D1Database, streamId: string, videoId: string) {
  return db
    .prepare('UPDATE videos SET twitch_video_id = ?1 WHERE id = ?2 AND twitch_video_id IS NOT ?1')
    .bind(videoId, twitchEventId(streamId));
}

export interface TwitchArchiveRow {
  /** 行の ID(twitchEventId) */
  id: string;
  channelId: string;
  videoId: string;
  title: string;
  thumbnailUrl: string | null;
  durationSec: number | null;
  startedAt: string;
  endedAt: string | null;
}

/**
 * 配信が終わったアーカイブを保存する。配信中に登録した行があれば、開始日時はそのまま残す。
 * 同じ一覧を何度も読むので、変わったときだけ書き込む
 */
export function upsertTwitchArchiveStmts(db: D1Database, rows: TwitchArchiveRow[], now: string): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  const stmt = db.prepare(
    `INSERT INTO videos (id, channel_id, platform, type, live_status, title, search_title, thumbnail_url, duration_sec,
                         event_at, ended_at, published_at, twitch_video_id, updated_at)
     VALUES (?, ?, 'twitch', 'live', 'ended', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       live_status     = 'ended',
       title           = excluded.title,
       search_title    = excluded.search_title,
       thumbnail_url   = COALESCE(excluded.thumbnail_url, videos.thumbnail_url),
       duration_sec    = excluded.duration_sec,
       ended_at        = excluded.ended_at,
       twitch_video_id = excluded.twitch_video_id,
       unavailable_at  = NULL,
       updated_at      = excluded.updated_at
     WHERE videos.live_status IS NOT 'ended'
        OR videos.unavailable_at IS NOT NULL
        OR videos.title IS NOT excluded.title
        OR videos.duration_sec IS NOT excluded.duration_sec
        OR videos.twitch_video_id IS NOT excluded.twitch_video_id
        OR (excluded.thumbnail_url IS NOT NULL AND videos.thumbnail_url IS NOT excluded.thumbnail_url)`,
  );
  return rows.map((r) =>
    stmt.bind(
      r.id, r.channelId, r.title, normalizeForSearch(r.title), r.thumbnailUrl, r.durationSec,
      r.startedAt, r.endedAt, r.startedAt, r.videoId, now,
    ),
  );
}

/**
 * 公開が終わった(一覧から消えた)アーカイブの動画 ID を外し、再生できなくなったことを残す。カレンダーの記録は残す
 */
export function clearExpiredTwitchArchivesStmt(db: D1Database, channelId: string, currentVideoIds: string[], now: string) {
  // 動画 ID は JSON の配列 1 つで渡す(1 つずつ渡すと、アーカイブが 100 本近いチャンネルで D1 の変数の上限 100 個を超える)
  return db
    .prepare(
      `UPDATE videos SET twitch_video_id = NULL, unavailable_at = ?
        WHERE channel_id = ? AND platform = 'twitch' AND twitch_video_id IS NOT NULL
          AND twitch_video_id NOT IN (SELECT value FROM json_each(?))`,
    )
    .bind(now, channelId, JSON.stringify(currentVideoIds));
}

/** Twitch のチャンネルの同期の結果を残す。profile は 1 日 1 回の確認をしたときだけ渡す */
export function markTwitchSyncedStmt(
  db: D1Database,
  channelId: string,
  profile: { userId: string; followerCount: number | null } | null,
  now: string,
) {
  if (!profile) return db.prepare('UPDATE channels SET twitch_synced_at = ? WHERE id = ?').bind(now, channelId);
  return db
    .prepare(
      `UPDATE channels
          SET twitch_user_id = ?, twitch_follower_count = COALESCE(?, twitch_follower_count),
              twitch_profile_updated_at = ?, twitch_synced_at = ?
        WHERE id = ?`,
    )
    .bind(profile.userId, profile.followerCount, now, now, channelId);
}

// ---------- Twitch のクリップ ----------

export interface TwitchClipRow {
  id: string;
  /** 元のアーカイブの動画 ID。無ければ空 */
  videoId: string;
  title: string;
  creatorName: string | null;
  viewCount: number;
  durationSec: number | null;
  thumbnailUrl: string | null;
  createdAt: string;
}

/**
 * クリップを保存し、元の配信に結び付ける。アーカイブの動画 ID があればそれで、無ければ(アーカイブが無い配信)、
 * クリップを作った時刻が配信の開始〜終了に入っている配信に結び付ける。一度結び付いたものは外さない。
 * 同じクリップを何度も読むので、変わったときだけ書き込む
 */
export function upsertTwitchClipStmts(
  db: D1Database,
  channelId: string,
  clips: TwitchClipRow[],
  now: string,
): D1PreparedStatement[] {
  if (clips.length === 0) return [];
  const stmt = db.prepare(
    `INSERT INTO twitch_clips (id, channel_id, event_id, title, creator_name, view_count, duration_sec,
                               thumbnail_url, created_at, updated_at)
     VALUES (?1, ?2,
             CASE WHEN ?3 != ''
               THEN (SELECT id FROM videos WHERE platform = 'twitch' AND twitch_video_id = ?3)
               ELSE (SELECT id FROM videos
                      WHERE platform = 'twitch' AND channel_id = ?2 AND event_at <= ?9
                        AND (ended_at >= ?9 OR live_status = 'live')
                      ORDER BY event_at DESC LIMIT 1)
             END,
             ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (id) DO UPDATE SET
       event_id      = COALESCE(excluded.event_id, twitch_clips.event_id),
       title         = excluded.title,
       view_count    = excluded.view_count,
       thumbnail_url = excluded.thumbnail_url,
       updated_at    = excluded.updated_at
     WHERE twitch_clips.view_count IS NOT excluded.view_count
        OR twitch_clips.title IS NOT excluded.title
        OR (excluded.event_id IS NOT NULL AND twitch_clips.event_id IS NOT excluded.event_id)`,
  );
  return clips.map((c) =>
    stmt.bind(
      c.id, channelId, c.videoId, c.title, c.creatorName, c.viewCount, c.durationSec, c.thumbnailUrl, c.createdAt, now,
    ),
  );
}

/** 最近のクリップを確認した印を付ける */
export function markTwitchClipsSyncedStmt(db: D1Database, channelId: string, now: string) {
  return db.prepare('UPDATE channels SET twitch_clips_synced_at = ? WHERE id = ?').bind(now, channelId);
}

/** 全期間のクリップの読み込みの進み具合を残す。cursor が null なら最後まで読んだ */
export function saveTwitchClipsBackfillStmt(db: D1Database, channelId: string, cursor: string | null, now: string) {
  return db
    .prepare(
      `UPDATE channels
          SET twitch_clips_cursor = ?1,
              twitch_clips_backfilled_at = CASE WHEN ?1 IS NULL THEN ?2 ELSE twitch_clips_backfilled_at END
        WHERE id = ?3`,
    )
    .bind(cursor, now, channelId);
}

interface StoredClipRow {
  id: string;
  channel_id: string;
  event_id: string | null;
  title: string;
  creator_name: string | null;
  view_count: number;
  duration_sec: number | null;
  thumbnail_url: string | null;
  created_at: string;
}

const toClip = (row: StoredClipRow): Clip => ({
  id: row.id,
  channelId: row.channel_id,
  eventId: row.event_id,
  title: row.title,
  creatorName: row.creator_name,
  viewCount: row.view_count,
  durationSec: row.duration_sec,
  thumbnailUrl: row.thumbnail_url,
  createdAt: row.created_at,
});

/** 配信に結び付いたクリップ(再生数の多い順) */
export async function listEventClips(db: D1Database, eventId: string, limit: number): Promise<Clip[]> {
  const { results } = await db
    .prepare('SELECT * FROM twitch_clips WHERE event_id = ? ORDER BY view_count DESC, id LIMIT ?')
    .bind(eventId, limit)
    .all<StoredClipRow>();
  return results.map(toClip);
}

/** チャンネルのクリップの 1 ページ分(配信に結び付いていないものも含む) */
export async function listChannelClips(
  db: D1Database,
  channelId: string,
  sort: ClipSort,
  offset: number,
  limit: number,
): Promise<ClipPage> {
  const order = sort === 'new' ? 'created_at DESC, id' : 'view_count DESC, id';
  const { results } = await db
    .prepare(`SELECT * FROM twitch_clips WHERE channel_id = ? ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(channelId, limit + 1, offset)
    .all<StoredClipRow>();
  return {
    clips: results.slice(0, limit).map(toClip),
    nextOffset: results.length > limit ? offset + limit : null,
  };
}
