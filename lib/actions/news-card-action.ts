'use server';

/**
 * 卡片按需加载/生成 · 供 CardBody(client)在卡片未缓存时调用
 * 缓存命中直接返回;未命中现场生成(智谱免费主力)· 不阻塞页面首屏。
 */
import { headers } from 'next/headers';
import { db, siteSettings } from '@/db';
import { eq, sql } from 'drizzle-orm';
import { createHash } from 'crypto';
import { getNewsCard, ensureNewsCards, getDeepAnalysis, ensureDeepAnalysis } from '@/lib/ai/news-card';
import type { NewsCardDims } from '@/db';

export async function loadNewsCard(id: string): Promise<{ tldr: string; dims: NewsCardDims } | null> {
  let card = await getNewsCard(id);
  if (!card) {
    try {
      await ensureNewsCards([id]);
      card = await getNewsCard(id);
    } catch {
      return null;
    }
  }
  return card;
}

// ---- AI 生成预算 · 数据库原子计数(防套用)----
// 内存限流在 serverless 重启/多实例下会失效,改用 site_settings KV 原子计数:
//   ai_parse:global:{yyyyMMddHH} → 全站每小时上限 30 次生成
//   ai_parse:ip:{ipHash}:{yyyyMMddHH} → 单 IP 每小时上限 3 次生成
// 缓存命中不计入。三层:单篇(内存) → 单 IP(DB) → 全站(DB)。
const RATE_ITEM = 6;          // 单篇每小时(内存)
const RATE_IP_HOUR = 3;       // 单 IP 每小时(DB)
const RATE_GLOBAL_HOUR = 30;  // 全站每小时(DB)
const HOUR_KEY = () => {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间
  return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0') + String(d.getUTCHours()).padStart(2, '0');
};

const rateItem = new Map<string, number[]>();

function itemRateOK(id: string): boolean {
  const now = Date.now();
  const arr = (rateItem.get(id) || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= RATE_ITEM) { rateItem.set(id, arr); return false; }
  arr.push(now);
  rateItem.set(id, arr);
  return true;
}

/** KV 原子自增并返回新值(超上限时不自增直接拒绝,保护真调用) */
async function bumpCounter(key: string, cap: number): Promise<number> {
  const [row] = await db
    .insert(siteSettings)
    .values({ key, value: '1' })
    .onConflictDoUpdate({
      target: siteSettings.key,
      set: { value: sql`(COALESCE(${siteSettings.value}, '0')::int + 1)::text`, updatedAt: new Date() },
    })
    .returning({ value: siteSettings.value });
  const n = parseInt(row?.value || '0', 10);
  return n; // 可能 > cap:自增语义,由调用方用 n<=cap 判断是否放行
}

async function budgetOK(ipHash: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const hourKey = HOUR_KEY();
  try {
    const globalN = await bumpCounter(`ai_parse:global:${hourKey}`, RATE_GLOBAL_HOUR);
    if (globalN > RATE_GLOBAL_HOUR) return { ok: false, reason: '本小时的解析额度已用完,请稍后再试' };
    const ipN = await bumpCounter(`ai_parse:ip:${ipHash}:${hourKey}`, RATE_IP_HOUR);
    if (ipN > RATE_IP_HOUR) return { ok: false, reason: '你的解析请求太频繁了,每小时最多 3 次,请稍后再试' };
    return { ok: true };
  } catch {
    // 计数失败放行(可用性优先,限流是防护不是核心链路)
    return { ok: true };
  }
}

async function getIpHash(): Promise<string> {
  try {
    const h = await headers();
    const ip = (h.get('x-forwarded-for') || '').split(',')[0].trim() || h.get('x-real-ip') || 'unknown';
    return createHash('sha256').update(ip).digest('hex').slice(0, 24);
  } catch {
    return 'unknown';
  }
}

/**
 * 获取或生成一条资讯的深度解析
 * - 缓存命中秒回(不限流);未命中现场生成(约 20-40s)
 * - 限流三层:单篇内存 6 次/h · 单 IP(DB) 3 次/h · 全站(DB) 30 次/h
 */
export async function loadDeepAnalysis(
  id: string,
): Promise<{ ok: true; markdown: string; cached: boolean } | { ok: false; error: string }> {
  // 缓存命中 → 直接返回
  try {
    const cached = await getDeepAnalysis(id);
    if (cached) return { ok: true, markdown: cached, cached: true };
  } catch {
    return { ok: false, error: '读取失败,请重试' };
  }

  if (!itemRateOK(id)) {
    return { ok: false, error: '这篇的解析请求太频繁了,请稍后再试' };
  }

  const budget = await budgetOK(await getIpHash());
  if (!budget.ok) return { ok: false, error: budget.reason };

  const r = await ensureDeepAnalysis(id);
  if ('error' in r) return { ok: false, error: r.error };
  return { ok: true, markdown: r.markdown, cached: false };
}
