import { TOPIC_WINDOW_DAYS } from './cluster';
import type { Env, NewsCategory } from './types';

/**
 * Rolling retention, so the D1 database never fills up again (it hit the
 * 500 MB free-plan limit on 2026-12-09 and every write after that failed).
 *
 * Two rules, both run once an hour before ingest, so they still run when a
 * full database makes ingest fail:
 *
 * 1. Vector pruning. Embedding vectors (~19 KB each as JSON) were ~88% of the
 *    database. They are only read for topics updated within
 *    TOPIC_WINDOW_DAYS, so once a topic has been idle for
 *    VECTOR_RETENTION_DAYS its vectors are emptied to '[]'. Headlines,
 *    articles and the public API are unaffected.
 *
 * 2. Per-category topic cap. Each category keeps its newest N topics (by
 *    last_updated_at). When new topics push a category over its cap, the
 *    oldest topics are deleted together with their thread entries and
 *    articles. Topics still inside the matching window are never deleted.
 */

/** Newest topics kept per category. Roughly three months each at the Sep-Dec 2026 ingest rate. */
export const KEEP_TOPICS_PER_CATEGORY: Record<NewsCategory, number> = {
  international: 8000, // ~94 new topics/day -> ~85 days
  national: 4000, // ~38/day -> ~105 days
  state: 4000, // ~40/day -> ~100 days
  district: 2000, // ~19/day -> ~105 days
  city: 1000, // ~9/day -> ~110 days
};

/** Must stay above TOPIC_WINDOW_DAYS: a topic's vectors are only read while it is inside that window. */
export const VECTOR_RETENTION_DAYS = TOPIC_WINDOW_DAYS + 3;

/** Bounds each run's row writes and bound parameters (D1 allows 100 per statement). */
const MAX_TOPICS_DELETED_PER_CATEGORY_PER_RUN = 50;
const MAX_TOPICS_VECTOR_PRUNED_PER_RUN = 500;

const CATEGORIES = Object.keys(KEEP_TOPICS_PER_CATEGORY) as NewsCategory[];

/** Runs on the first cron tick of each hour; counting a category reads every topic in it, so hourly keeps D1 reads low. */
export function isRetentionTick(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() < 5;
}

export async function runRetention(env: Env, now: Date): Promise<void> {
  try {
    await pruneVectors(env.DB, now);
  } catch (error) {
    console.error('[news-retention] vector pruning failed:', error instanceof Error ? error.message : String(error));
  }
  for (const category of CATEGORIES) {
    try {
      await trimCategory(env.DB, category, now);
    } catch (error) {
      console.error(`[news-retention] ${category} trim failed:`, error instanceof Error ? error.message : String(error));
    }
  }
}

export async function pruneVectors(db: D1Database, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - VECTOR_RETENTION_DAYS * 86_400_000).toISOString();
  // Same subquery in both statements; the batch runs as one transaction and the
  // first statement does not touch `topics`, so both see the same topic set.
  // The `centroid_json <> '[]'` term matches the partial index from migration 0004.
  const idleTopics = `SELECT id FROM topics WHERE centroid_json <> '[]' AND last_updated_at < ?
                      ORDER BY last_updated_at LIMIT ${MAX_TOPICS_VECTOR_PRUNED_PER_RUN}`;
  const [, topics] = await db.batch([
    db.prepare(`UPDATE thread_entries SET vector_json = '[]' WHERE vector_json <> '[]' AND topic_id IN (${idleTopics})`).bind(cutoff),
    db.prepare(`UPDATE topics SET centroid_json = '[]' WHERE id IN (${idleTopics})`).bind(cutoff),
  ]);
  return topics?.meta.changes ?? 0;
}

export async function trimCategory(db: D1Database, category: NewsCategory, now: Date): Promise<number> {
  const keep = KEEP_TOPICS_PER_CATEGORY[category];
  const row = await db.prepare('SELECT COUNT(*) AS total FROM topics WHERE category = ?').bind(category).first<{ total: number }>();
  const excess = (row?.total ?? 0) - keep;
  if (excess <= 0) return 0;

  const windowStart = new Date(now.getTime() - TOPIC_WINDOW_DAYS * 86_400_000).toISOString();
  const { results } = await db
    .prepare('SELECT id FROM topics WHERE category = ? AND last_updated_at < ? ORDER BY last_updated_at ASC LIMIT ?')
    .bind(category, windowStart, Math.min(excess, MAX_TOPICS_DELETED_PER_CATEGORY_PER_RUN))
    .all<{ id: string }>();
  const ids = results.map((r) => r.id);
  if (ids.length === 0) return 0;

  // Children first: articles and thread_entries reference topics.
  const placeholders = ids.map(() => '?').join(', ');
  await db.batch([
    db.prepare(`DELETE FROM articles WHERE topic_id IN (${placeholders})`).bind(...ids),
    db.prepare(`DELETE FROM thread_entries WHERE topic_id IN (${placeholders})`).bind(...ids),
    db.prepare(`DELETE FROM topics WHERE id IN (${placeholders})`).bind(...ids),
  ]);
  return ids.length;
}
