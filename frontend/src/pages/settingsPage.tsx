import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
    IconActivity,
    IconBan,
    IconCheck,
    IconChevronRight,
    IconRefresh,
    IconAdjustmentsHorizontal,
    IconArrowsExchange,
    IconCpu,
    IconDownload,
    IconFingerprint,
    IconShield,
    IconWand,
} from '@tabler/icons-react'
import { Group, IconTile, PageTitle, Row, Switch } from '@/components/ios'
import { Sheet } from '@/components/sheet'
import { TOTPSetup } from '@/components/totpSetup'
import {
    CountriesSheet,
    RefreshSheet,
    intervalLabel,
    type PanelSettings,
} from '@/components/settingsSheets'
import { useAuth } from '@/hooks/useAuth'
import {
    useCoreUpdate,
    useServers,
    useStatus,
    useUpdate,
} from '@/hooks/usePanelData'
import { serverCountry } from '@/lib/format'
import { api } from '@/lib/api'
import { ACCENTS, useAccent } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { passkeySupported, registerPasskey } from '@/lib/webauthn'
import type { AuthStatus, SetupResponse, Status } from '@/types'

const icon = (color: string, Glyph: typeof IconCpu) => (
    <IconTile color={color}>
        <Glyph className='size-[17px]' stroke={2.2} />
    </IconTile>
)

const chevron = (
    <IconChevronRight
        className='size-4 shrink-0 text-label-tertiary'
        stroke={2.6}
    />
)

export function SettingsPage() {
    const qc = useQueryClient()
    const { logout } = useAuth()
    const status = useStatus().data
    const update = useUpdate().data
    const core = useCoreUpdate().data

    const watchdog = useMutation({
        mutationFn: (active: boolean) =>
            api.post('/api/watchdog/toggle', { active }),
        onMutate: active =>
            qc.setQueryData<Status>(['status'], old =>
                old ? { ...old, watchdog_active: active } : old,
            ),
        onSettled: () => qc.invalidateQueries({ queryKey: ['status'] }),
    })

    const passkeys = useQuery({
        queryKey: ['passkeys'],
        queryFn: () => api.get<{ passkeys: string[] }>('/api/account/passkey'),
    })
    const addPasskey = useMutation({
        mutationFn: () => registerPasskey(),
        onSettled: () => qc.invalidateQueries({ queryKey: ['passkeys'] }),
    })
    const removePasskey = useMutation({
        mutationFn: (id: string) => api.del('/api/account/passkey', { id }),
        onSettled: () => qc.invalidateQueries({ queryKey: ['passkeys'] }),
    })
    const passkey = passkeys.data?.passkeys?.[0]

    const authStatus = useQuery({
        queryKey: ['authStatus'],
        queryFn: () => api.get<AuthStatus>('/api/auth/status'),
    })
    const totpEnabled = authStatus.data?.totp_enabled !== false

    const servers = useServers().data ?? []
    const [sheet, setSheet] = useState<'countries' | 'refresh' | 'totp' | null>(
        null,
    )
    const settings = useQuery({
        queryKey: ['panel-settings'],
        queryFn: () => api.get<PanelSettings>('/api/panel/settings'),
    })
    const saveSettings = useMutation({
        mutationFn: (next: PanelSettings) =>
            api.put<PanelSettings>('/api/panel/settings', next),
        onSuccess: data => qc.setQueryData(['panel-settings'], data),
    })
    const avoid = settings.data?.avoid_countries ?? []
    const refresh = settings.data?.subscription_refresh_minutes ?? 0
    const [accent, setAccent] = useAccent()
    const activeAccent = ACCENTS.find(a => a.id === accent) ?? ACCENTS[0]

    return (
        <>
            <PageTitle title='Настройки' />

            <div className='grid grid-cols-1 gap-5 lg:grid-cols-2 lg:items-start'>
                <Group
                    title='Автоматика'
                    footer='Панель проверяет связь через VPN каждые 2 минуты. Если сервер перестал работать, она переключится на другой — при ручном выборе на сервер той же страны.'
                >
                    <Row
                        icon={icon('#30d158', IconArrowsExchange)}
                        label='Менять упавший сервер'
                        trailing={
                            <Switch
                                checked={status?.watchdog_active ?? false}
                                onChange={active => watchdog.mutate(active)}
                                label='Менять упавший сервер'
                                disabled={!status || watchdog.isPending}
                            />
                        }
                    />
                    <Row
                        icon={icon('#ff453a', IconBan)}
                        label='Не выбирать страны'
                        detail={avoid.length ? avoid.join(', ') : 'Нет'}
                        onClick={() => setSheet('countries')}
                        disabled={!settings.data}
                        trailing={chevron}
                    />
                    <Row
                        icon={icon('#ff9f0a', IconRefresh)}
                        label='Обновлять подписку'
                        detail={intervalLabel(refresh)}
                        onClick={() => setSheet('refresh')}
                        disabled={!settings.data}
                        trailing={chevron}
                    />
                </Group>

                <CountriesSheet
                    open={sheet === 'countries'}
                    onClose={() => setSheet(null)}
                    value={avoid}
                    candidates={servers.map(serverCountry).filter(Boolean)}
                    onSave={avoid_countries =>
                        saveSettings.mutateAsync({
                            avoid_countries,
                            subscription_refresh_minutes: refresh,
                        })
                    }
                />
                <RefreshSheet
                    open={sheet === 'refresh'}
                    onClose={() => setSheet(null)}
                    value={refresh}
                    onSave={subscription_refresh_minutes =>
                        saveSettings.mutateAsync({
                            avoid_countries: avoid,
                            subscription_refresh_minutes,
                        })
                    }
                />

                <Group title='XKeen'>
                    <Row
                        icon={icon('#6366f1', IconCpu)}
                        label='Ядро'
                        detail={
                            status
                                ? `${status.core === 'mihomo' ? 'Mihomo' : 'Xray'} · ${status.mode}`
                                : '—'
                        }
                    />
                    <Row
                        icon={icon('#0a84ff', IconAdjustmentsHorizontal)}
                        label='Порты и исключения'
                        detail={status?.xkeen_version}
                        to='/settings/xkeen'
                    />
                </Group>

                <Group
                    title='Панель'
                    footer={
                        addPasskey.error ? (
                            <span className='text-destructive'>
                                {addPasskey.error.message}
                            </span>
                        ) : (
                            'Face ID и Touch ID работают только при входе через HTTPS-домен роутера.'
                        )
                    }
                >
                    <Row
                        icon={icon('#8e8e93', IconDownload)}
                        label='Обновления'
                        detail={
                            update?.available && update.latest ? (
                                <span className='text-tint'>
                                    {update.latest.tag}
                                </span>
                            ) : core?.available && core.latest ? (
                                <span className='text-tint'>
                                    Xray {core.latest.tag}
                                </span>
                            ) : (
                                status?.panel_version
                            )
                        }
                        to='/settings/update'
                    />
                    {passkey ? (
                        <Row
                            icon={icon('#30d158', IconFingerprint)}
                            label='Вход по Face ID'
                            hint={`ключ ${passkey.slice(0, 8)}…`}
                            trailing={
                                <button
                                    type='button'
                                    onClick={() =>
                                        removePasskey.mutate(passkey)
                                    }
                                    disabled={removePasskey.isPending}
                                    className='min-h-9 cursor-pointer px-1 text-[15px] text-destructive'
                                >
                                    Удалить
                                </button>
                            }
                        />
                    ) : (
                        <Row
                            icon={icon('#30d158', IconFingerprint)}
                            label={
                                addPasskey.isPending
                                    ? 'Создаю ключ…'
                                    : 'Включить вход по Face ID'
                            }
                            tone='tint'
                            onClick={() => addPasskey.mutate()}
                            disabled={
                                !passkeySupported() || addPasskey.isPending
                            }
                        />
                    )}
                    <Row
                        icon={icon('#ff9f0a', IconShield)}
                        label='Двухфакторка (TOTP)'
                        detail={totpEnabled ? 'Включена' : 'Выключена'}
                        onClick={() => setSheet('totp')}
                        trailing={chevron}
                    />
                    <Row
                        icon={icon('#5856d6', IconWand)}
                        label='Мастер настройки'
                        to='/welcome'
                    />
                    <Row
                        icon={icon('#ff375f', IconActivity)}
                        label='Диагностика и журнал'
                        to='/settings/diagnostics'
                    />
                </Group>

                <Group
                    title='Внешний вид'
                    footer='Цветовой акцент применяется сразу и сохраняется в браузере на этом устройстве.'
                >
                    <div className='flex flex-col gap-3 py-3'>
                        <div className='flex items-center justify-between gap-2'>
                            <span className='text-[17px] tracking-[-0.43px]'>
                                Цветовой акцент
                            </span>
                            <span className='text-[15px] text-muted-foreground'>
                                {activeAccent.label}
                            </span>
                        </div>
                        <div
                            role='radiogroup'
                            aria-label='Цветовой акцент'
                            className='flex flex-wrap items-center gap-2.5'
                        >
                            {ACCENTS.map(a => {
                                const selected = a.id === accent
                                return (
                                    <button
                                        key={a.id}
                                        type='button'
                                        role='radio'
                                        aria-checked={selected}
                                        aria-label={a.label}
                                        title={a.label}
                                        onClick={() => setAccent(a.id)}
                                        className={cn(
                                            'flex size-10 cursor-pointer items-center justify-center rounded-full transition-transform active:scale-90',
                                            selected
                                                ? 'ring-2 ring-white ring-offset-2 ring-offset-card'
                                                : 'opacity-85 hover:scale-105 hover:opacity-100',
                                        )}
                                        style={{ background: a.swatch }}
                                    >
                                        {selected && (
                                            <IconCheck
                                                className='size-5 text-white'
                                                stroke={2.8}
                                            />
                                        )}
                                    </button>
                                )
                            })}
                        </div>
                    </div>
                </Group>

                <Group>
                    <Row label='Выйти' tone='destructive' onClick={logout} />
                </Group>
            </div>

            <TotpSheet
                open={sheet === 'totp'}
                onClose={() => setSheet(null)}
                enabled={totpEnabled}
                onChanged={() =>
                    qc.invalidateQueries({ queryKey: ['authStatus'] })
                }
            />

            <p className='px-4 text-center text-xs text-label-tertiary'>
                XKeen Panel{status?.panel_version ? ` ${status.panel_version}` : ''} · council_estate&apos;s fork
            </p>
        </>
    )
}

function TotpSheet({
    open,
    onClose,
    enabled,
    onChanged,
}: {
    open: boolean
    onClose: () => void
    enabled: boolean
    onChanged: () => void
}) {
    const [password, setPassword] = useState('')
    const [setupData, setSetupData] = useState<SetupResponse | null>(null)
    const [error, setError] = useState('')

    const close = () => {
        setPassword('')
        setSetupData(null)
        setError('')
        onClose()
    }

    const disable = useMutation({
        mutationFn: (pw: string) =>
            api.post<{ totp_enabled: boolean }>('/api/account/totp/disable', {
                password: pw,
            }),
        onSuccess: () => {
            onChanged()
            close()
        },
        onError: (err: Error) => setError(err.message),
    })

    const begin = useMutation({
        mutationFn: () => api.post<SetupResponse>('/api/account/totp/begin'),
        onSuccess: data => {
            setError('')
            setSetupData(data)
        },
        onError: (err: Error) => setError(err.message),
    })

    const confirm = useMutation({
        mutationFn: (code: string) =>
            api.post<{ totp_enabled: boolean }>('/api/account/totp/confirm', {
                code,
            }),
        onSuccess: () => {
            onChanged()
            close()
        },
        onError: (err: Error) => setError(err.message),
    })

    return (
        <Sheet
            open={open}
            onClose={close}
            title='Двухфакторка (TOTP)'
        >
            {error && (
                <div className='rounded-card border border-destructive/30 bg-destructive/10 px-4 py-3 text-[14px] text-destructive'>
                    {error}
                </div>
            )}

            {enabled ? (
                <>
                    <div className='space-y-2 rounded-card border border-warning/35 bg-warning/10 px-4 py-3.5 text-[13.5px] leading-relaxed text-warning'>
                        <p className='font-medium'>
                            «Хе-хе, хе-хе… он сказал &quot;выключить
                            двухфакторку&quot;! — Заткнись, Баттхед, это круто!
                            — Ага, круто, особенно когда сосед-хакер или мамкин
                            сканер подберёт пароль и начнёт крутить твои
                            маршруты. Хе-хе, это будет отстой.»
                        </p>
                        <p className='text-muted-foreground'>
                            Режим для отчаянных: вход будет только по логину и
                            паролю. Если панель торчит только в домашней локалке
                            и пароль нормальный — жми на свой страх и риск.
                            Огонь, огонь!
                        </p>
                    </div>

                    <Group
                        title='Подтвердите паролем'
                        footer='В любой момент TOTP можно снова включить здесь же.'
                    >
                        <form
                            className='flex min-h-[52px] items-center'
                            onSubmit={e => {
                                e.preventDefault()
                                if (password) disable.mutate(password)
                            }}
                        >
                            <input
                                type='password'
                                value={password}
                                onChange={e => setPassword(e.target.value)}
                                placeholder='Текущий пароль от панели'
                                autoComplete='current-password'
                                className='min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-label-tertiary'
                            />
                        </form>
                        <Row
                            label={
                                disable.isPending
                                    ? 'Отключаю…'
                                    : 'Я отчаянный — отключить TOTP'
                            }
                            tone='destructive'
                            disabled={!password || disable.isPending}
                            onClick={() => disable.mutate(password)}
                        />
                    </Group>
                </>
            ) : setupData ? (
                <TOTPSetup
                    qrCode={setupData.totp_qr}
                    secret={setupData.totp_secret}
                    onConfirm={code => confirm.mutate(code)}
                    loading={confirm.isPending}
                />
            ) : (
                <Group footer='Сейчас вход в панель работает только по логину и паролю — без TOTP-кода.'>
                    <Row
                        label={
                            begin.isPending
                                ? 'Генерирую QR-код…'
                                : 'Включить TOTP обратно'
                        }
                        tone='tint'
                        disabled={begin.isPending}
                        onClick={() => begin.mutate()}
                    />
                </Group>
            )}
        </Sheet>
    )
}
