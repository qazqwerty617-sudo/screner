export function formatNotional(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(Math.round(n))
}

export function formatUsd(n: number): string {
  return `$${formatNotional(n)}`
}

export function formatPrice(p: number): string {
  if (p >= 1000) return p.toLocaleString("en-US", { maximumFractionDigits: 1 })
  if (p >= 1) return p.toLocaleString("en-US", { maximumFractionDigits: 4 })
  return p.toPrecision(4)
}

export function formatRatioPct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`
}

export function formatAge(sec: number): string {
  if (sec < 60) return `${sec}с`
  if (sec < 3600) return `${Math.floor(sec / 60)}м ${sec % 60}с`
  return `${Math.floor(sec / 3600)}ч ${Math.floor((sec % 3600) / 60)}м`
}
