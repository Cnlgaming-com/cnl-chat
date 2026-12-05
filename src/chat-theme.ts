import type { CSSProperties } from 'react';

/**
 * `dark`: the storefront's dark panel (default).
 * `classic`: light, the look of the TalkJS chat it replaces (teal header and own bubbles, grey bubbles
 * for others, "Browser notifications" switch in the inbox), for apps that keep that look.
 */
export type ChatAppearance = 'dark' | 'classic';

/** Colours as CSS variables, set on each chat root so components only pick names. */
const THEMES: Record<ChatAppearance, Record<string, string>> = {
    dark: {
        '--cnl-chat-surface': '#141414',
        '--cnl-chat-text': '#ffffff',
        '--cnl-chat-muted': '#949494',
        '--cnl-chat-border': 'rgb(255 255 255 / 0.1)',
        '--cnl-chat-header-bg': '#1e232c',
        '--cnl-chat-header-text': '#ffffff',
        '--cnl-chat-mine-bg': '#116360',
        '--cnl-chat-mine-text': '#ffffff',
        '--cnl-chat-mine-name': '#7cf3e0',
        '--cnl-chat-theirs-bg': '#1e232c',
        '--cnl-chat-theirs-text': '#ffffff',
        '--cnl-chat-theirs-border': 'transparent',
        '--cnl-chat-accent': '#7cf3e0',
        '--cnl-chat-avatar-bg': '#116360',
        '--cnl-chat-day-bg': 'rgb(255 255 255 / 0.07)',
        '--cnl-chat-composer-bg': 'transparent',
        '--cnl-chat-input-bg': '#1e232c',
        '--cnl-chat-input-text': '#ffffff',
        '--cnl-chat-row-hover': 'rgb(255 255 255 / 0.05)',
        '--cnl-chat-row-selected-bg': 'rgb(17 99 96 / 0.4)',
        '--cnl-chat-row-selected-text': '#ffffff',
        '--cnl-chat-toolbar-bg': '#141414',
        '--cnl-chat-quote-bg': 'rgb(0 0 0 / 0.25)',
    },
    classic: {
        '--cnl-chat-surface': '#ffffff',
        '--cnl-chat-text': '#111111',
        '--cnl-chat-muted': '#8c8c8c',
        '--cnl-chat-border': '#e3e3e3',
        '--cnl-chat-header-bg': '#14635f',
        '--cnl-chat-header-text': '#ffffff',
        '--cnl-chat-mine-bg': '#14635f',
        '--cnl-chat-mine-text': '#ffffff',
        '--cnl-chat-mine-name': '#ffb3c6',
        '--cnl-chat-theirs-bg': '#f4f4f4',
        '--cnl-chat-theirs-text': '#111111',
        '--cnl-chat-theirs-border': '#ececec',
        '--cnl-chat-accent': '#14635f',
        '--cnl-chat-avatar-bg': '#14635f',
        '--cnl-chat-day-bg': 'transparent',
        '--cnl-chat-composer-bg': '#ececec',
        '--cnl-chat-input-bg': '#ffffff',
        '--cnl-chat-input-text': '#111111',
        '--cnl-chat-row-hover': '#f6f6f6',
        '--cnl-chat-row-selected-bg': '#14635f',
        '--cnl-chat-row-selected-text': '#ffffff',
        '--cnl-chat-toolbar-bg': '#ffffff',
        '--cnl-chat-quote-bg': 'rgb(0 0 0 / 0.06)',
    },
};

export function chatThemeStyle(appearance: ChatAppearance): CSSProperties {
    return THEMES[appearance] as CSSProperties;
}

/** Name and avatar colours per person, as the classic look gave each participant their own. */
const PERSON_COLORS = ['#e83e8c', '#8e44ad', '#2f80ed', '#16a085', '#d35400', '#c0392b', '#7f8c8d', '#9b8b4e', '#27ae60', '#a83279'];

export function personColor(key: string): string {
    let hash = 0;

    for (let index = 0; index < key.length; index += 1) {
        hash = (hash * 31 + key.charCodeAt(index)) | 0;
    }

    return PERSON_COLORS[Math.abs(hash) % PERSON_COLORS.length]!;
}

/** Up to two initials, as the classic avatars show ("TC" for "Test Customer", "LE" for "LeKy"). */
export function initials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);

    if (words.length === 0) {
        return '?';
    }
    if (words.length === 1) {
        return words[0]!.slice(0, 2).toUpperCase();
    }

    return `${words[0]!.charAt(0)}${words.at(-1)!.charAt(0)}`.toUpperCase();
}
