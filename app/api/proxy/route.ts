import { NextRequest } from "next/server"

export const dynamic = "force-dynamic"

// ─── Кэш тикеров (чтобы не дублировать запросы от множества клиентов) ───
const tickerCache = new Map<string, { data: any; ts: number }>()
const TICKER_CACHE_TTL = 3_000 // 3 секунды для тикеров (скринер обновляет каждые 3-4 сек)

const ALLOWED_HOSTS = new Set([
  "api.binance.com",
  "data-api.binance.vision",
  "fapi.binance.com",
  "api.bybit.com",
  "stream.bybit.com",
  "www.okx.com",
  "api.hyperliquid.xyz",
  "api.gateio.ws",
])

export async function GET(request: NextRequest) {
  const url = request.nextUrl.searchParams.get("url")
  if (!url) {
    return Response.json({ error: "Missing 'url' parameter" }, { status: 400 })
  }

  // Валидация URL — разрешаем только известные биржевые домены
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return Response.json({ error: "Invalid URL" }, { status: 400 })
  }

  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    return Response.json({ error: `Host not allowed: ${parsed.hostname}` }, { status: 403 })
  }

  // Кэширование тикеров (самые частые запросы)
  const isTicker = url.includes("ticker") || url.includes("premiumIndex")
  if (isTicker) {
    const cached = tickerCache.get(url)
    if (cached && Date.now() - cached.ts < TICKER_CACHE_TTL) {
      return Response.json(cached.data, {
        headers: { "X-Cache": "HIT", "Access-Control-Allow-Origin": "*" },
      })
    }
  }

  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    })

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      return Response.json(
        { error: `Upstream ${res.status}`, detail: text.slice(0, 500) },
        { status: res.status }
      )
    }

    const data = await res.json()

    // Сохраняем в кэш
    if (isTicker) {
      tickerCache.set(url, { data, ts: Date.now() })
    }

    return Response.json(data, {
      headers: { "X-Cache": "MISS", "Access-Control-Allow-Origin": "*" },
    })
  } catch (e: any) {
    return Response.json(
      { error: "Proxy fetch failed", detail: e?.message || "" },
      { status: 502 }
    )
  }
}

// POST прокси (для Hyperliquid и т.д.)
export async function POST(request: NextRequest) {
  const url = request.nextUrl.searchParams.get("url")
  if (!url) {
    return Response.json({ error: "Missing 'url' parameter" }, { status: 400 })
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return Response.json({ error: "Invalid URL" }, { status: 400 })
  }

  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    return Response.json({ error: `Host not allowed: ${parsed.hostname}` }, { status: 403 })
  }

  try {
    const body = await request.text()
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body,
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    })

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      return Response.json(
        { error: `Upstream ${res.status}`, detail: text.slice(0, 500) },
        { status: res.status }
      )
    }

    const data = await res.json()
    return Response.json(data, {
      headers: { "Access-Control-Allow-Origin": "*" },
    })
  } catch (e: any) {
    return Response.json(
      { error: "Proxy fetch failed", detail: e?.message || "" },
      { status: 502 }
    )
  }
}
