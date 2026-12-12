import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
    IconArrowDown,
    IconArrowUp,
    IconBan,
    IconCheck,
    IconLoader2,
    IconPlus,
    IconShield,
    IconWorld,
    IconX,
} from '@tabler/icons-react'
import { Group, IconTile, PageTitle, Row, Switch } from '@/components/ios'
import { useRouting } from '@/hooks/usePanelData'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import type {
    CustomRouting,
    RouteAction,
    RoutingGroup,
    RoutingResponse,
    Status,
} from '@/types'

type RuleKind = 'domain' | 'full' | 'keyword' | 'regexp' | 'ip' | 'geo'

const KIND_OPTIONS: {
    id: RuleKind
    label: string
    placeholder: string
}[] = [
    { id: 'domain', label: 'Домен', placeholder: 'example.com, sub.site.ru' },
    { id: 'full', label: 'Точный', placeholder: 'exact.domain.com' },
    { id: 'keyword', label: 'Слово', placeholder: 'google, tracker' },
    { id: 'regexp', label: 'Regex', placeholder: '^ads\\..*\\.com$' },
    { id: 'ip', label: 'IP / CIDR', placeholder: '1.2.3.4, 185.10.0.0/16' },
    {
        id: 'geo',
        label: 'Геобаза',
        placeholder: 'ext:geosite_v2fly.dat:openai',
    },
]

const ACTION_META: Record<
    RouteAction,
    {
        title: string
        short: string
        subtitle: string
        color: string
        dot: string
        icon: typeof IconShield
    }
> = {
    direct: {
        title: 'Direct',
        short: 'Direct',
        subtitle: 'Напрямую, мимо VPN',
        color: '#30d158',
        dot: 'bg-success',
        icon: IconShield,
    },
    proxy: {
        title: 'Proxy',
        short: 'Proxy',
        subtitle: 'Жёстко через VPN',
        color: '#6366f1',
        dot: 'bg-primary',
        icon: IconWorld,
    },
    block: {
        title: 'Block',
        short: 'Block',
        subtitle: 'Блокировать (blackhole)',
        color: '#ff453a',
        dot: 'bg-destructive',
        icon: IconBan,
    },
}

const DEFAULT_ROUTING: CustomRouting = {
    order: ['block', 'direct', 'proxy'],
    block_quic: false,
    direct: { domains: [], ips: [] },
    proxy: { domains: [], ips: [] },
    block: { domains: [], ips: [] },
}

function cloneRouting(r: CustomRouting): CustomRouting {
    return {
        order: [...r.order],
        block_quic: !!r.block_quic,
        direct: {
            domains: [...(r.direct?.domains ?? [])],
            ips: [...(r.direct?.ips ?? [])],
        },
        proxy: {
            domains: [...(r.proxy?.domains ?? [])],
            ips: [...(r.proxy?.ips ?? [])],
        },
        block: {
            domains: [...(r.block?.domains ?? [])],
            ips: [...(r.block?.ips ?? [])],
        },
    }
}

function groupCount(g: RoutingGroup) {
    return (g?.domains?.length ?? 0) + (g?.ips?.length ?? 0)
}

function isIPOrCIDR(s: string) {
    // IPv4 / IPv4 CIDR / IPv6 / IPv6 CIDR heuristic for auto-routing entries
    if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(s)) return true
    if (s.includes(':') && !s.includes('://') && /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(s))
        return true
    return false
}

function classifyRuleBadge(value: string, bucket: 'domains' | 'ips') {
    if (bucket === 'ips') {
        if (value.startsWith('geoip:') || value.startsWith('ext:')) {
            return { tag: 'geoip', text: value }
        }
        return { tag: value.includes('/') ? 'cidr' : 'ip', text: value }
    }
    if (value.startsWith('full:'))
        return { tag: 'full', text: value.slice(5) }
    if (value.startsWith('keyword:'))
        return { tag: 'word', text: value.slice(8) }
    if (value.startsWith('regexp:'))
        return { tag: 'regex', text: value.slice(7) }
    if (value.startsWith('geosite:') || value.startsWith('ext:'))
        return { tag: 'geosite', text: value }
    if (value.startsWith('domain:'))
        return { tag: 'domain', text: value.slice(7) }
    return { tag: 'domain', text: value }
}

function parseEntries(
    raw: string,
    kind: RuleKind,
    geoFiles: string[],
): { domains: string[]; ips: string[] } {
    const trimmed = raw.trim()
    if (!trimmed) return { domains: [], ips: [] }

    // Keep regexp intact so quantifiers like {2,4} or spaces aren't split
    if (kind === 'regexp') {
        const val = trimmed.startsWith('regexp:')
            ? trimmed
            : `regexp:${trimmed}`
        return { domains: [val], ips: [] }
    }

    const parts = trimmed
        .split(/[\s,;]+/)
        .map(s => s.trim())
        .filter(Boolean)

    const domains: string[] = []
    const ips: string[] = []

    const defaultGeosite =
        geoFiles.find(f => f.includes('geosite')) ?? 'geosite_v2fly.dat'

    for (const part of parts) {
        if (part.startsWith('geoip:')) {
            ips.push(part)
            continue
        }
        if (part.startsWith('geosite:')) {
            domains.push(part)
            continue
        }
        if (part.startsWith('ext:')) {
            const lower = part.toLowerCase()
            if (lower.includes('geoip')) ips.push(part)
            else domains.push(part)
            continue
        }
        if (
            part.startsWith('domain:') ||
            part.startsWith('full:') ||
            part.startsWith('keyword:') ||
            part.startsWith('regexp:')
        ) {
            domains.push(part)
            continue
        }
        if (kind === 'ip' || isIPOrCIDR(part)) {
            ips.push(part)
            continue
        }
        if (kind === 'geo') {
            domains.push(`ext:${defaultGeosite}:${part}`)
            continue
        }
        domains.push(`${kind}:${part}`)
    }

    return { domains, ips }
}

export function RoutingPage() {
    const qc = useQueryClient()
    const query = useRouting()
    const serverRouting = query.data?.routing
    const unavailable = query.data?.unavailable ?? ''
    const geoFiles = query.data?.geo_files ?? []

    const [draft, setDraft] = useState<CustomRouting>(DEFAULT_ROUTING)
    const [savedFlash, setSavedFlash] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        if (serverRouting) {
            setDraft(cloneRouting(serverRouting))
        }
    }, [serverRouting])

    const dirty = useMemo(() => {
        if (!serverRouting) return false
        return (
            JSON.stringify(cloneRouting(draft)) !==
            JSON.stringify(cloneRouting(serverRouting))
        )
    }, [draft, serverRouting])

    const save = useMutation({
        mutationFn: (next: CustomRouting) =>
            api.put<{
                success: boolean
                restarting: boolean
                routing: CustomRouting
            }>('/api/routing', next),
        onSuccess: res => {
            setError('')
            setDraft(cloneRouting(res.routing))
            qc.setQueryData<RoutingResponse>(['routing'], old =>
                old ? { ...old, routing: res.routing } : old,
            )
            if (res.restarting) {
                qc.setQueryData<Status>(['status'], old =>
                    old ? { ...old, restarting: true } : old,
                )
            }
            setSavedFlash(true)
            setTimeout(() => setSavedFlash(false), 2000)
        },
        onError: err => {
            setError(
                err instanceof Error ? err.message : 'Не удалось сохранить',
            )
        },
    })

    const moveOrder = (index: number, delta: -1 | 1) => {
        const target = index + delta
        if (target < 0 || target >= draft.order.length) return
        setDraft(prev => {
            const nextOrder = [...prev.order]
            const [item] = nextOrder.splice(index, 1)
            nextOrder.splice(target, 0, item)
            return { ...prev, order: nextOrder }
        })
    }

    const addRules = (
        action: RouteAction,
        entries: { domains: string[]; ips: string[] },
    ) => {
        setError('')
        setDraft(prev => {
            const cur = prev[action]
            const nextDomains = [...cur.domains]
            for (const d of entries.domains) {
                if (!nextDomains.includes(d)) nextDomains.push(d)
            }
            const nextIPs = [...cur.ips]
            for (const ip of entries.ips) {
                if (!nextIPs.includes(ip)) nextIPs.push(ip)
            }
            return {
                ...prev,
                [action]: { domains: nextDomains, ips: nextIPs },
            }
        })
    }

    const removeRule = (
        action: RouteAction,
        bucket: 'domains' | 'ips',
        value: string,
    ) => {
        setError('')
        setDraft(prev => ({
            ...prev,
            [action]: {
                ...prev[action],
                [bucket]: prev[action][bucket].filter(x => x !== value),
            },
        }))
    }

    const totalRules =
        groupCount(draft.direct) +
        groupCount(draft.proxy) +
        groupCount(draft.block)

    const orderSummary = draft.order
        .map(a => ACTION_META[a].short)
        .join(' → ')

    return (
        <>
            <PageTitle
                title='Маршрутизация'
                subtitle={
                    unavailable
                        ? unavailable
                        : `${totalRules} правил · порядок: ${orderSummary}`
                }
                action={
                    !unavailable && (
                        <div className='flex items-center gap-2'>
                            {dirty && serverRouting && (
                                <button
                                    type='button'
                                    onClick={() => {
                                        setDraft(cloneRouting(serverRouting))
                                        setError('')
                                    }}
                                    disabled={save.isPending}
                                    className='min-h-10 cursor-pointer rounded-full bg-white/8 px-3.5 text-[15px] font-medium text-muted-foreground hover:bg-white/12 disabled:opacity-50'
                                >
                                    Сбросить
                                </button>
                            )}
                            <button
                                type='button'
                                onClick={() => save.mutate(draft)}
                                disabled={!dirty || save.isPending}
                                className={cn(
                                    'flex min-h-10 cursor-pointer items-center gap-1.5 rounded-full px-4 text-[15px] font-semibold transition-opacity disabled:opacity-45',
                                    dirty
                                        ? 'bg-primary text-white'
                                        : 'bg-white/10 text-muted-foreground',
                                )}
                            >
                                {save.isPending ? (
                                    <IconLoader2 className='size-4 animate-spin' />
                                ) : savedFlash ? (
                                    <IconCheck className='size-4 text-success' />
                                ) : null}
                                {save.isPending
                                    ? 'Проверяю…'
                                    : savedFlash
                                      ? 'Применено'
                                      : 'Применить'}
                            </button>
                        </div>
                    )
                }
            />

            {error && (
                <div className='rounded-card border border-destructive/30 bg-destructive/10 px-4 py-3 text-[15px] text-destructive'>
                    {error}
                </div>
            )}

            {unavailable ? (
                <Group footer='Переключитесь на ядро Xray и добавьте подписку, чтобы управлять правилами маршрутизации из панели.'>
                    <Row label={unavailable} />
                </Group>
            ) : (
                <>
                    <Group footer='Блокирует UDP/443 (HTTP/3 · QUIC), чтобы браузеры ходили по обычному TCP/TLS — так Xray надёжнее определяет домены (SNI), правила Direct/Proxy/Block не обходятся, а YouTube и Cloudflare реже тупят через VPN.'>
                        <Row
                            icon={
                                <IconTile color='#ff9f0a'>
                                    <IconBan
                                        className='size-[17px]'
                                        stroke={2.2}
                                    />
                                </IconTile>
                            }
                            label='Отключить весь трафик QUIC'
                            hint='UDP порт 443 → block'
                            trailing={
                                <Switch
                                    checked={!!draft.block_quic}
                                    onChange={next => {
                                        setError('')
                                        setDraft(prev => ({
                                            ...prev,
                                            block_quic: next,
                                        }))
                                    }}
                                    label='Отключить весь трафик QUIC'
                                />
                            }
                        />
                    </Group>

                    <Group
                        title='Порядок применения правил'
                        footer='Xray проверяет правила сверху вниз до первого совпадения. Все три блока стоят выше базовых правил RU/BY (локальные сети роутера всегда напрямую, а вкладка «Сайты» выше).'
                    >
                        {draft.order.map((action, idx) => {
                            const meta = ACTION_META[action]
                            const Icon = meta.icon
                            const count = groupCount(draft[action])
                            return (
                                <Row
                                    key={action}
                                    icon={
                                        <IconTile color={meta.color}>
                                            <Icon
                                                className='size-[17px]'
                                                stroke={2.2}
                                            />
                                        </IconTile>
                                    }
                                    label={`${idx + 1}. ${meta.title}`}
                                    hint={`${meta.subtitle} · ${count} правил`}
                                    trailing={
                                        <div className='flex items-center gap-1'>
                                            <button
                                                type='button'
                                                aria-label={`Поднять ${meta.title}`}
                                                disabled={idx === 0}
                                                onClick={() =>
                                                    moveOrder(idx, -1)
                                                }
                                                className='flex size-9 cursor-pointer items-center justify-center rounded-full bg-white/8 hover:bg-white/14 disabled:cursor-default disabled:opacity-25'
                                            >
                                                <IconArrowUp className='size-4' />
                                            </button>
                                            <button
                                                type='button'
                                                aria-label={`Опустить ${meta.title}`}
                                                disabled={
                                                    idx ===
                                                    draft.order.length - 1
                                                }
                                                onClick={() =>
                                                    moveOrder(idx, 1)
                                                }
                                                className='flex size-9 cursor-pointer items-center justify-center rounded-full bg-white/8 hover:bg-white/14 disabled:cursor-default disabled:opacity-25'
                                            >
                                                <IconArrowDown className='size-4' />
                                            </button>
                                        </div>
                                    }
                                />
                            )
                        })}
                    </Group>

                    <div className='grid grid-cols-1 items-start gap-5 lg:grid-cols-3'>
                        {draft.order.map((action, idx) => (
                            <RulePanel
                                key={action}
                                action={action}
                                priority={idx + 1}
                                group={draft[action]}
                                geoFiles={geoFiles}
                                onAdd={entries => addRules(action, entries)}
                                onRemove={(bucket, value) =>
                                    removeRule(action, bucket, value)
                                }
                            />
                        ))}
                    </div>

                    {geoFiles.length > 0 && (
                        <Group
                            title='Доступные геобазы на роутере'
                            footer='Используйте формат ext:<файл>:<категория>, например ext:geosite_v2fly.dat:openai или ext:geoip_v2fly.dat:telegram.'
                        >
                            <div className='flex flex-wrap gap-2 py-3'>
                                {geoFiles.map(file => (
                                    <span
                                        key={file}
                                        className='rounded-full border border-white/12 bg-white/6 px-3 py-1 font-mono text-[13px] text-muted-foreground'
                                    >
                                        {file}
                                    </span>
                                ))}
                            </div>
                        </Group>
                    )}
                </>
            )}
        </>
    )
}

function RulePanel({
    action,
    priority,
    group,
    geoFiles,
    onAdd,
    onRemove,
}: {
    action: RouteAction
    priority: number
    group: RoutingGroup
    geoFiles: string[]
    onAdd: (entries: { domains: string[]; ips: string[] }) => void
    onRemove: (bucket: 'domains' | 'ips', value: string) => void
}) {
    const meta = ACTION_META[action]
    const [kind, setKind] = useState<RuleKind>('domain')
    const [input, setInput] = useState('')
    const activeKind =
        KIND_OPTIONS.find(k => k.id === kind) ?? KIND_OPTIONS[0]

    const submit = () => {
        const parsed = parseEntries(input, kind, geoFiles)
        if (parsed.domains.length === 0 && parsed.ips.length === 0) return
        onAdd(parsed)
        setInput('')
    }

    const items = [
        ...group.domains.map(value => ({
            bucket: 'domains' as const,
            value,
            ...classifyRuleBadge(value, 'domains'),
        })),
        ...group.ips.map(value => ({
            bucket: 'ips' as const,
            value,
            ...classifyRuleBadge(value, 'ips'),
        })),
    ]

    return (
        <Group
            title={
                <span className='flex items-center gap-2'>
                    <span
                        className={cn('size-2 rounded-full', meta.dot)}
                    />
                    #{priority} · {meta.title} ({items.length})
                </span>
            }
            footer={meta.subtitle}
        >
            <div className='flex flex-col gap-2.5 py-3'>
                <div className='flex flex-wrap gap-1.5'>
                    {KIND_OPTIONS.map(opt => (
                        <button
                            key={opt.id}
                            type='button'
                            onClick={() => setKind(opt.id)}
                            className={cn(
                                'cursor-pointer rounded-full px-2.5 py-1 text-[12px] transition-colors',
                                kind === opt.id
                                    ? 'bg-white font-semibold text-black'
                                    : 'bg-white/8 font-medium text-muted-foreground hover:bg-white/14',
                            )}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>

                <form
                    className='flex items-center gap-2'
                    onSubmit={e => {
                        e.preventDefault()
                        submit()
                    }}
                >
                    <input
                        type='text'
                        value={input}
                        onChange={e => setInput(e.target.value)}
                        placeholder={activeKind.placeholder}
                        autoComplete='off'
                        spellCheck={false}
                        className='min-h-10 min-w-0 flex-1 rounded-xl bg-fill px-3 font-mono text-[14px] outline-none placeholder:font-sans placeholder:text-label-tertiary'
                    />
                    <button
                        type='submit'
                        aria-label={`Добавить в ${meta.title}`}
                        disabled={!input.trim()}
                        className='flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-primary text-white disabled:opacity-40'
                    >
                        <IconPlus className='size-5' stroke={2.4} />
                    </button>
                </form>
            </div>

            {items.length === 0 ? (
                <div className='py-4 text-center text-[14px] text-muted-foreground'>
                    Пока нет правил
                </div>
            ) : (
                <div className='max-h-96 divide-y divide-white/10 overflow-y-auto'>
                    {items.map(item => (
                        <div
                            key={`${item.bucket}:${item.value}`}
                            className='flex min-h-11 items-center gap-2 py-1.5'
                        >
                            <span className='shrink-0 rounded-md bg-white/10 px-1.5 py-0.5 font-mono text-[11px] uppercase text-muted-foreground'>
                                {item.tag}
                            </span>
                            <span className='min-w-0 flex-1 break-all font-mono text-[13px]'>
                                {item.text}
                            </span>
                            <button
                                type='button'
                                aria-label={`Удалить ${item.value}`}
                                onClick={() =>
                                    onRemove(item.bucket, item.value)
                                }
                                className='flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-label-tertiary hover:bg-white/8 hover:text-destructive'
                            >
                                <IconX className='size-4' />
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </Group>
    )
}
