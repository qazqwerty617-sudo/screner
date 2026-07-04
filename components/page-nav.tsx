"use client"

import { usePathname } from "next/navigation"
import { cn } from "@/lib/utils"

const tabs = [
  {
    href: "/screener/index.html",
    label: "Скринер",
    icon: (
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        <rect x="1" y="1" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="8" y="1" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="1" y="8" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
        <rect x="8" y="8" width="5" height="5" rx="1" stroke="currentColor" strokeWidth="1.3" />
      </svg>
    ),
  },
  {
    href: "/",
    label: "Карта плотностей",
    icon: (
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        <circle cx="4" cy="5" r="2" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="10" cy="4" r="1.5" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="7" cy="10" r="2.5" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="11" cy="9" r="1" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    ),
  },
]

export function PageNav() {
  const pathname = usePathname()

  return (
    <nav
      className="flex h-8 shrink-0 items-center gap-0.5 border-b px-2"
      style={{
        background: "var(--background)",
        borderColor: "oklch(1 0 0 / 8%)",
      }}
    >
      {tabs.map((tab) => {
        const isActive = tab.href === "/" ? pathname === "/" : pathname.startsWith(tab.href)
        return (
          <a
            key={tab.href}
            href={tab.href}
            className={cn(
              "relative inline-flex items-center gap-1.5 rounded px-3.5 py-1 font-sans text-[11px] font-medium tracking-wide transition-colors",
              isActive
                ? "bg-secondary text-[oklch(0.8_0.16_85)]"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {tab.icon}
            {tab.label}
            {isActive && (
              <span
                className="absolute -bottom-[5px] left-1/2 h-0.5 w-[70%] -translate-x-1/2 rounded-sm"
                style={{ background: "oklch(0.8 0.16 85)" }}
              />
            )}
          </a>
        )
      })}
    </nav>
  )
}
