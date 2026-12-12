import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
    IconArrowDown,
    IconArrowUp,
    IconBan,
    IconCheck,
    IconCopy,
    IconDownload,
    IconHistory,
    IconLoader2,
    IconPlus,
    IconShield,
    IconUpload,
    IconWorld,
    IconX,
} from '@tabler/icons-react'
import {
    Group,
    IconTile,
    PageTitle,
    Row,
    Segmented,
    Switch,
} from '@/components/ios'
import { Sheet } from '@/components/sheet'
import { useRouting } from '@/hooks/usePanelData'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import type {
    CustomRouting,
    RouteAction,
    RoutingBackupInfo,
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

const MAX_IMPORT_BYTES = 1024 * 1024
const ALL_ACTIONS: RouteAction[] = ['block', 'direct', 'proxy']

type ImportMode = 'merge' | 'replace'

type ParsedImport =
    | {
          ok: true
          routing: CustomRouting
          hasOrder: boolean
          hasBlockQuic: boolean
          count: number
      }
    | { ok: false; error: string }

function serializeRouting(r: CustomRouting): string {
    const payload = {
        format: 'xkeen-panel-routes',
        version: 1,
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
    return JSON.stringify(payload, null, 2) + '\n'
}

async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
            return true
        }
    } catch {
        // Fallback below for plain HTTP (LAN IP) contexts where Clipboard API is restricted
    }
    try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        return ok
    } catch {
        return false
    }
}

function downloadRoutingFile(r: CustomRouting) {
    const blob = new Blob([serializeRouting(r)], {
        type: 'application/json;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'xkeen-routes.json'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseStringList(
    raw: unknown,
    field: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
    if (raw === undefined || raw === null) return { ok: true, values: [] }
    if (!Array.isArray(raw)) {
        return { ok: false, error: `Поле ${field} должно быть массивом строк` }
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (typeof item !== 'string') {
            return {
                ok: false,
                error: `Все элементы в ${field} должны быть строками`,
            }
        }
        const trimmed = item.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        out.push(trimmed)
    }
    return { ok: true, values: out }
}

function parseImportedGroup(
    raw: unknown,
    name: string,
): { ok: true; group: RoutingGroup } | { ok: false; error: string } {
    if (raw === undefined || raw === null) {
        return { ok: true, group: { domains: [], ips: [] } }
    }
    if (!isPlainObject(raw)) {
        return {
            ok: false,
            error: `Поле ${name} должно быть объектом { domains, ips }`,
        }
    }
    const domains = parseStringList(raw.domains, `${name}.domains`)
    if (!domains.ok) return domains
    const ips = parseStringList(raw.ips, `${name}.ips`)
    if (!ips.ok) return ips
    return { ok: true, group: { domains: domains.values, ips: ips.values } }
}

function parseImportedRouting(raw: string): ParsedImport {
    const trimmed = raw.trim()
    if (!trimmed) {
        return { ok: false, error: 'Вставьте JSON или выберите файл' }
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(trimmed)
    } catch {
        return {
            ok: false,
            error: 'Некорректный JSON — проверьте скобки и кавычки',
        }
    }

    if (!isPlainObject(parsed)) {
        return { ok: false, error: 'Ожидается JSON-объект с правилами' }
    }

    const root = isPlainObject(parsed.routing) ? parsed.routing : parsed

    const hasKnownField =
        'direct' in root ||
        'proxy' in root ||
        'block' in root ||
        'order' in root ||
        'block_quic' in root
    if (!hasKnownField) {
        return {
            ok: false,
            error: 'В JSON не найдены поля маршрутизации (direct, proxy, block)',
        }
    }

    let order: RouteAction[] = [...ALL_ACTIONS]
    let hasOrder = false
    if (root.order !== undefined) {
        if (!Array.isArray(root.order)) {
            return { ok: false, error: 'Поле order должно быть массивом' }
        }
        const next: RouteAction[] = []
        for (const item of root.order) {
            if (
                (item === 'block' || item === 'direct' || item === 'proxy') &&
                !next.includes(item)
            ) {
                next.push(item)
            }
        }
        for (const fallback of ALL_ACTIONS) {
            if (!next.includes(fallback)) next.push(fallback)
        }
        order = next
        hasOrder = true
    }

    let blockQuic = false
    let hasBlockQuic = false
    if (root.block_quic !== undefined) {
        if (typeof root.block_quic !== 'boolean') {
            return {
                ok: false,
                error: 'Поле block_quic должно быть true или false',
            }
        }
        blockQuic = root.block_quic
        hasBlockQuic = true
    }

    const direct = parseImportedGroup(root.direct, 'direct')
    if (!direct.ok) return direct
    const proxy = parseImportedGroup(root.proxy, 'proxy')
    if (!proxy.ok) return proxy
    const block = parseImportedGroup(root.block, 'block')
    if (!block.ok) return block

    const routing: CustomRouting = {
        order,
        block_quic: blockQuic,
        direct: direct.group,
        proxy: proxy.group,
        block: block.group,
    }
    const count =
        groupCount(routing.direct) +
        groupCount(routing.proxy) +
        groupCount(routing.block)

    return { ok: true, routing, hasOrder, hasBlockQuic, count }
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
    const backup = query.data?.backup ?? null
    const unavailable = query.data?.unavailable ?? ''
    const geoFiles = query.data?.geo_files ?? []

    const [draft, setDraft] = useState<CustomRouting>(DEFAULT_ROUTING)
    const [savedFlash, setSavedFlash] = useState(false)
    const [copiedFlash, setCopiedFlash] = useState(false)
    const [importOpen, setImportOpen] = useState(false)
    const [importNotice, setImportNotice] = useState('')
    const [confirmRollback, setConfirmRollback] = useState(false)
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
                backup?: RoutingBackupInfo | null
            }>('/api/routing', next),
        onSuccess: res => {
            setError('')
            setImportNotice('')
            setConfirmRollback(false)
            setDraft(cloneRouting(res.routing))
            qc.setQueryData<RoutingResponse>(['routing'], old =>
                old
                    ? {
                          ...old,
                          routing: res.routing,
                          backup: res.backup ?? old.backup,
                      }
                    : old,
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

    const rollback = useMutation({
        mutationFn: () =>
            api.post<{
                success: boolean
                restarting: boolean
                routing: CustomRouting
                backup?: RoutingBackupInfo | null
            }>('/api/routing/rollback'),
        onSuccess: res => {
            setError('')
            setConfirmRollback(false)
            setDraft(cloneRouting(res.routing))
            qc.setQueryData<RoutingResponse>(['routing'], old =>
                old
                    ? {
                          ...old,
                          routing: res.routing,
                          backup: res.backup ?? null,
                      }
                    : old,
            )
            if (res.restarting) {
                qc.setQueryData<Status>(['status'], old =>
                    old ? { ...old, restarting: true } : old,
                )
            }
            setImportNotice('Маршруты откачены к предыдущей сохранённой версии')
        },
        onError: err => {
            setConfirmRollback(false)
            setError(
                err instanceof Error
                    ? err.message
                    : 'Не удалось откатить маршруты',
            )
        },
    })

    const handleRollback = () => {
        if (!confirmRollback) {
            setConfirmRollback(true)
            return
        }
        rollback.mutate()
    }

    const formatBackupTime = (iso?: string) => {
        if (!iso) return ''
        const d = new Date(iso)
        if (Number.isNaN(d.getTime())) return ''
        return d.toLocaleString('ru-RU', {
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
        })
    }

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

    const handleCopyExport = async () => {
        const ok = await copyText(serializeRouting(draft))
        if (!ok) {
            setError(
                'Не удалось скопировать в буфер — воспользуйтесь скачиванием файла',
            )
            return
        }
        setError('')
        setCopiedFlash(true)
        setTimeout(() => setCopiedFlash(false), 2000)
    }

    const handleImport = (parsed: Extract<ParsedImport, { ok: true }>, mode: ImportMode) => {
        setError('')
        if (mode === 'replace') {
            setDraft(prev => ({
                order: parsed.hasOrder ? [...parsed.routing.order] : [...prev.order],
                block_quic: parsed.hasBlockQuic
                    ? !!parsed.routing.block_quic
                    : !!prev.block_quic,
                direct: {
                    domains: [...parsed.routing.direct.domains],
                    ips: [...parsed.routing.direct.ips],
                },
                proxy: {
                    domains: [...parsed.routing.proxy.domains],
                    ips: [...parsed.routing.proxy.ips],
                },
                block: {
                    domains: [...parsed.routing.block.domains],
                    ips: [...parsed.routing.block.ips],
                },
            }))
            setImportNotice(
                `Загружено правил: ${parsed.count} (режим «Заменить») — нажмите «Применить», чтобы сохранить в Xray`,
            )
            return
        }

        const next = cloneRouting(draft)
        let added = 0
        for (const action of ALL_ACTIONS) {
            for (const d of parsed.routing[action].domains) {
                if (!next[action].domains.includes(d)) {
                    next[action].domains.push(d)
                    added++
                }
            }
            for (const ip of parsed.routing[action].ips) {
                if (!next[action].ips.includes(ip)) {
                    next[action].ips.push(ip)
                    added++
                }
            }
        }
        setDraft(next)
        setImportNotice(
            added > 0
                ? `Добавлено новых правил: ${added} — нажмите «Применить», чтобы сохранить в Xray`
                : 'Все правила из импорта уже есть в вашем списке',
        )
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
                                        setImportNotice('')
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

            {importNotice && (
                <div className='rounded-card border border-primary/35 bg-primary/12 px-4 py-3 text-[15px] text-tint'>
                    {importNotice}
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

                    <div className='grid grid-cols-1 items-start gap-5 lg:grid-cols-2'>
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

                        <Group
                            title='Обмен маршрутами'
                            footer='Перед каждым применением панель сохраняет прошлую версию в резервную копию (routing.prev.json). Если xkeen -xtest не пройдёт, рабочий конфиг Xray вообще не затронется.'
                        >
                            <Row
                                icon={
                                    <IconTile color='#0a84ff'>
                                        <IconDownload
                                            className='size-[17px]'
                                            stroke={2.2}
                                        />
                                    </IconTile>
                                }
                                label='Экспортировать в файл'
                                hint='Скачать xkeen-routes.json'
                                onClick={() => downloadRoutingFile(draft)}
                            />
                            <Row
                                icon={
                                    <IconTile color='#5856d6'>
                                        {copiedFlash ? (
                                            <IconCheck
                                                className='size-[17px]'
                                                stroke={2.2}
                                            />
                                        ) : (
                                            <IconCopy
                                                className='size-[17px]'
                                                stroke={2.2}
                                            />
                                        )}
                                    </IconTile>
                                }
                                label={
                                    copiedFlash
                                        ? 'JSON скопирован'
                                        : 'Скопировать JSON'
                                }
                                hint='В буфер обмена, чтобы отправить в чат'
                                onClick={handleCopyExport}
                            />
                            <Row
                                icon={
                                    <IconTile color='#30d158'>
                                        <IconUpload
                                            className='size-[17px]'
                                            stroke={2.2}
                                        />
                                    </IconTile>
                                }
                                label='Импортировать маршруты'
                                hint='Из файла .json или вставить текстом'
                                tone='tint'
                                onClick={() => {
                                    setConfirmRollback(false)
                                    setImportOpen(true)
                                }}
                            />
                            {backup && (
                                <Row
                                    icon={
                                        <IconTile color='#ff9f0a'>
                                            {rollback.isPending ? (
                                                <IconLoader2 className='size-[17px] animate-spin' />
                                            ) : (
                                                <IconHistory
                                                    className='size-[17px]'
                                                    stroke={2.2}
                                                />
                                            )}
                                        </IconTile>
                                    }
                                    label={
                                        rollback.isPending
                                            ? 'Откатываю…'
                                            : confirmRollback
                                              ? 'Точно откатить маршруты?'
                                              : 'Откатить к прошлой версии'
                                    }
                                    hint={[
                                        formatBackupTime(backup.saved_at) &&
                                            `От ${formatBackupTime(backup.saved_at)}`,
                                        `${backup.rule_count} правил`,
                                        backup.block_quic ? 'QUIC выкл' : null,
                                    ]
                                        .filter(Boolean)
                                        .join(' · ')}
                                    tone={
                                        confirmRollback
                                            ? 'destructive'
                                            : undefined
                                    }
                                    disabled={
                                        rollback.isPending || save.isPending
                                    }
                                    onClick={handleRollback}
                                />
                            )}
                        </Group>
                    </div>

                    <ImportRoutesSheet
                        open={importOpen}
                        onClose={() => setImportOpen(false)}
                        onImport={handleImport}
                    />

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

function ImportRoutesSheet({
    open,
    onClose,
    onImport,
}: {
    open: boolean
    onClose: () => void
    onImport: (
        parsed: Extract<ParsedImport, { ok: true }>,
        mode: ImportMode,
    ) => void
}) {
    const [raw, setRaw] = useState('')
    const [mode, setMode] = useState<ImportMode>('merge')
    const [fileName, setFileName] = useState('')
    const [ioError, setIoError] = useState('')
    const fileInputRef = useRef<HTMLInputElement>(null)

    useEffect(() => {
        if (open) {
            setRaw('')
            setMode('merge')
            setFileName('')
            setIoError('')
        }
    }, [open])

    const parsed = useMemo(() => parseImportedRouting(raw), [raw])

    const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        if (file.size > MAX_IMPORT_BYTES) {
            setIoError('Файл слишком большой (максимум 1 МБ)')
            return
        }
        try {
            const text = await file.text()
            setIoError('')
            setFileName(file.name)
            setRaw(text)
        } catch {
            setIoError('Не удалось прочитать файл')
        }
    }

    const handlePaste = async () => {
        try {
            const text = await navigator.clipboard.readText()
            setIoError('')
            setFileName('')
            setRaw(text)
        } catch {
            setIoError(
                'Браузер не дал доступ к буферу — вставьте JSON в поле вручную (Ctrl+V)',
            )
        }
    }

    const confirm = () => {
        if (!parsed.ok) return
        onImport(parsed, mode)
        onClose()
    }

    const previewSummary = parsed.ok
        ? [
              `Direct: ${groupCount(parsed.routing.direct)}`,
              `Proxy: ${groupCount(parsed.routing.proxy)}`,
              `Block: ${groupCount(parsed.routing.block)}`,
              mode === 'replace' && parsed.hasBlockQuic
                  ? `QUIC: ${parsed.routing.block_quic ? 'выкл' : 'вкл'}`
                  : null,
              mode === 'replace' && parsed.hasOrder
                  ? `порядок: ${parsed.routing.order.map(a => ACTION_META[a].short).join(' → ')}`
                  : null,
          ]
              .filter(Boolean)
              .join(' · ')
        : ''

    return (
        <Sheet
            open={open}
            onClose={onClose}
            title='Импорт маршрутов'
            done={{
                label: 'Импортировать',
                onClick: confirm,
                disabled: !parsed.ok,
            }}
        >
            <Group
                title='Режим импорта'
                footer={
                    mode === 'merge'
                        ? 'Новые правила добавятся к вашим без дублей. Порядок групп и переключатель QUIC останутся как есть.'
                        : 'Текущие списки правил, порядок групп и переключатель QUIC будут заменены на данные из JSON.'
                }
            >
                <div className='py-2.5'>
                    <Segmented
                        options={[
                            { value: 'merge' as const, label: 'Добавить' },
                            { value: 'replace' as const, label: 'Заменить' },
                        ]}
                        value={mode}
                        onChange={setMode}
                        label='Режим импорта'
                    />
                </div>
            </Group>

            <Group
                title='JSON-файл или текст'
                footer={
                    ioError ? (
                        <span className='text-destructive'>{ioError}</span>
                    ) : !raw.trim() ? (
                        'Выберите файл xkeen-routes.json или вставьте JSON, который вам скинул друг.'
                    ) : !parsed.ok ? (
                        <span className='text-destructive'>{parsed.error}</span>
                    ) : (
                        <span className='text-success'>
                            Готово к импорту · {previewSummary}
                        </span>
                    )
                }
            >
                <input
                    ref={fileInputRef}
                    type='file'
                    accept='.json,application/json,text/plain'
                    onChange={handleFile}
                    className='hidden'
                />
                <div className='flex flex-wrap items-center gap-2 py-3'>
                    <button
                        type='button'
                        onClick={() => fileInputRef.current?.click()}
                        className='min-h-9 cursor-pointer rounded-full bg-primary/20 px-3.5 text-[14px] font-medium text-tint hover:bg-primary/30'
                    >
                        Выбрать файл .json
                    </button>
                    <button
                        type='button'
                        onClick={handlePaste}
                        className='min-h-9 cursor-pointer rounded-full bg-white/8 px-3.5 text-[14px] font-medium text-muted-foreground hover:bg-white/14'
                    >
                        Вставить из буфера
                    </button>
                    {fileName && (
                        <span className='truncate font-mono text-[12px] text-muted-foreground'>
                            {fileName}
                        </span>
                    )}
                </div>
                <div className='py-3'>
                    <textarea
                        value={raw}
                        onChange={e => {
                            setIoError('')
                            setRaw(e.target.value)
                        }}
                        rows={8}
                        spellCheck={false}
                        placeholder={
                            '{\n  "direct": { "domains": ["domain:example.ru"], "ips": [] },\n  "proxy": { "domains": ["domain:openai.com"], "ips": [] }\n}'
                        }
                        className='w-full resize-y rounded-xl bg-fill p-3 font-mono text-[13px] leading-relaxed outline-none placeholder:text-label-tertiary'
                    />
                </div>
                {parsed.ok && (
                    <Row
                        label={
                            mode === 'merge'
                                ? `Добавить правила (${parsed.count})`
                                : `Заменить на импорт (${parsed.count})`
                        }
                        tone='tint'
                        onClick={confirm}
                    />
                )}
            </Group>
        </Sheet>
    )
}
