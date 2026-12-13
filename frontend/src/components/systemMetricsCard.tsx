import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
    IconActivity,
    IconArrowDown,
    IconArrowUp,
    IconCpu,
} from '@tabler/icons-react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import type { SystemMetrics } from '@/types'

const HISTORY_LIMIT = 24

type Sample = {
    cpu: number
    rx: number
    tx: number
}

function formatUptime(sec: number): string {
    if (!sec || sec <= 0) return '—'
    const days = Math.floor(sec / 86400)
    const hours = Math.floor((sec % 86400) / 3600)
    const mins = Math.floor((sec % 3600) / 60)
    if (days > 0) return `${days}д ${hours}ч ${mins}м`
    if (hours > 0) return `${hours}ч ${mins}м`
    return `${Math.max(1, mins)}м`
}

function formatMemKB(kb: number): string {
    if (!kb || kb <= 0) return '0 МБ'
    const mb = kb / 1024
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} ГБ`
    return `${Math.round(mb)} МБ`
}

function formatDiskMB(mb: number): string {
    if (!mb || mb <= 0) return '0 МБ'
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} ГБ`
    return `${Math.round(mb)} МБ`
}

function formatSpeed(bps: number): string {
    const bits = Math.max(0, bps) * 8
    if (bits >= 1_000_000_000) return `${(bits / 1_000_000_000).toFixed(2)} Гбит/с`
    if (bits >= 1_000_000) return `${(bits / 1_000_000).toFixed(1)} Мбит/с`
    if (bits >= 1_000) return `${Math.round(bits / 1_000)} Кбит/с`
    return `${Math.round(bits)} бит/с`
}

function formatBytes(bytes: number): string {
    if (!bytes || bytes <= 0) return '0 Б'
    const tb = 1024 ** 4
    const gb = 1024 ** 3
    const mb = 1024 ** 2
    if (bytes >= tb) return `${(bytes / tb).toFixed(2)} ТБ`
    if (bytes >= gb) return `${(bytes / gb).toFixed(1)} ГБ`
    if (bytes >= mb) return `${Math.round(bytes / mb)} МБ`
    return `${Math.round(bytes / 1024)} КБ`
}

function loadTone(pct: number, warn = 65, danger = 85): string {
    if (pct >= danger) return 'bg-destructive'
    if (pct >= warn) return 'bg-warning'
    return 'bg-primary'
}

function loadTextTone(pct: number, warn = 65, danger = 85): string {
    if (pct >= danger) return 'text-destructive'
    if (pct >= warn) return 'text-warning'
    return 'text-foreground'
}

export function SystemMetricsCard() {
    const query = useQuery({
        queryKey: ['system-metrics'],
        queryFn: () => api.get<SystemMetrics>('/api/system/metrics'),
        refetchInterval: 3000,
        refetchIntervalInBackground: false,
        staleTime: 2000,
        retry: 1,
    })

    const m = query.data
    const [history, setHistory] = useState<Sample[]>([])

    useEffect(() => {
        if (!m) return
        setHistory(prev => {
            const next = [
                ...prev,
                {
                    cpu: m.cpu_percent ?? 0,
                    rx: m.rx_speed_bps ?? 0,
                    tx: m.tx_speed_bps ?? 0,
                },
            ]
            return next.length > HISTORY_LIMIT
                ? next.slice(next.length - HISTORY_LIMIT)
                : next
        })
    }, [query.dataUpdatedAt, m])

    if (!m || (m.mem_total_kb <= 0 && !m.model && m.uptime_sec <= 0)) {
        return null
    }

    const connPercent =
        m.conn_total && m.conn_total > 0 && m.conn_used !== undefined
            ? Math.min(100, Math.round((m.conn_used * 100) / m.conn_total))
            : 0

    const cpuValues = history.map(s => s.cpu)
    const rxValues = history.map(s => s.rx)
    const txValues = history.map(s => s.tx)
    const netMax = Math.max(125_000, ...rxValues, ...txValues) // min 1 Mbps scale

    const coreLabel =
        m.core_name === 'mihomo' ? 'Mihomo' : m.core_name ? 'Xray' : ''

    return (
        <section className='flex flex-col gap-1.5'>
            <div className='flex flex-wrap items-center justify-between gap-2 px-4'>
                <div className='flex flex-wrap items-center gap-2'>
                    <h2 className='text-[13px] uppercase tracking-[-0.08px] text-muted-foreground'>
                        Роутер · диагностика
                    </h2>
                    {(m.model || m.firmware) && (
                        <span className='text-[12px] text-label-tertiary'>
                            {[m.model, m.firmware && `OS ${m.firmware}`]
                                .filter(Boolean)
                                .join(' · ')}
                        </span>
                    )}
                </div>
                {m.uptime_sec > 0 && (
                    <span className='flex items-center gap-1.5 text-[12px] tabular-nums text-muted-foreground'>
                        <span className='size-1.5 rounded-full bg-success' />
                        Аптайм {formatUptime(m.uptime_sec)}
                    </span>
                )}
            </div>

            <div className='flex flex-col gap-4 rounded-card bg-card p-4'>
                <div className='grid grid-cols-1 gap-4 md:grid-cols-3'>
                    {/* CPU */}
                    <div className='flex flex-col gap-2 rounded-2xl bg-white/[0.04] p-3.5'>
                        <div className='flex items-center justify-between gap-2'>
                            <span className='flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground'>
                                <IconCpu className='size-4' stroke={2} />
                                Процессор
                            </span>
                            <span
                                className={cn(
                                    'font-mono text-[20px] font-bold tabular-nums',
                                    loadTextTone(m.cpu_percent),
                                )}
                            >
                                {m.cpu_percent}%
                            </span>
                        </div>
                        <Sparkline
                            series={[
                                {
                                    values: cpuValues,
                                    color: 'var(--ring)',
                                    fill: true,
                                },
                            ]}
                            max={100}
                        />
                        <ProgressBar
                            percent={m.cpu_percent}
                            tone={loadTone(m.cpu_percent)}
                        />
                        <div className='flex items-center justify-between text-[12px] text-muted-foreground'>
                            <span>
                                {m.load_1 !== undefined &&
                                (m.load_1 > 0 ||
                                    (m.load_5 ?? 0) > 0 ||
                                    (m.load_15 ?? 0) > 0)
                                    ? `LA ${m.load_1.toFixed(2)} · ${(m.load_5 ?? 0).toFixed(2)} · ${(m.load_15 ?? 0).toFixed(2)}`
                                    : 'Нагрузка CPU'}
                            </span>
                            {m.arch && (
                                <span className='font-mono uppercase text-label-tertiary'>
                                    {m.arch}
                                </span>
                            )}
                        </div>
                    </div>

                    {/* RAM */}
                    <div className='flex flex-col gap-2 rounded-2xl bg-white/[0.04] p-3.5'>
                        <div className='flex items-center justify-between gap-2'>
                            <span className='flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground'>
                                <IconActivity className='size-4' stroke={2} />
                                Оперативная память
                            </span>
                            <span
                                className={cn(
                                    'font-mono text-[20px] font-bold tabular-nums',
                                    loadTextTone(m.mem_percent, 72, 88),
                                )}
                            >
                                {m.mem_percent}%
                            </span>
                        </div>
                        <div className='flex items-baseline justify-between font-mono text-[14px] tabular-nums'>
                            <span>
                                {formatMemKB(m.mem_used_kb)}{' '}
                                <span className='text-[12px] text-muted-foreground'>
                                    / {formatMemKB(m.mem_total_kb)}
                                </span>
                            </span>
                            {m.swap_total_kb && m.swap_total_kb > 0 ? (
                                <span className='text-[11px] text-muted-foreground'>
                                    swap {formatMemKB(m.swap_used_kb ?? 0)}
                                </span>
                            ) : null}
                        </div>
                        <ProgressBar
                            percent={m.mem_percent}
                            tone={loadTone(m.mem_percent, 72, 88)}
                        />
                        <div className='mt-auto flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-muted-foreground'>
                            {m.core_rss_kb && m.core_rss_kb > 0 ? (
                                <span className='tabular-nums'>
                                    {coreLabel}:{' '}
                                    <span className='font-mono text-foreground/85'>
                                        {formatMemKB(m.core_rss_kb)}
                                    </span>
                                </span>
                            ) : null}
                            {m.panel_rss_kb && m.panel_rss_kb > 0 ? (
                                <span className='tabular-nums'>
                                    Панель:{' '}
                                    <span className='font-mono text-foreground/85'>
                                        {formatMemKB(m.panel_rss_kb)}
                                    </span>
                                </span>
                            ) : null}
                        </div>
                    </div>

                    {/* WAN Network */}
                    <div className='flex flex-col gap-2 rounded-2xl bg-white/[0.04] p-3.5'>
                        <div className='flex items-center justify-between gap-2'>
                            <span className='truncate text-[13px] font-medium text-muted-foreground'>
                                Сеть{m.wan_name ? ` · ${m.wan_name}` : ''}
                            </span>
                            <div className='flex items-center gap-2.5 font-mono text-[13px] font-semibold tabular-nums'>
                                <span className='flex items-center gap-0.5 text-success'>
                                    <IconArrowDown
                                        className='size-3.5'
                                        stroke={2.5}
                                    />
                                    {formatSpeed(m.rx_speed_bps)}
                                </span>
                                <span className='flex items-center gap-0.5 text-warning'>
                                    <IconArrowUp
                                        className='size-3.5'
                                        stroke={2.5}
                                    />
                                    {formatSpeed(m.tx_speed_bps)}
                                </span>
                            </div>
                        </div>
                        <Sparkline
                            series={[
                                {
                                    values: rxValues,
                                    color: '#30d158',
                                    fill: true,
                                },
                                {
                                    values: txValues,
                                    color: '#ff9f0a',
                                    fill: false,
                                },
                            ]}
                            max={netMax}
                        />
                        <div className='mt-auto flex items-center justify-between text-[12px] text-muted-foreground'>
                            <span>За сессию</span>
                            <span className='font-mono tabular-nums'>
                                ↓ {formatBytes(m.rx_bytes ?? 0)} · ↑{' '}
                                {formatBytes(m.tx_bytes ?? 0)}
                            </span>
                        </div>
                    </div>
                </div>

                {/* Secondary sysadmin strip: Conntrack + USB /opt storage */}
                {((m.conn_total ?? 0) > 0 || (m.disk_total_mb ?? 0) > 0) && (
                    <div className='grid grid-cols-1 gap-3 border-t border-white/10 pt-3 sm:grid-cols-2'>
                        {m.conn_total && m.conn_total > 0 ? (
                            <div className='flex flex-col gap-1.5'>
                                <div className='flex items-center justify-between text-[13px]'>
                                    <span className='text-muted-foreground'>
                                        Соединения (NAT)
                                    </span>
                                    <span className='font-mono tabular-nums'>
                                        {(m.conn_used ?? 0).toLocaleString(
                                            'ru-RU',
                                        )}{' '}
                                        <span className='text-muted-foreground'>
                                            / {m.conn_total.toLocaleString('ru-RU')}
                                        </span>
                                    </span>
                                </div>
                                <ProgressBar
                                    percent={connPercent}
                                    tone={loadTone(connPercent, 70, 90)}
                                />
                            </div>
                        ) : null}

                        {m.disk_total_mb && m.disk_total_mb > 0 ? (
                            <div className='flex flex-col gap-1.5'>
                                <div className='flex items-center justify-between text-[13px]'>
                                    <span className='text-muted-foreground'>
                                        Накопитель /opt
                                    </span>
                                    <span className='font-mono tabular-nums'>
                                        {formatDiskMB(m.disk_used_mb ?? 0)}{' '}
                                        <span className='text-muted-foreground'>
                                            / {formatDiskMB(m.disk_total_mb)} ·
                                            своб.{' '}
                                            {formatDiskMB(m.disk_free_mb ?? 0)}
                                        </span>
                                    </span>
                                </div>
                                <ProgressBar
                                    percent={m.disk_percent ?? 0}
                                    tone={loadTone(
                                        m.disk_percent ?? 0,
                                        80,
                                        92,
                                    )}
                                />
                            </div>
                        ) : null}
                    </div>
                )}
            </div>
        </section>
    )
}

function ProgressBar({ percent, tone }: { percent: number; tone: string }) {
    const clamped = Math.max(0, Math.min(100, percent))
    return (
        <div className='h-1.5 w-full overflow-hidden rounded-full bg-white/10'>
            <div
                className={cn(
                    'h-full rounded-full transition-[width] duration-500',
                    tone,
                )}
                style={{ width: `${clamped}%` }}
            />
        </div>
    )
}

function Sparkline({
    series,
    max,
}: {
    series: { values: number[]; color: string; fill: boolean }[]
    max: number
}) {
    const w = 200
    const h = 36
    const safeMax = max > 0 ? max : 1

    const pointsOf = (values: number[]) => {
        if (values.length === 0) return ''
        if (values.length === 1) {
            const y = h - 2 - (Math.min(values[0], safeMax) / safeMax) * (h - 4)
            return `0,${y.toFixed(1)} ${w},${y.toFixed(1)}`
        }
        const step = w / (HISTORY_LIMIT - 1)
        const offset = (HISTORY_LIMIT - values.length) * step
        return values
            .map((v, i) => {
                const x = offset + i * step
                const y =
                    h - 2 - (Math.min(Math.max(0, v), safeMax) / safeMax) * (h - 4)
                return `${x.toFixed(1)},${y.toFixed(1)}`
            })
            .join(' ')
    }

    return (
        <svg
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio='none'
            className='h-9 w-full overflow-visible'
            aria-hidden
        >
            {series.map((s, idx) => {
                const pts = pointsOf(s.values)
                if (!pts) return null
                const firstX = pts.split(' ')[0].split(',')[0]
                return (
                    <g key={idx}>
                        {s.fill && (
                            <polygon
                                points={`${firstX},${h} ${pts} ${w},${h}`}
                                fill={s.color}
                                fillOpacity={0.14}
                            />
                        )}
                        <polyline
                            points={pts}
                            fill='none'
                            stroke={s.color}
                            strokeWidth='1.75'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                        />
                    </g>
                )
            })}
        </svg>
    )
}
