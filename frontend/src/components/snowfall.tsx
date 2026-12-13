import { useEffect, useRef, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'

const STORAGE_KEY = 'xkeen_snow'
const listeners = new Set<() => void>()

// Active strictly from December 1 through January 31 inclusive.
export function isSnowSeason(now = new Date()): boolean {
    const month = now.getMonth()
    return month === 11 || month === 0
}

function readSnowEnabled(): boolean {
    if (!isSnowSeason()) return false
    try {
        const stored = localStorage.getItem(STORAGE_KEY)
        if (stored === '0') return false
        if (stored === '1') return true
    } catch {
        // Private browsing can block localStorage
    }
    if (
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
        return false
    }
    return true
}

let cachedEnabled: boolean | null = null

function getSnapshot(): boolean {
    if (cachedEnabled === null) {
        cachedEnabled = readSnowEnabled()
    }
    return cachedEnabled
}

function subscribe(cb: () => void): () => void {
    listeners.add(cb)
    return () => {
        listeners.delete(cb)
    }
}

export function toggleSnow() {
    if (!isSnowSeason()) return
    const next = !getSnapshot()
    cachedEnabled = next
    try {
        localStorage.setItem(STORAGE_KEY, next ? '1' : '0')
    } catch {
        // Ignore storage errors
    }
    listeners.forEach(cb => cb())
}

export function useSnow() {
    const season = isSnowSeason()
    const enabled = useSyncExternalStore(subscribe, getSnapshot, () => false)
    return { season, enabled: season && enabled, toggle: toggleSnow }
}

type Flake = {
    x: number
    y: number
    r: number
    speedY: number
    drift: number
    phase: number
    alpha: number
}

export function SnowfallOverlay() {
    const { enabled } = useSnow()
    const canvasRef = useRef<HTMLCanvasElement>(null)

    useEffect(() => {
        if (!enabled) return
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return

        let width = window.innerWidth
        let height = window.innerHeight
        let dpr = Math.min(window.devicePixelRatio || 1, 2)
        let rafId = 0
        let lastTime = performance.now()
        let paused = document.hidden

        const resize = () => {
            width = window.innerWidth
            height = window.innerHeight
            dpr = Math.min(window.devicePixelRatio || 1, 2)
            canvas.width = Math.floor(width * dpr)
            canvas.height = Math.floor(height * dpr)
            canvas.style.width = `${width}px`
            canvas.style.height = `${height}px`
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        }
        resize()

        const count = Math.max(28, Math.min(64, Math.round(width / 24)))
        const makeFlake = (randomY: boolean): Flake => ({
            x: Math.random() * width,
            y: randomY ? Math.random() * height : -10,
            r: 1.1 + Math.random() * 2.1,
            speedY: 18 + Math.random() * 34,
            drift: 8 + Math.random() * 18,
            phase: Math.random() * Math.PI * 2,
            alpha: 0.22 + Math.random() * 0.45,
        })

        const flakes: Flake[] = Array.from({ length: count }, () =>
            makeFlake(true),
        )

        const draw = (now: number) => {
            if (paused) return
            const dt = Math.min(0.05, (now - lastTime) / 1000)
            lastTime = now

            ctx.clearRect(0, 0, width, height)
            for (const f of flakes) {
                f.y += f.speedY * dt
                f.phase += dt * 0.9
                const x = f.x + Math.sin(f.phase) * f.drift
                if (f.y - f.r > height) {
                    f.y = -f.r * 2
                    f.x = Math.random() * width
                }
                ctx.beginPath()
                ctx.arc(x, f.y, f.r, 0, Math.PI * 2)
                ctx.fillStyle = `rgba(255, 255, 255, ${f.alpha.toFixed(2)})`
                ctx.fill()
            }
            rafId = requestAnimationFrame(draw)
        }

        const onVisibility = () => {
            paused = document.hidden
            if (!paused) {
                lastTime = performance.now()
                rafId = requestAnimationFrame(draw)
            } else if (rafId) {
                cancelAnimationFrame(rafId)
                rafId = 0
            }
        }

        window.addEventListener('resize', resize)
        document.addEventListener('visibilitychange', onVisibility)
        if (!paused) {
            rafId = requestAnimationFrame(draw)
        }

        return () => {
            if (rafId) cancelAnimationFrame(rafId)
            window.removeEventListener('resize', resize)
            document.removeEventListener('visibilitychange', onVisibility)
        }
    }, [enabled])

    if (!enabled) return null

    return (
        <canvas
            ref={canvasRef}
            aria-hidden
            className='pointer-events-none fixed inset-0 z-10'
        />
    )
}

export function SnowToggleButton({ className }: { className?: string }) {
    const { season, enabled, toggle } = useSnow()
    if (!season) return null

    return (
        <button
            type='button'
            onClick={toggle}
            aria-pressed={enabled}
            aria-label={enabled ? 'Выключить снегопад' : 'Включить снегопад'}
            title={enabled ? 'Выключить снегопад' : 'Включить снегопад'}
            className={cn(
                'flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors',
                enabled
                    ? 'bg-primary/25 text-tint hover:bg-primary/35'
                    : 'bg-white/8 text-muted-foreground hover:bg-white/14',
                className,
            )}
        >
            <SnowflakeIcon className='size-[18px]' />
        </button>
    )
}

function SnowflakeIcon({ className }: { className?: string }) {
    return (
        <svg
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeWidth='1.9'
            strokeLinecap='round'
            strokeLinejoin='round'
            className={className}
            aria-hidden
        >
            <path d='M12 2v20' />
            <path d='m20 16-4-2 4-2' />
            <path d='m4 8 4 2-4 2' />
            <path d='m16 4-4 4-4-4' />
            <path d='m8 20 4-4 4 4' />
            <path d='M3.34 7 20.66 17' />
            <path d='M20.66 7 3.34 17' />
        </svg>
    )
}
