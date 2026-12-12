import { useState } from 'react'

export type AccentId =
    | 'indigo'
    | 'emerald'
    | 'cyan'
    | 'rose'
    | 'amber'
    | 'violet'
    | 'graphite'

export type AccentOption = {
    id: AccentId
    label: string
    swatch: string
    themeColor: string
}

export const ACCENTS: AccentOption[] = [
    {
        id: 'indigo',
        label: 'Индиго',
        swatch: '#6366f1',
        themeColor: '#07061a',
    },
    {
        id: 'emerald',
        label: 'Изумруд',
        swatch: '#10b981',
        themeColor: '#04120e',
    },
    {
        id: 'cyan',
        label: 'Неон',
        swatch: '#06b6d4',
        themeColor: '#041018',
    },
    {
        id: 'rose',
        label: 'Малина',
        swatch: '#f43f5e',
        themeColor: '#16060d',
    },
    {
        id: 'amber',
        label: 'Янтарь',
        swatch: '#f59e0b',
        themeColor: '#140e05',
    },
    {
        id: 'violet',
        label: 'Фиолет',
        swatch: '#a855f7',
        themeColor: '#11061c',
    },
    {
        id: 'graphite',
        label: 'Графит',
        swatch: '#71717a',
        themeColor: '#090a0d',
    },
]

const STORAGE_KEY = 'xkeen_accent'

function isAccentId(v: string | null): v is AccentId {
    return ACCENTS.some(a => a.id === v)
}

export function getAccent(): AccentId {
    try {
        const saved = localStorage.getItem(STORAGE_KEY)
        if (isAccentId(saved)) return saved
    } catch {
        // Private browsing can block localStorage
    }
    return 'indigo'
}

export function applyAccent(id: AccentId) {
    const root = document.documentElement
    if (id === 'indigo') {
        delete root.dataset.accent
    } else {
        root.dataset.accent = id
    }
    try {
        localStorage.setItem(STORAGE_KEY, id)
    } catch {
        // Ignore storage quota / privacy mode errors
    }
    const option = ACCENTS.find(a => a.id === id) ?? ACCENTS[0]
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) {
        meta.setAttribute('content', option.themeColor)
    }
}

export function initAccent() {
    applyAccent(getAccent())
}

export function useAccent(): [AccentId, (next: AccentId) => void] {
    const [accent, setAccentState] = useState<AccentId>(getAccent)
    const setAccent = (next: AccentId) => {
        applyAccent(next)
        setAccentState(next)
    }
    return [accent, setAccent]
}
