/**
 * 从 aihot 公开 API 拉取 AI 资讯 → upsert 到 news_items 表
 * 每 30 分钟由 Vercel Cron 调用
 * 附:对新入库条目抓 OG 封面图(存 site_settings KV,失败静默)
 *
 * 2026.12 适配 aihot v2 接口:
 * - 旧域名 aihot.virxact.com/api/public/* 已于 2026-10-31 停用(301 失效)
 * - 新地址 aihot.news/api/v1/items:无分页参数,默认返回 selected 窗口 7d 的 50 条
 * - 字段变化: url→links.original, permalink→links.aihot, source→{name} 对象, 新增 originalTitle/reason
 */
import { db, newsItems } from '@/db';
import { sql, inArray } from 'drizzle-orm';
import { fetchOgImages } from '@/lib/fetchers/og-image';

const AIHOT_V1 = 'https://aihot.news/api/v1/items';

interface AihotItemV2 {
  id: string;
  title: string;
  originalTitle?: string;
  summary?: string;
  publishedAt: string;
  discoveredAt?: string;
  score?: number;
  category?: string;
  selected?: boolean;
  source?: { name?: string } | string;
  links?: { original?: string; aihot?: string };
  reason?: string;
}

/** 规范化 source(新接口是 {name} 对象,兼容旧字符串) */
function sourceName(s: AihotItemV2['source']): string | null {
  if (!s) return null;
  if (typeof s === 'string') return s;
  return s.name || null;
}

/** 拉一个窗口的条目(window: 24h | 7d) */
async function fetchWindow(window: '24h' | '7d'): Promise<AihotItemV2[]> {
  const url = `${AIHOT_V1}?window=${window}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (ai-lens-fetcher)' },
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`aihot v1 ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const data = (await res.json()) as { items?: AihotItemV2[] };
  return data.items || [];
}

export async function fetchAndStoreNews() {
  // 两个窗口合并(24h 保新鲜,7d 保覆盖),按 id 去重
  const results = await Promise.allSettled([fetchWindow('24h'), fetchWindow('7d')]);
  const seen = new Set<string>();
  const items: AihotItemV2[] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const it of r.value) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        items.push(it);
      }
    }
  }
  if (results.every((r) => r.status === 'rejected')) throw new Error('aihot v1 全部窗口失败');
  items.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

  if (items.length === 0) return { total: 0, inserted: 0, covers: 0 };

  const rows = items.map((it) => ({
    id: it.id,
    title: it.title,
    url: it.links?.original || it.links?.aihot || null,
    permalink: it.links?.aihot || null,
    summary: it.summary || null,
    source: sourceName(it.source),
    category: it.category || null,
    score: it.score ?? 50,
    publishedAt: new Date(it.publishedAt),
    fetchedAt: new Date(),
  }));

  // 识别新条目(封面对象只给新条目,避免重复抓)
  const ids = rows.map((r) => r.id);
  const existingRows = await db.select({ id: newsItems.id }).from(newsItems).where(inArray(newsItems.id, ids));
  const existing = new Set(existingRows.map((r) => r.id));
  const fresh = rows.filter((r) => !existing.has(r.id) && r.url);

  // Upsert:主键冲突时更新可变字段
  await db
    .insert(newsItems)
    .values(rows)
    .onConflictDoUpdate({
      target: newsItems.id,
      set: {
        title: sql`excluded.title`,
        summary: sql`excluded.summary`,
        score: sql`excluded.score`,
        fetchedAt: sql`excluded.fetched_at`,
      },
    });

  // 新条目抓封面图(并发 4 · 单条 4s 超时 · 最多 6 条/run,防止 cron/news 撞 60s 函数上限)· 失败静默
  let covers = 0;
  if (fresh.length > 0) {
    try {
      covers = await fetchOgImages(fresh.map((r) => ({ id: r.id, url: r.url! })), 6);
    } catch {
      covers = 0;
    }
  }

  return { total: rows.length, inserted: fresh.length, covers };
}
