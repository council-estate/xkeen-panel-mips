import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
    IconAlertCircleFilled,
    IconArrowDown,
    IconArrowUp,
    IconBan,
    IconCheck,
    IconChevronRight,
    IconCopy,
    IconDownload,
    IconHistory,
    IconLoader2,
    IconPencil,
    IconPlus,
    IconSearch,
    IconShield,
    IconUpload,
    IconWand,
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
    DomainStrategy,
    ExternalRoutingRule,
    RouteAction,
    RouteCheckResult,
    RoutingBackupInfo,
    RoutingGroup,
    RoutingNamedGroup,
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

const STRATEGY_OPTIONS: {
    value: DomainStrategy
    label: string
    hint: string
}[] = [
    {
        value: 'AsIs',
        label: 'AsIs',
        hint: 'Рекомендуется для роутера. Сайты проверяются только по доменам (SNI), трафик без домена — по IP. Максимально быстро и без лишних DNS-запросов.',
    },
    {
        value: 'IPIfNonMatch',
        label: 'IPIfNonMatch',
        hint: 'Сначала проверяет доменные правила; если ни одно не сработало (и нет общего правила проксирования выше), резолвит домен в IP и проверяет IP-правила.',
    },
    {
        value: 'IPOnDemand',
        label: 'IPOnDemand',
        hint: 'При встрече любого IP-правила (например geoip:ru или вашего CIDR) сразу резолвит домен в IP. Требует рабочий DNS в Xray и может чуть замедлять первый коннект.',
    },
]

function normalizeStrategy(raw: unknown): DomainStrategy | null {
    if (typeof raw !== 'string') return null
    switch (raw.trim().toLowerCase()) {
        case 'asis':
            return 'AsIs'
        case 'ipifnonmatch':
            return 'IPIfNonMatch'
        case 'ipondemand':
            return 'IPOnDemand'
        default:
            return null
    }
}

const DEFAULT_ROUTING: CustomRouting = {
    order: ['block', 'direct', 'proxy'],
    domain_strategy: 'AsIs',
    block_quic: false,
    direct_bittorrent: false,
    direct: { domains: [], ips: [] },
    proxy: { domains: [], ips: [] },
    block: { domains: [], ips: [] },
}

function cloneGroup(g?: RoutingGroup): RoutingGroup {
    const out: RoutingGroup = {
        domains: [...(g?.domains ?? [])],
        ips: [...(g?.ips ?? [])],
    }
    if (g?.groups && g.groups.length > 0) {
        out.groups = g.groups.map(sub => ({
            name: sub.name,
            domains: [...(sub.domains ?? [])],
            ips: [...(sub.ips ?? [])],
        }))
    }
    return out
}

function cloneRouting(r: CustomRouting): CustomRouting {
    return {
        order: [...r.order],
        domain_strategy: normalizeStrategy(r.domain_strategy) ?? 'AsIs',
        block_quic: !!r.block_quic,
        direct_bittorrent: !!r.direct_bittorrent,
        direct: cloneGroup(r.direct),
        proxy: cloneGroup(r.proxy),
        block: cloneGroup(r.block),
    }
}

function groupCount(g?: RoutingGroup): number {
    if (!g) return 0
    let n = (g.domains?.length ?? 0) + (g.ips?.length ?? 0)
    if (g.groups) {
        for (const sub of g.groups) {
            n += (sub.domains?.length ?? 0) + (sub.ips?.length ?? 0)
        }
    }
    return n
}

const MAX_IMPORT_BYTES = 1024 * 1024
const ALL_ACTIONS: RouteAction[] = ['block', 'direct', 'proxy']

type ImportMode = 'merge' | 'replace'

type ParsedImport =
    | {
          ok: true
          routing: CustomRouting
          hasOrder: boolean
          hasStrategy: boolean
          hasBlockQuic: boolean
          hasDirectBittorrent: boolean
          count: number
      }
    | { ok: false; error: string }

function serializeRouting(r: CustomRouting): string {
    const payload = {
        format: 'xkeen-panel-routes',
        version: 1,
        order: [...r.order],
        domain_strategy: normalizeStrategy(r.domain_strategy) ?? 'AsIs',
        block_quic: !!r.block_quic,
        direct_bittorrent: !!r.direct_bittorrent,
        direct: cloneGroup(r.direct),
        proxy: cloneGroup(r.proxy),
        block: cloneGroup(r.block),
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

function isGeoIPSpec(spec: string): boolean {
    const lower = spec.toLowerCase().trim()
    if (lower.startsWith('geoip:')) return true
    if (lower.startsWith('ext:')) {
        const rest = lower.slice(4)
        const idx = rest.indexOf(':')
        const file = idx > 0 ? rest.slice(0, idx) : rest
        const base = file.endsWith('.dat') ? file.slice(0, -4) : file
        return base.includes('geoip') || base.endsWith('ip')
    }
    return false
}

function splitMisplacedGeoIP(domains: string[], ips: string[]) {
    const cleanDomains: string[] = []
    const cleanIPs = [...ips]
    for (const d of domains) {
        if (isGeoIPSpec(d)) {
            if (!cleanIPs.includes(d)) cleanIPs.push(d)
        } else {
            cleanDomains.push(d)
        }
    }
    return { domains: cleanDomains, ips: cleanIPs }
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
    const fixedRoot = splitMisplacedGeoIP(domains.values, ips.values)
    let groups: RoutingNamedGroup[] | undefined
    if (raw.groups !== undefined && raw.groups !== null) {
        if (!Array.isArray(raw.groups)) {
            return {
                ok: false,
                error: `Поле ${name}.groups должно быть массивом групп`,
            }
        }
        groups = []
        for (let i = 0; i < raw.groups.length; i++) {
            const sub = raw.groups[i]
            if (!isPlainObject(sub) || typeof sub.name !== 'string') {
                return {
                    ok: false,
                    error: `Группа #${i + 1} в ${name}.groups должна иметь поле name`,
                }
            }
            const subName = sub.name.trim()
            if (!subName) continue
            const sd = parseStringList(sub.domains, `${name}.groups[${i}].domains`)
            if (!sd.ok) return sd
            const si = parseStringList(sub.ips, `${name}.groups[${i}].ips`)
            if (!si.ok) return si
            const fixedSub = splitMisplacedGeoIP(sd.values, si.values)
            groups.push({
                name: subName,
                domains: fixedSub.domains,
                ips: fixedSub.ips,
            })
        }
    }
    return {
        ok: true,
        group:
            groups && groups.length > 0
                ? { domains: fixedRoot.domains, ips: fixedRoot.ips, groups }
                : { domains: fixedRoot.domains, ips: fixedRoot.ips },
    }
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
        'domain_strategy' in root ||
        'block_quic' in root ||
        'direct_bittorrent' in root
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

    let domainStrategy: DomainStrategy = 'AsIs'
    let hasStrategy = false
    if (root.domain_strategy !== undefined) {
        const parsedStrategy = normalizeStrategy(root.domain_strategy)
        if (!parsedStrategy) {
            return {
                ok: false,
                error: 'Поле domain_strategy должно быть AsIs, IPIfNonMatch или IPOnDemand',
            }
        }
        domainStrategy = parsedStrategy
        hasStrategy = true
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

    let directBittorrent = false
    let hasDirectBittorrent = false
    if (root.direct_bittorrent !== undefined) {
        if (typeof root.direct_bittorrent !== 'boolean') {
            return {
                ok: false,
                error: 'Поле direct_bittorrent должно быть true или false',
            }
        }
        directBittorrent = root.direct_bittorrent
        hasDirectBittorrent = true
    }

    const direct = parseImportedGroup(root.direct, 'direct')
    if (!direct.ok) return direct
    const proxy = parseImportedGroup(root.proxy, 'proxy')
    if (!proxy.ok) return proxy
    const block = parseImportedGroup(root.block, 'block')
    if (!block.ok) return block

    const routing: CustomRouting = {
        order,
        domain_strategy: domainStrategy,
        block_quic: blockQuic,
        direct_bittorrent: directBittorrent,
        direct: direct.group,
        proxy: proxy.group,
        block: block.group,
    }
    const count =
        groupCount(routing.direct) +
        groupCount(routing.proxy) +
        groupCount(routing.block)

    return {
        ok: true,
        routing,
        hasOrder,
        hasStrategy,
        hasBlockQuic,
        hasDirectBittorrent,
        count,
    }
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
            if (isGeoIPSpec(part)) ips.push(part)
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
    const externalRules = query.data?.external_rules ?? []

    const [draft, setDraft] = useState<CustomRouting>(DEFAULT_ROUTING)
    const [savedFlash, setSavedFlash] = useState(false)
    const [copiedFlash, setCopiedFlash] = useState(false)
    const [importOpen, setImportOpen] = useState(false)
    const [presetsOpen, setPresetsOpen] = useState(false)
    const [browseGeoFile, setBrowseGeoFile] = useState<string | null>(null)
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

    const adopt = useMutation({
        mutationFn: (index: number) =>
            api.post<{
                success: boolean
                restarting: boolean
                routing: CustomRouting
                backup?: RoutingBackupInfo | null
                external_rules?: ExternalRoutingRule[]
            }>('/api/routing/adopt', {
                index,
                group_name: 'Из 05_routing.json',
            }),
        onSuccess: res => {
            setError('')
            setDraft(cloneRouting(res.routing))
            qc.setQueryData<RoutingResponse>(['routing'], old =>
                old
                    ? {
                          ...old,
                          routing: res.routing,
                          backup: res.backup ?? old.backup,
                          external_rules:
                              res.external_rules ?? old.external_rules,
                      }
                    : old,
            )
            if (res.restarting) {
                qc.setQueryData<Status>(['status'], old =>
                    old ? { ...old, restarting: true } : old,
                )
            }
            setImportNotice(
                'Правило перенесено в «Маршруты» (группа «Из 05_routing.json») и убрано из внешних правил',
            )
        },
        onError: err => {
            setError(
                err instanceof Error
                    ? err.message
                    : 'Не удалось перенести правило',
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
        groupName?: string,
    ) => {
        setError('')
        setDraft(prev => {
            const next = cloneRouting(prev)
            const cur = next[action]
            const targetGroup = groupName?.trim()
            if (targetGroup) {
                const groups = cur.groups ? [...cur.groups] : []
                let idx = groups.findIndex(
                    g => g.name.toLowerCase() === targetGroup.toLowerCase(),
                )
                if (idx === -1) {
                    groups.push({ name: targetGroup, domains: [], ips: [] })
                    idx = groups.length - 1
                }
                const sub = groups[idx]
                for (const d of entries.domains) {
                    if (!sub.domains.includes(d)) sub.domains.push(d)
                }
                for (const ip of entries.ips) {
                    if (!sub.ips.includes(ip)) sub.ips.push(ip)
                }
                cur.groups = groups
            } else {
                for (const d of entries.domains) {
                    if (!cur.domains.includes(d)) cur.domains.push(d)
                }
                for (const ip of entries.ips) {
                    if (!cur.ips.includes(ip)) cur.ips.push(ip)
                }
            }
            return next
        })
    }

    const createGroup = (action: RouteAction, name: string) => {
        const trimmed = name.trim()
        if (!trimmed) return
        setError('')
        setDraft(prev => {
            const next = cloneRouting(prev)
            const cur = next[action]
            const groups = cur.groups ? [...cur.groups] : []
            if (!groups.some(g => g.name.toLowerCase() === trimmed.toLowerCase())) {
                groups.push({ name: trimmed, domains: [], ips: [] })
            }
            cur.groups = groups
            return next
        })
    }

    const deleteGroup = (action: RouteAction, groupName: string) => {
        setError('')
        setDraft(prev => {
            const next = cloneRouting(prev)
            const cur = next[action]
            if (!cur.groups) return next
            const remaining = cur.groups.filter(g => g.name !== groupName)
            cur.groups = remaining.length > 0 ? remaining : undefined
            return next
        })
    }

    const renameGroup = (
        action: RouteAction,
        oldName: string,
        newName: string,
    ) => {
        const trimmed = newName.trim()
        if (!trimmed || trimmed === oldName) return
        setError('')
        setDraft(prev => {
            const next = cloneRouting(prev)
            const cur = next[action]
            if (!cur.groups) return next
            if (
                cur.groups.some(
                    g =>
                        g.name !== oldName &&
                        g.name.toLowerCase() === trimmed.toLowerCase(),
                )
            ) {
                return next
            }
            cur.groups = cur.groups.map(g =>
                g.name === oldName ? { ...g, name: trimmed } : g,
            )
            return next
        })
    }

    const removeRule = (
        action: RouteAction,
        bucket: 'domains' | 'ips',
        value: string,
        groupName?: string,
    ) => {
        setError('')
        setDraft(prev => {
            const next = cloneRouting(prev)
            const cur = next[action]
            if (groupName && cur.groups) {
                cur.groups = cur.groups.map(sub =>
                    sub.name === groupName
                        ? {
                              ...sub,
                              [bucket]: sub[bucket].filter(x => x !== value),
                          }
                        : sub,
                )
            } else {
                cur[bucket] = cur[bucket].filter(x => x !== value)
            }
            return next
        })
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
                domain_strategy: parsed.hasStrategy
                    ? parsed.routing.domain_strategy
                    : prev.domain_strategy,
                block_quic: parsed.hasBlockQuic
                    ? !!parsed.routing.block_quic
                    : !!prev.block_quic,
                direct_bittorrent: parsed.hasDirectBittorrent
                    ? !!parsed.routing.direct_bittorrent
                    : !!prev.direct_bittorrent,
                direct: cloneGroup(parsed.routing.direct),
                proxy: cloneGroup(parsed.routing.proxy),
                block: cloneGroup(parsed.routing.block),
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
            for (const sub of parsed.routing[action].groups ?? []) {
                const groups = next[action].groups ?? []
                let target = groups.find(
                    g => g.name.toLowerCase() === sub.name.toLowerCase(),
                )
                if (!target) {
                    target = { name: sub.name, domains: [], ips: [] }
                    groups.push(target)
                }
                for (const d of sub.domains) {
                    if (!target.domains.includes(d)) {
                        target.domains.push(d)
                        added++
                    }
                }
                for (const ip of sub.ips) {
                    if (!target.ips.includes(ip)) {
                        target.ips.push(ip)
                        added++
                    }
                }
                next[action].groups = groups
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
                    <RouteChecker
                        draft={draft}
                        dirty={dirty}
                        onQuickAdd={(action, targets, groupName) => {
                            const entries: RoutingGroup = {
                                domains: [],
                                ips: [],
                            }
                            for (const t of targets) {
                                if (t.kind === 'domain') {
                                    const val = `domain:${t.value}`
                                    if (!entries.domains.includes(val)) {
                                        entries.domains.push(val)
                                    }
                                } else {
                                    if (!entries.ips.includes(t.value)) {
                                        entries.ips.push(t.value)
                                    }
                                }
                            }
                            const next = cloneRouting(draft)
                            const targetGroup = groupName?.trim()

                            for (const other of ALL_ACTIONS) {
                                if (other === action) continue
                                next[other].domains = next[other].domains.filter(
                                    d => !entries.domains.includes(d),
                                )
                                next[other].ips = next[other].ips.filter(
                                    ip => !entries.ips.includes(ip),
                                )
                                if (next[other].groups) {
                                    const updated = next[other].groups
                                        .map(sub => ({
                                            ...sub,
                                            domains: sub.domains.filter(
                                                d => !entries.domains.includes(d),
                                            ),
                                            ips: sub.ips.filter(
                                                ip => !entries.ips.includes(ip),
                                            ),
                                        }))
                                        .filter(
                                            sub =>
                                                !targetGroup ||
                                                sub.name.toLowerCase() !==
                                                    targetGroup.toLowerCase() ||
                                                sub.domains.length > 0 ||
                                                sub.ips.length > 0,
                                        )
                                    next[other].groups =
                                        updated.length > 0 ? updated : undefined
                                }
                            }

                            if (targetGroup) {
                                // Move any matching top-level items into the named group so they aren't duplicated
                                next[action].domains = next[action].domains.filter(
                                    d => !entries.domains.includes(d),
                                )
                                next[action].ips = next[action].ips.filter(
                                    ip => !entries.ips.includes(ip),
                                )
                                const groups = next[action].groups
                                    ? [...next[action].groups]
                                    : []
                                let idx = groups.findIndex(
                                    g =>
                                        g.name.toLowerCase() ===
                                        targetGroup.toLowerCase(),
                                )
                                if (idx === -1) {
                                    groups.push({
                                        name: targetGroup,
                                        domains: [],
                                        ips: [],
                                    })
                                    idx = groups.length - 1
                                }
                                for (const d of entries.domains) {
                                    if (!groups[idx].domains.includes(d)) {
                                        groups[idx].domains.push(d)
                                    }
                                }
                                for (const ip of entries.ips) {
                                    if (!groups[idx].ips.includes(ip)) {
                                        groups[idx].ips.push(ip)
                                    }
                                }
                                next[action].groups = groups
                            } else {
                                for (const d of entries.domains) {
                                    if (!next[action].domains.includes(d)) {
                                        next[action].domains.push(d)
                                    }
                                }
                                for (const ip of entries.ips) {
                                    if (!next[action].ips.includes(ip)) {
                                        next[action].ips.push(ip)
                                    }
                                }
                            }

                            setDraft(next)
                            const label =
                                targets.length === 1
                                    ? targets[0].value
                                    : `${targets.length} адресов`
                            const groupHint = targetGroup
                                ? ` (группа «${targetGroup}»)`
                                : ''
                            setImportNotice(
                                `Добавлено ${label} в ${ACTION_META[action].title}${groupHint} — нажмите «Применить», чтобы сохранить в Xray`,
                            )
                            return next
                        }}
                    />

                    <div className='grid grid-cols-1 items-start gap-5 lg:grid-cols-2'>
                        <Group
                            title='Протоколы'
                            footer='QUIC (UDP/443 → block) переводит браузеры на TCP/TLS для точного определения SNI. BitTorrent → direct пускает распознанный торрент-трафик мимо VPN (для шифрованного P2P можно дополнительно исключить порт клиента в Настройки → XKeen).'
                        >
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
                            <Row
                                icon={
                                    <IconTile color='#30d158'>
                                        <IconDownload
                                            className='size-[17px]'
                                            stroke={2.2}
                                        />
                                    </IconTile>
                                }
                                label='Торренты напрямую (Direct)'
                                hint='protocol: bittorrent → direct'
                                trailing={
                                    <Switch
                                        checked={!!draft.direct_bittorrent}
                                        onChange={next => {
                                            setError('')
                                            setDraft(prev => ({
                                                ...prev,
                                                direct_bittorrent: next,
                                            }))
                                        }}
                                        label='Торренты напрямую (Direct)'
                                    />
                                }
                            />
                        </Group>

                        <Group
                            title='Стратегия маршрутизации (domainStrategy)'
                            footer={
                                (
                                    STRATEGY_OPTIONS.find(
                                        o =>
                                            o.value ===
                                            (draft.domain_strategy ?? 'AsIs'),
                                    ) ?? STRATEGY_OPTIONS[0]
                                ).hint
                            }
                        >
                            <div className='flex min-h-[60px] items-center py-2.5'>
                                <div className='w-full'>
                                    <Segmented
                                        options={STRATEGY_OPTIONS.map(o => ({
                                            value: o.value,
                                            label: o.label,
                                        }))}
                                        value={draft.domain_strategy ?? 'AsIs'}
                                        onChange={next => {
                                            setError('')
                                            setDraft(prev => ({
                                                ...prev,
                                                domain_strategy: next,
                                            }))
                                        }}
                                        label='Стратегия маршрутизации'
                                    />
                                </div>
                            </div>
                        </Group>
                    </div>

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
                                    <IconTile color='#af52de'>
                                        <IconWand
                                            className='size-[17px]'
                                            stroke={2.2}
                                        />
                                    </IconTile>
                                }
                                label='Готовые пресеты правил'
                                hint='AdBlock, РФ-сервисы, Discord, Telegram, соцсети'
                                tone='tint'
                                onClick={() => setPresetsOpen(true)}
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

                    <RoutePresetsSheet
                        open={presetsOpen}
                        onClose={() => setPresetsOpen(false)}
                        geoFiles={geoFiles}
                        onApplyPreset={(action, groupName, entries) => {
                            addRules(action, entries, groupName)
                            setImportNotice(
                                `Добавлен пресет «${groupName}» в ${ACTION_META[action].title} — нажмите «Применить», чтобы сохранить в Xray`,
                            )
                        }}
                    />

                    <GeoDatBrowserSheet
                        file={browseGeoFile}
                        onClose={() => setBrowseGeoFile(null)}
                        onAdd={(action, expr, isIP) => {
                            addRules(
                                action,
                                isIP
                                    ? { domains: [], ips: [expr] }
                                    : { domains: [expr], ips: [] },
                            )
                            setImportNotice(
                                `Добавлено ${expr} в ${ACTION_META[action].title} — нажмите «Применить», чтобы сохранить в Xray`,
                            )
                        }}
                    />

                    <div className='grid grid-cols-1 items-start gap-5 lg:grid-cols-3'>
                        {draft.order.map((action, idx) => (
                            <RulePanel
                                key={action}
                                action={action}
                                priority={idx + 1}
                                group={draft[action]}
                                geoFiles={geoFiles}
                                onAdd={(entries, groupName) =>
                                    addRules(action, entries, groupName)
                                }
                                onRemove={(bucket, value, groupName) =>
                                    removeRule(action, bucket, value, groupName)
                                }
                                onCreateGroup={name =>
                                    createGroup(action, name)
                                }
                                onDeleteGroup={name =>
                                    deleteGroup(action, name)
                                }
                                onRenameGroup={(oldName, newName) =>
                                    renameGroup(action, oldName, newName)
                                }
                            />
                        ))}
                    </div>

                    {externalRules.length > 0 && (
                        <ExternalRulesSection
                            rules={externalRules}
                            adopting={adopt.isPending}
                            onAdopt={idx => adopt.mutate(idx)}
                        />
                    )}

                    {geoFiles.length > 0 && (
                        <Group
                            title='Доступные геобазы на роутере'
                            footer='Нажмите на файл геобазы, чтобы посмотреть и найти все категории внутри и добавить их в 1 клик.'
                        >
                            <div className='flex flex-wrap gap-2 py-3'>
                                {geoFiles.map(file => (
                                    <button
                                        key={file}
                                        type='button'
                                        onClick={() => setBrowseGeoFile(file)}
                                        className='cursor-pointer rounded-full border border-white/15 bg-white/8 px-3 py-1 font-mono text-[13px] text-foreground/90 transition-colors hover:border-primary/50 hover:bg-primary/15 hover:text-tint'
                                    >
                                        {file}
                                    </button>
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
    onCreateGroup,
    onDeleteGroup,
    onRenameGroup,
}: {
    action: RouteAction
    priority: number
    group: RoutingGroup
    geoFiles: string[]
    onAdd: (
        entries: { domains: string[]; ips: string[] },
        groupName?: string,
    ) => void
    onRemove: (
        bucket: 'domains' | 'ips',
        value: string,
        groupName?: string,
    ) => void
    onCreateGroup: (name: string) => void
    onDeleteGroup: (name: string) => void
    onRenameGroup: (oldName: string, newName: string) => void
}) {
    const meta = ACTION_META[action]
    const [kind, setKind] = useState<RuleKind>('domain')
    const [input, setInput] = useState('')
    const [filterText, setFilterText] = useState('')
    const [targetGroup, setTargetGroup] = useState('')
    const [creatingGroup, setCreatingGroup] = useState(false)
    const [newGroupName, setNewGroupName] = useState('')
    const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
    const [renameValue, setRenameValue] = useState('')
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

    const activeKind =
        KIND_OPTIONS.find(k => k.id === kind) ?? KIND_OPTIONS[0]

    const subGroups = group.groups ?? []
    const validTargetGroup =
        targetGroup && subGroups.some(g => g.name === targetGroup)
            ? targetGroup
            : ''

    const hasDoubleSlashRegex =
        kind === 'regexp' && /\\\\[wdsb.\-+*?^$()[\]{}|]/i.test(input)
    const bareWordDomain =
        kind === 'domain' &&
        input.trim().length > 0 &&
        !input.includes('.') &&
        !input.includes(':') &&
        !input.includes(' ')

    const submit = () => {
        const parsed = parseEntries(input, kind, geoFiles)
        if (parsed.domains.length === 0 && parsed.ips.length === 0) return
        onAdd(parsed, validTargetGroup || undefined)
        setInput('')
    }

    const submitNewGroup = () => {
        const name = newGroupName.trim()
        if (!name) return
        onCreateGroup(name)
        setTargetGroup(name)
        setNewGroupName('')
        setCreatingGroup(false)
    }

    const submitRename = () => {
        if (!renamingGroup) return
        const trimmed = renameValue.trim()
        if (trimmed && trimmed !== renamingGroup) {
            onRenameGroup(renamingGroup, trimmed)
            if (targetGroup === renamingGroup) setTargetGroup(trimmed)
        }
        setRenamingGroup(null)
        setRenameValue('')
    }

    const filterLower = filterText.trim().toLowerCase()
    const matchesFilter = (text: string, value: string) =>
        !filterLower ||
        text.toLowerCase().includes(filterLower) ||
        value.toLowerCase().includes(filterLower)

    const toItems = (domains: string[], ips: string[]) =>
        [
            ...domains.map(value => ({
                bucket: 'domains' as const,
                value,
                ...classifyRuleBadge(value, 'domains'),
            })),
            ...ips.map(value => ({
                bucket: 'ips' as const,
                value,
                ...classifyRuleBadge(value, 'ips'),
            })),
        ].filter(item => matchesFilter(item.text, item.value))

    const rootItems = toItems(group.domains, group.ips)
    const totalCount = groupCount(group)

    return (
        <Group
            title={
                <span className='flex items-center gap-2'>
                    <span
                        className={cn('size-2 rounded-full', meta.dot)}
                    />
                    #{priority} · {meta.title} ({totalCount})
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

                {/* Group target selector + inline group creator */}
                <div className='flex flex-wrap items-center gap-1.5'>
                    <button
                        type='button'
                        onClick={() => setTargetGroup('')}
                        className={cn(
                            'cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                            validTargetGroup === ''
                                ? 'bg-primary/25 text-tint'
                                : 'bg-white/6 text-muted-foreground hover:bg-white/12',
                        )}
                    >
                        Общие
                    </button>
                    {subGroups.map(sub => (
                        <button
                            key={sub.name}
                            type='button'
                            onClick={() => setTargetGroup(sub.name)}
                            className={cn(
                                'cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                                validTargetGroup === sub.name
                                    ? 'bg-primary/25 text-tint'
                                    : 'bg-white/6 text-muted-foreground hover:bg-white/12',
                            )}
                        >
                            {sub.name}
                        </button>
                    ))}
                    {creatingGroup ? (
                        <form
                            className='flex items-center gap-1'
                            onSubmit={e => {
                                e.preventDefault()
                                submitNewGroup()
                            }}
                        >
                            <input
                                type='text'
                                value={newGroupName}
                                onChange={e => setNewGroupName(e.target.value)}
                                placeholder='Название группы'
                                autoFocus
                                className='h-6 w-28 rounded-full bg-fill px-2.5 text-[11px] outline-none placeholder:text-label-tertiary'
                            />
                            <button
                                type='submit'
                                disabled={!newGroupName.trim()}
                                className='flex size-6 cursor-pointer items-center justify-center rounded-full bg-primary text-white disabled:opacity-40'
                                aria-label='Создать группу'
                            >
                                <IconCheck className='size-3.5' stroke={2.5} />
                            </button>
                            <button
                                type='button'
                                onClick={() => {
                                    setCreatingGroup(false)
                                    setNewGroupName('')
                                }}
                                className='flex size-6 cursor-pointer items-center justify-center rounded-full bg-white/8 text-muted-foreground'
                                aria-label='Отменить создание группы'
                            >
                                <IconX className='size-3.5' />
                            </button>
                        </form>
                    ) : (
                        <button
                            type='button'
                            onClick={() => setCreatingGroup(true)}
                            className='cursor-pointer rounded-full border border-dashed border-white/20 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-white/35 hover:text-foreground'
                        >
                            + Группа
                        </button>
                    )}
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
                        placeholder={
                            validTargetGroup
                                ? `[${validTargetGroup}] ${activeKind.placeholder}`
                                : activeKind.placeholder
                        }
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

                {hasDoubleSlashRegex && (
                    <div className='flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[12px] text-warning'>
                        <span>
                            Обнаружен двойной слэш (из JSON) — регэксп не
                            сработает
                        </span>
                        <button
                            type='button'
                            onClick={() =>
                                setInput(prev => prev.replace(/\\\\/g, '\\'))
                            }
                            className='cursor-pointer rounded-full bg-warning/20 px-2 py-0.5 font-medium hover:bg-warning/30'
                        >
                            Исправить
                        </button>
                    </div>
                )}

                {bareWordDomain && (
                    <div className='flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[12px] text-warning'>
                        <span>
                            Без точки «Домен» не совпадёт — нужен тип «Слово»?
                        </span>
                        <button
                            type='button'
                            onClick={() => setKind('keyword')}
                            className='cursor-pointer rounded-full bg-warning/20 px-2 py-0.5 font-medium hover:bg-warning/30'
                        >
                            Переключить на Слово
                        </button>
                    </div>
                )}

                {totalCount > 5 && (
                    <div className='relative flex items-center'>
                        <IconSearch
                            className='pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground'
                            stroke={2.2}
                        />
                        <input
                            type='text'
                            value={filterText}
                            onChange={e => setFilterText(e.target.value)}
                            placeholder='Поиск по правилам…'
                            className='h-8 w-full rounded-xl bg-white/6 pl-8 pr-7 text-[12.5px] outline-none placeholder:text-label-tertiary'
                        />
                        {filterText && (
                            <button
                                type='button'
                                onClick={() => setFilterText('')}
                                aria-label='Очистить поиск'
                                className='absolute right-2 cursor-pointer text-muted-foreground hover:text-foreground'
                            >
                                <IconX className='size-3.5' />
                            </button>
                        )}
                    </div>
                )}
            </div>

            {totalCount === 0 && subGroups.length === 0 ? (
                <div className='py-4 text-center text-[14px] text-muted-foreground'>
                    Пока нет правил
                </div>
            ) : (
                <div className='flex max-h-[420px] flex-col gap-2 overflow-y-auto py-2'>
                    {subGroups.map(sub => {
                        const subItems = toItems(sub.domains, sub.ips)
                        const rawSubTotal = sub.domains.length + sub.ips.length
                        if (
                            filterLower &&
                            subItems.length === 0 &&
                            !sub.name.toLowerCase().includes(filterLower)
                        ) {
                            return null
                        }
                        const isCollapsed =
                            !filterLower && !!collapsed[sub.name]
                        const isRenaming = renamingGroup === sub.name
                        return (
                            <div
                                key={sub.name}
                                className='rounded-2xl border border-white/10 bg-white/[0.03] px-3 py-1.5'
                            >
                                <div className='flex items-center gap-1'>
                                    {isRenaming ? (
                                        <form
                                            className='flex min-h-8 min-w-0 flex-1 items-center gap-1'
                                            onSubmit={e => {
                                                e.preventDefault()
                                                submitRename()
                                            }}
                                        >
                                            <input
                                                type='text'
                                                value={renameValue}
                                                onChange={e =>
                                                    setRenameValue(
                                                        e.target.value,
                                                    )
                                                }
                                                autoFocus
                                                className='h-7 min-w-0 flex-1 rounded-lg bg-fill px-2 text-[12.5px] outline-none'
                                            />
                                            <button
                                                type='submit'
                                                aria-label='Сохранить название'
                                                className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-white'
                                            >
                                                <IconCheck
                                                    className='size-3.5'
                                                    stroke={2.5}
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                aria-label='Отменить'
                                                onClick={() =>
                                                    setRenamingGroup(null)
                                                }
                                                className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/8 text-muted-foreground'
                                            >
                                                <IconX className='size-3.5' />
                                            </button>
                                        </form>
                                    ) : (
                                        <>
                                            <button
                                                type='button'
                                                onClick={() =>
                                                    setCollapsed(prev => ({
                                                        ...prev,
                                                        [sub.name]:
                                                            !prev[sub.name],
                                                    }))
                                                }
                                                className='flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[13px] font-semibold'
                                            >
                                                <IconChevronRight
                                                    className={cn(
                                                        'size-3.5 shrink-0 text-muted-foreground transition-transform',
                                                        !isCollapsed &&
                                                            'rotate-90',
                                                    )}
                                                    stroke={2.4}
                                                />
                                                <span className='truncate'>
                                                    {sub.name}
                                                </span>
                                                <span className='font-mono text-[11px] font-normal text-muted-foreground'>
                                                    ({rawSubTotal})
                                                </span>
                                            </button>
                                            <button
                                                type='button'
                                                title='Переименовать группу'
                                                aria-label={`Переименовать группу ${sub.name}`}
                                                onClick={() => {
                                                    setRenamingGroup(sub.name)
                                                    setRenameValue(sub.name)
                                                }}
                                                className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-label-tertiary hover:bg-white/8 hover:text-foreground'
                                            >
                                                <IconPencil className='size-3.5' />
                                            </button>
                                            <button
                                                type='button'
                                                title='Удалить группу'
                                                aria-label={`Удалить группу ${sub.name}`}
                                                onClick={() => {
                                                    if (
                                                        targetGroup === sub.name
                                                    ) {
                                                        setTargetGroup('')
                                                    }
                                                    onDeleteGroup(sub.name)
                                                }}
                                                className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-label-tertiary hover:bg-white/8 hover:text-destructive'
                                            >
                                                <IconX className='size-3.5' />
                                            </button>
                                        </>
                                    )}
                                </div>
                                {!isCollapsed && (
                                    <div className='divide-y divide-white/8 pt-1'>
                                        {subItems.length === 0 ? (
                                            <div className='py-2 text-[12px] text-muted-foreground'>
                                                Пустая группа — выберите её выше
                                                и добавьте хосты
                                            </div>
                                        ) : (
                                            subItems.map(item => (
                                                <div
                                                    key={`${item.bucket}:${item.value}`}
                                                    className='flex min-h-9 items-center gap-2 py-1'
                                                >
                                                    <span className='shrink-0 rounded-md bg-white/10 px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground'>
                                                        {item.tag}
                                                    </span>
                                                    <span className='min-w-0 flex-1 break-all font-mono text-[12.5px]'>
                                                        {item.text}
                                                    </span>
                                                    <button
                                                        type='button'
                                                        aria-label={`Удалить ${item.value}`}
                                                        onClick={() =>
                                                            onRemove(
                                                                item.bucket,
                                                                item.value,
                                                                sub.name,
                                                            )
                                                        }
                                                        className='flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-label-tertiary hover:bg-white/8 hover:text-destructive'
                                                    >
                                                        <IconX className='size-3.5' />
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                )}
                            </div>
                        )
                    })}

                    {rootItems.length > 0 && (
                        <div className='divide-y divide-white/10'>
                            {rootItems.map(item => (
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
                </div>
            )}
        </Group>
    )
}

function ExternalRulesSection({
    rules,
    adopting,
    onAdopt,
}: {
    rules: ExternalRoutingRule[]
    adopting: boolean
    onAdopt: (index: number) => void
}) {
    const [open, setOpen] = useState(false)
    const [filter, setFilter] = useState<'all' | RouteAction>('all')
    const [confirmIdx, setConfirmIdx] = useState<number | null>(null)

    const visible =
        filter === 'all' ? rules : rules.filter(r => r.action === filter)

    return (
        <Group
            title='Остальные правила из 05_routing.json'
            footer='Показывает правила, добавленные вручную, другой панелью, вкладкой «Сайты», а также базовые правила локальных сетей и RU/BY. Простые ручные правила можно перенести в «Маршруты» (оригинал при этом вырезается с проверкой xkeen -xtest).'
        >
            <button
                type='button'
                onClick={() => setOpen(v => !v)}
                className='flex min-h-[52px] w-full cursor-pointer items-center justify-between gap-3 py-2 text-left text-[15px]'
            >
                <span className='font-medium'>
                    {open
                        ? 'Скрыть внешние правила'
                        : `Показать правила из конфига (${rules.length})`}
                </span>
                <IconChevronRight
                    className={cn(
                        'size-4 shrink-0 text-label-tertiary transition-transform',
                        open && 'rotate-90',
                    )}
                    stroke={2.5}
                />
            </button>

            {open && (
                <div className='flex flex-col gap-3 py-3'>
                    <div className='flex flex-wrap gap-1.5'>
                        {(
                            [
                                { id: 'all', label: `Все (${rules.length})` },
                                {
                                    id: 'direct',
                                    label: `Direct (${rules.filter(r => r.action === 'direct').length})`,
                                },
                                {
                                    id: 'proxy',
                                    label: `Proxy (${rules.filter(r => r.action === 'proxy').length})`,
                                },
                                {
                                    id: 'block',
                                    label: `Block (${rules.filter(r => r.action === 'block').length})`,
                                },
                            ] as const
                        ).map(opt => (
                            <button
                                key={opt.id}
                                type='button'
                                onClick={() => setFilter(opt.id)}
                                className={cn(
                                    'cursor-pointer rounded-full px-2.5 py-1 text-[12px] transition-colors',
                                    filter === opt.id
                                        ? 'bg-white font-semibold text-black'
                                        : 'bg-white/8 font-medium text-muted-foreground hover:bg-white/14',
                                )}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>

                    <div className='flex flex-col gap-2'>
                        {visible.map(rule => {
                            const entries = [
                                ...(rule.domains ?? []),
                                ...(rule.ips ?? []),
                            ]
                            const extras = [
                                rule.network && `net: ${rule.network}`,
                                rule.port && `port: ${rule.port}`,
                                rule.protocol &&
                                    rule.protocol.length > 0 &&
                                    `proto: ${rule.protocol.join(',')}`,
                                rule.inbound_tags &&
                                    rule.inbound_tags.length > 0 &&
                                    `in: ${rule.inbound_tags.join(',')}`,
                            ].filter(Boolean)

                            return (
                                <div
                                    key={`${rule.index}-${rule.target}-${rule.label}`}
                                    className='flex flex-col gap-1.5 rounded-2xl border border-white/8 bg-white/[0.03] p-3'
                                >
                                    <div className='flex flex-wrap items-center justify-between gap-2'>
                                        <div className='flex flex-wrap items-center gap-2'>
                                            <span className='font-mono text-[12px] text-muted-foreground'>
                                                #{rule.index}
                                            </span>
                                            <span
                                                className={cn(
                                                    'rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                                                    ACTION_BADGE[rule.action],
                                                )}
                                            >
                                                {ACTION_META[rule.action].short}
                                            </span>
                                            <span className='text-[13px] font-medium'>
                                                {rule.label}
                                            </span>
                                        </div>
                                        <div className='flex items-center gap-2'>
                                            {rule.importable && (
                                                <button
                                                    type='button'
                                                    disabled={adopting}
                                                    onClick={() => {
                                                        if (
                                                            confirmIdx !==
                                                            rule.index
                                                        ) {
                                                            setConfirmIdx(
                                                                rule.index,
                                                            )
                                                            return
                                                        }
                                                        setConfirmIdx(null)
                                                        onAdopt(rule.index)
                                                    }}
                                                    className={cn(
                                                        'cursor-pointer rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition-colors disabled:opacity-45',
                                                        confirmIdx ===
                                                            rule.index
                                                            ? 'bg-warning/25 text-warning'
                                                            : 'bg-primary/20 text-tint hover:bg-primary/30',
                                                    )}
                                                >
                                                    {adopting
                                                        ? 'Переношу…'
                                                        : confirmIdx ===
                                                            rule.index
                                                          ? 'Точно перенести?'
                                                          : 'Перенести в Маршруты'}
                                                </button>
                                            )}
                                            <span className='font-mono text-[12px] text-muted-foreground'>
                                                → {rule.target}
                                            </span>
                                        </div>
                                    </div>
                                    {extras.length > 0 && (
                                        <div className='font-mono text-[11px] text-muted-foreground'>
                                            {extras.join(' · ')}
                                        </div>
                                    )}
                                    {entries.length > 0 && (
                                        <div className='flex flex-wrap gap-1.5 pt-0.5'>
                                            {entries.map(item => (
                                                <code
                                                    key={item}
                                                    className='break-all rounded-md bg-white/8 px-1.5 py-0.5 font-mono text-[11.5px] text-foreground/90'
                                                >
                                                    {item}
                                                </code>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )
                        })}
                    </div>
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
              mode === 'replace' && parsed.hasStrategy
                  ? `стратегия: ${parsed.routing.domain_strategy}`
                  : null,
              mode === 'replace' && parsed.hasBlockQuic
                  ? `QUIC: ${parsed.routing.block_quic ? 'выкл' : 'вкл'}`
                  : null,
              mode === 'replace' && parsed.hasDirectBittorrent
                  ? `Торренты: ${parsed.routing.direct_bittorrent ? 'direct' : 'как обычно'}`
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

const ACTION_BADGE: Record<RouteAction, string> = {
    direct: 'border-success/40 bg-success/15 text-success',
    proxy: 'border-primary/45 bg-primary/18 text-tint',
    block: 'border-destructive/40 bg-destructive/15 text-destructive',
}

const KIND_LABEL: Record<RouteCheckResult['kind'], string> = {
    domain: 'домен',
    ip: 'IP',
    cidr: 'CIDR',
}

function RouteChecker({
    draft,
    dirty,
    onQuickAdd,
}: {
    draft: CustomRouting
    dirty: boolean
    onQuickAdd: (
        action: RouteAction,
        targets: { value: string; kind: RouteCheckResult['kind'] }[],
        groupName?: string,
    ) => CustomRouting
}) {
    const [query, setQuery] = useState('')
    const [result, setResult] = useState<RouteCheckResult | null>(null)
    const [checkError, setCheckError] = useState('')

    const check = useMutation({
        mutationFn: (payload: { query: string; draft?: CustomRouting }) =>
            api.post<RouteCheckResult>('/api/routing/check', payload),
        onSuccess: res => {
            setCheckError('')
            setResult(res)
        },
        onError: err => {
            setResult(null)
            setCheckError(
                err instanceof Error ? err.message : 'Не удалось проверить',
            )
        },
    })

    const runCheck = (rawQuery: string, customDraft?: CustomRouting) => {
        const q = rawQuery.trim()
        if (!q) return
        const simDraft = customDraft ?? (dirty ? draft : undefined)
        check.mutate({ query: q, draft: simDraft })
    }

    const verdictAction = result?.verdict.action
    const verdictMeta = verdictAction ? ACTION_META[verdictAction] : null
    const VerdictIcon = verdictMeta?.icon

    return (
        <Group
            title='Проверка маршрута'
            footer='Проверяет адрес по реальной цепочке: исключения XKeen (ip_exclude.lst) → «Сайты» → локальные сети → ваши «Маршруты» → правила 05_routing.json и геобазы .dat на роутере.'
        >
            <div className='flex flex-col gap-3 py-3'>
                <form
                    className='flex items-center gap-2'
                    onSubmit={e => {
                        e.preventDefault()
                        runCheck(query)
                    }}
                >
                    <div className='relative flex min-w-0 flex-1 items-center'>
                        <IconSearch
                            className='pointer-events-none absolute left-3 size-4 text-muted-foreground'
                            stroke={2.2}
                        />
                        <input
                            type='text'
                            value={query}
                            onChange={e => setQuery(e.target.value)}
                            placeholder='Домен, URL, IP или CIDR (например sberbank.ru или 77.88.55.242)'
                            autoComplete='off'
                            spellCheck={false}
                            className='min-h-10 w-full rounded-xl bg-fill py-2 pl-9 pr-3 font-mono text-[14px] outline-none placeholder:font-sans placeholder:text-label-tertiary'
                        />
                    </div>
                    <button
                        type='submit'
                        disabled={!query.trim() || check.isPending}
                        className='flex min-h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-4 text-[14px] font-semibold text-white disabled:opacity-45'
                    >
                        {check.isPending && (
                            <IconLoader2 className='size-4 animate-spin' />
                        )}
                        Проверить
                    </button>
                </form>

                {checkError && (
                    <div className='rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-[14px] text-destructive'>
                        {checkError}
                    </div>
                )}

                {result && verdictMeta && VerdictIcon && (
                    <div className='flex flex-col gap-3 rounded-2xl border border-white/10 bg-white/[0.04] p-3.5'>
                        <div className='flex flex-wrap items-center justify-between gap-2'>
                            <div className='flex min-w-0 flex-wrap items-center gap-2'>
                                <span
                                    className={cn(
                                        'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] font-semibold',
                                        ACTION_BADGE[result.verdict.action],
                                    )}
                                >
                                    <VerdictIcon
                                        className='size-3.5'
                                        stroke={2.4}
                                    />
                                    {verdictMeta.title}
                                </span>
                                <span className='break-all font-mono text-[14px] font-medium'>
                                    {result.query}
                                </span>
                                <span className='rounded-md bg-white/10 px-1.5 py-0.5 text-[11px] uppercase text-muted-foreground'>
                                    {KIND_LABEL[result.kind]}
                                </span>
                                {result.simulated_draft && (
                                    <span className='rounded-md bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning'>
                                        с учётом черновика
                                    </span>
                                )}
                            </div>
                            <span className='font-mono text-[12px] text-muted-foreground'>
                                {result.verdict.target}
                            </span>
                        </div>

                        <div className='flex flex-col gap-1 text-[13px] text-muted-foreground'>
                            <div>
                                <span className='text-foreground/85'>
                                    Источник:
                                </span>{' '}
                                {result.verdict.source_label}
                                {result.verdict.rule_index &&
                                result.verdict.source !== 'xray_rule'
                                    ? ` (правило #${result.verdict.rule_index})`
                                    : ''}
                                {' · '}
                                стратегия{' '}
                                <span className='font-mono text-foreground/80'>
                                    {result.domain_strategy}
                                </span>
                            </div>
                            {result.verdict.matched_expr && (
                                <div className='flex flex-wrap items-center gap-1.5'>
                                    <span className='text-foreground/85'>
                                        Совпадение:
                                    </span>
                                    <code className='rounded bg-white/8 px-1.5 py-0.5 font-mono text-[12px] text-foreground'>
                                        {result.verdict.matched_expr}
                                    </code>
                                    {result.verdict.matched_item && (
                                        <>
                                            <span>→</span>
                                            <code className='rounded bg-white/8 px-1.5 py-0.5 font-mono text-[12px] text-foreground'>
                                                {result.verdict.matched_item}
                                            </code>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>

                        {result.warnings && result.warnings.length > 0 && (
                            <div className='flex flex-col gap-1.5 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-[13px] text-warning'>
                                {result.warnings.map(w => (
                                    <div
                                        key={w}
                                        className='flex items-start gap-2'
                                    >
                                        <IconAlertCircleFilled className='mt-0.5 size-4 shrink-0' />
                                        <span>{w}</span>
                                    </div>
                                ))}
                            </div>
                        )}

                        {result.resolved_ips &&
                            result.resolved_ips.length > 0 && (
                                <div className='flex flex-col gap-1.5 border-t border-white/10 pt-2.5'>
                                    <div className='flex flex-wrap items-center justify-between gap-2'>
                                        <span className='text-[12px] font-medium uppercase tracking-wide text-muted-foreground'>
                                            DNS-адреса на роутере
                                        </span>
                                        {result.resolved_ips.length > 1 && (
                                            <div className='flex flex-wrap items-center gap-1'>
                                                <span className='text-[11px] text-muted-foreground'>
                                                    Все IP:
                                                </span>
                                                {ALL_ACTIONS.map(act => (
                                                    <button
                                                        key={act}
                                                        type='button'
                                                        onClick={() => {
                                                            const nextDraft =
                                                                onQuickAdd(
                                                                    act,
                                                                    (
                                                                        result.resolved_ips ??
                                                                        []
                                                                    ).map(
                                                                        e => ({
                                                                            value: e.ip,
                                                                            kind: 'ip' as const,
                                                                        }),
                                                                    ),
                                                                    result.kind ===
                                                                        'domain'
                                                                        ? result.query
                                                                        : undefined,
                                                                )
                                                            runCheck(
                                                                result.query,
                                                                nextDraft,
                                                            )
                                                        }}
                                                        className='cursor-pointer rounded-full bg-white/8 px-2 py-0.5 text-[11px] font-medium text-foreground/85 hover:bg-white/15'
                                                    >
                                                        +{' '}
                                                        {ACTION_META[act].short}
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <div className='flex flex-col gap-1.5'>
                                        {result.resolved_ips.map(entry => (
                                            <div
                                                key={entry.ip}
                                                className='flex flex-wrap items-center justify-between gap-2 text-[12px]'
                                            >
                                                <div className='flex flex-wrap items-center gap-1.5'>
                                                    <span className='font-mono text-foreground/90'>
                                                        {entry.ip}
                                                    </span>
                                                    <span
                                                        className={cn(
                                                            'rounded-full border px-2 py-0.5 font-semibold',
                                                            ACTION_BADGE[
                                                                entry.match
                                                                    .action
                                                            ],
                                                        )}
                                                    >
                                                        {
                                                            ACTION_META[
                                                                entry.match
                                                                    .action
                                                            ].short
                                                        }
                                                    </span>
                                                    <span className='font-mono text-muted-foreground'>
                                                        {entry.match
                                                            .matched_expr ||
                                                            entry.match
                                                                .source_label}
                                                    </span>
                                                </div>
                                                <div className='flex items-center gap-1'>
                                                    {ALL_ACTIONS.map(act => (
                                                        <button
                                                            key={act}
                                                            type='button'
                                                            onClick={() => {
                                                                const nextDraft =
                                                                    onQuickAdd(
                                                                        act,
                                                                        [
                                                                            {
                                                                                value: entry.ip,
                                                                                kind: 'ip',
                                                                            },
                                                                        ],
                                                                        result.kind ===
                                                                            'domain'
                                                                            ? result.query
                                                                            : undefined,
                                                                    )
                                                                runCheck(
                                                                    result.query,
                                                                    nextDraft,
                                                                )
                                                            }}
                                                            className='cursor-pointer rounded-full bg-white/6 px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-white/14 hover:text-foreground'
                                                        >
                                                            +{' '}
                                                            {
                                                                ACTION_META[act]
                                                                    .short
                                                            }
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                        {result.resolved_names &&
                            result.resolved_names.length > 0 && (
                                <div className='flex flex-col gap-1.5 border-t border-white/10 pt-2.5'>
                                    <span className='text-[12px] font-medium uppercase tracking-wide text-muted-foreground'>
                                        Связанные имена (CNAME / PTR)
                                    </span>
                                    <div className='flex flex-col gap-1.5'>
                                        {result.resolved_names.map(entry => (
                                            <div
                                                key={`${entry.kind}:${entry.name}`}
                                                className='flex flex-wrap items-center justify-between gap-2 text-[12px]'
                                            >
                                                <div className='flex flex-wrap items-center gap-1.5'>
                                                    <span className='rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground'>
                                                        {entry.kind}
                                                    </span>
                                                    <span className='break-all font-mono text-foreground/90'>
                                                        {entry.name}
                                                    </span>
                                                    <span
                                                        className={cn(
                                                            'rounded-full border px-2 py-0.5 font-semibold',
                                                            ACTION_BADGE[
                                                                entry.match
                                                                    .action
                                                            ],
                                                        )}
                                                    >
                                                        {
                                                            ACTION_META[
                                                                entry.match
                                                                    .action
                                                            ].short
                                                        }
                                                    </span>
                                                </div>
                                                <div className='flex items-center gap-1'>
                                                    {ALL_ACTIONS.map(act => (
                                                        <button
                                                            key={act}
                                                            type='button'
                                                            onClick={() => {
                                                                const nextDraft =
                                                                    onQuickAdd(
                                                                        act,
                                                                        [
                                                                            {
                                                                                value: entry.name,
                                                                                kind: 'domain',
                                                                            },
                                                                        ],
                                                                        result.kind ===
                                                                            'domain'
                                                                            ? result.query
                                                                            : entry.name,
                                                                    )
                                                                runCheck(
                                                                    result.query,
                                                                    nextDraft,
                                                                )
                                                            }}
                                                            className='cursor-pointer rounded-full bg-white/6 px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-white/14 hover:text-foreground'
                                                        >
                                                            +{' '}
                                                            {
                                                                ACTION_META[act]
                                                                    .short
                                                            }
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                        {result.dns_note && (
                            <div className='text-[12px] text-muted-foreground'>
                                {result.dns_note}
                            </div>
                        )}

                        <div className='flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2.5'>
                            <span className='mr-1 text-[12px] text-muted-foreground'>
                                Переназначить {result.query}:
                            </span>
                            {ALL_ACTIONS.map(act => (
                                <button
                                    key={act}
                                    type='button'
                                    onClick={() => {
                                        const nextDraft = onQuickAdd(
                                            act,
                                            [
                                                {
                                                    value: result.query,
                                                    kind: result.kind,
                                                },
                                            ],
                                            result.kind === 'domain'
                                                ? result.query
                                                : undefined,
                                        )
                                        runCheck(result.query, nextDraft)
                                    }}
                                    className='cursor-pointer rounded-full bg-white/8 px-2.5 py-1 text-[12px] font-medium text-foreground/90 hover:bg-white/15'
                                >
                                    + В {ACTION_META[act].title}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        </Group>
    )
}

function GeoDatBrowserSheet({
    file,
    onClose,
    onAdd,
}: {
    file: string | null
    onClose: () => void
    onAdd: (action: RouteAction, expr: string, isIP: boolean) => void
}) {
    const [search, setSearch] = useState('')
    const [addedTag, setAddedTag] = useState('')

    useEffect(() => {
        if (file) {
            setSearch('')
            setAddedTag('')
        }
    }, [file])

    const tagsQuery = useQuery({
        queryKey: ['geodat-tags', file],
        queryFn: () =>
            api.get<{ file: string; is_ip: boolean; tags: string[] }>(
                `/api/routing/geodat/${encodeURIComponent(file!)}`,
            ),
        enabled: !!file,
        staleTime: 5 * 60 * 1000,
    })

    const tags = tagsQuery.data?.tags ?? []
    const isIP = tagsQuery.data?.is_ip ?? (file ? isGeoIPSpec(`ext:${file}:x`) : false)
    const q = search.trim().toLowerCase()
    const filtered = useMemo(() => {
        const list = q ? tags.filter(t => t.includes(q)) : tags
        return list.slice(0, 80)
    }, [tags, q])

    return (
        <Sheet
            open={!!file}
            onClose={onClose}
            title={file ?? 'Геобаза'}
        >
            <Group
                title={`${isIP ? 'GeoIP' : 'GeoSite'} · категорий: ${tags.length}`}
                footer={
                    addedTag
                        ? `Добавлено ${addedTag} — не забудьте нажать «Применить»`
                        : 'Показаны первые 80 совпадений — используйте поиск для фильтрации.'
                }
            >
                <div className='py-3'>
                    <div className='relative flex items-center'>
                        <IconSearch
                            className='pointer-events-none absolute left-3 size-4 text-muted-foreground'
                            stroke={2.2}
                        />
                        <input
                            type='text'
                            value={search}
                            onChange={e => setSearch(e.target.value)}
                            placeholder='Поиск категории (ads, ru, discord, steam, openai…)'
                            autoFocus
                            className='min-h-10 w-full rounded-xl bg-fill pl-9 pr-3 text-[14px] outline-none placeholder:text-label-tertiary'
                        />
                    </div>
                </div>

                {tagsQuery.isLoading ? (
                    <div className='flex items-center justify-center gap-2 py-6 text-[14px] text-muted-foreground'>
                        <IconLoader2 className='size-4 animate-spin' />
                        Читаю категории…
                    </div>
                ) : tagsQuery.error ? (
                    <div className='py-4 text-[14px] text-destructive'>
                        {tagsQuery.error instanceof Error
                            ? tagsQuery.error.message
                            : 'Не удалось прочитать геобазу'}
                    </div>
                ) : filtered.length === 0 ? (
                    <div className='py-4 text-center text-[14px] text-muted-foreground'>
                        Ничего не найдено
                    </div>
                ) : (
                    <div className='max-h-96 divide-y divide-white/10 overflow-y-auto'>
                        {filtered.map(tag => {
                            const expr = `ext:${file}:${tag}`
                            return (
                                <div
                                    key={tag}
                                    className='flex min-h-11 flex-wrap items-center justify-between gap-2 py-1.5'
                                >
                                    <span className='font-mono text-[13px]'>
                                        {tag}
                                    </span>
                                    <div className='flex items-center gap-1'>
                                        {ALL_ACTIONS.map(act => (
                                            <button
                                                key={act}
                                                type='button'
                                                onClick={() => {
                                                    onAdd(act, expr, isIP)
                                                    setAddedTag(
                                                        `${expr} → ${ACTION_META[act].short}`,
                                                    )
                                                }}
                                                className='cursor-pointer rounded-full bg-white/8 px-2.5 py-0.5 text-[11.5px] font-medium text-foreground/90 hover:bg-white/16'
                                            >
                                                + {ACTION_META[act].short}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}
            </Group>
        </Sheet>
    )
}

function RoutePresetsSheet({
    open,
    onClose,
    geoFiles,
    onApplyPreset,
}: {
    open: boolean
    onClose: () => void
    geoFiles: string[]
    onApplyPreset: (
        action: RouteAction,
        groupName: string,
        entries: { domains: string[]; ips: string[] },
    ) => void
}) {
    const v2Site =
        geoFiles.find(f => f === 'geosite_v2fly.dat') ??
        geoFiles.find(f => f.includes('geosite')) ??
        'geosite_v2fly.dat'
    const v2IP =
        geoFiles.find(f => f === 'geoip_v2fly.dat') ??
        geoFiles.find(f => f.includes('geoip')) ??
        'geoip_v2fly.dat'
    const zkeenIP = geoFiles.find(f => f === 'zkeenip.dat')

    const presets: {
        id: string
        title: string
        hint: string
        action: RouteAction
        groupName: string
        entries: { domains: string[]; ips: string[] }
    }[] = [
        {
            id: 'adblock',
            title: 'AdBlock — реклама и трекеры',
            hint: 'category-ads-all + Google/Yandex аналитика и Firebase',
            action: 'block',
            groupName: 'AdBlock',
            entries: {
                domains: [
                    `ext:${v2Site}:category-ads-all`,
                    'keyword:google-analytics',
                    'keyword:analytics.yandex',
                    'domain:appcenter.ms',
                    'domain:app-measurement.com',
                    'domain:firebase.io',
                    'domain:crashlytics.com',
                ],
                ips: [],
            },
        },
        {
            id: 'ru-services',
            title: 'РФ-сервисы, Steam и доменные зоны',
            hint: 'yandex, vk, steam, gov-ru, .moscow, .москва, .рус, .орг',
            action: 'direct',
            groupName: 'РФ сервисы',
            entries: {
                domains: [
                    `ext:${v2Site}:category-gov-ru`,
                    `ext:${v2Site}:yandex`,
                    `ext:${v2Site}:vk`,
                    `ext:${v2Site}:steam`,
                    'domain:moscow',
                    'domain:xn--80adxhks',
                    'domain:xn--p1acf',
                    'domain:xn--80asehdb',
                    'domain:xn--c1avg',
                    'domain:xn--80aswg',
                    'domain:xn--d1acj3b',
                ],
                ips: [],
            },
        },
        {
            id: 'discord',
            title: 'Discord',
            hint: 'discord.com, dis.gd, geosite:discord' + (zkeenIP ? ' + zkeenip:discord' : ''),
            action: 'proxy',
            groupName: 'Discord',
            entries: {
                domains: [
                    'domain:discord.com',
                    'domain:dis.gd',
                    `ext:${v2Site}:discord`,
                ],
                ips: zkeenIP ? [`ext:${zkeenIP}:discord`] : [],
            },
        },
        {
            id: 'telegram',
            title: 'Telegram',
            hint: 'geosite:telegram + geoip:telegram',
            action: 'proxy',
            groupName: 'Telegram',
            entries: {
                domains: [`ext:${v2Site}:telegram`],
                ips: [
                    `ext:${v2IP}:telegram`,
                    ...(zkeenIP ? [`ext:${zkeenIP}:telegram`] : []),
                ],
            },
        },
        {
            id: 'socials',
            title: 'YouTube и соцсети',
            hint: 'youtube, instagram, tiktok, whatsapp',
            action: 'proxy',
            groupName: 'Соцсети',
            entries: {
                domains: [
                    `ext:${v2Site}:youtube`,
                    `ext:${v2Site}:instagram`,
                    `ext:${v2Site}:tiktok`,
                    `ext:${v2Site}:whatsapp`,
                ],
                ips: [],
            },
        },
    ]

    return (
        <Sheet open={open} onClose={onClose} title='Готовые пресеты'>
            <Group footer='Пресет добавляется как отдельная папка в черновик — после выбора проверьте и нажмите «Применить».'>
                {presets.map(p => (
                    <Row
                        key={p.id}
                        label={
                            <span className='flex items-center gap-2'>
                                <span
                                    className={cn(
                                        'rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                                        ACTION_BADGE[p.action],
                                    )}
                                >
                                    {ACTION_META[p.action].short}
                                </span>
                                <span>{p.title}</span>
                            </span>
                        }
                        hint={p.hint}
                        tone='tint'
                        onClick={() => {
                            onApplyPreset(p.action, p.groupName, p.entries)
                            onClose()
                        }}
                    />
                ))}
            </Group>
        </Sheet>
    )
}
