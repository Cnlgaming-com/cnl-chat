import { describe, expect, it } from 'vitest';

import { chatThemeStyle } from './chat-theme.ts';

/** WCAG contrast ratio of two `#rrggbb` colours. */
function contrast(a: string, b: string): number {
    const luminance = (hex: string) => {
        const [r, g, blue] = [1, 3, 5].map((start) => {
            const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;

            return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }) as [number, number, number];

        return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
    };
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];

    return (light + 0.05) / (dark + 0.05);
}

describe('chatThemeStyle', () => {
    it.each(['dark', 'classic'] as const)('%s: names and text in my side\'s bubble are readable (4.5:1)', (appearance) => {
        const theme = chatThemeStyle(appearance) as Record<string, string>;

        expect(contrast(theme['--cnl-chat-mine-name']!, theme['--cnl-chat-mine-bg']!)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(theme['--cnl-chat-mine-text']!, theme['--cnl-chat-mine-bg']!)).toBeGreaterThanOrEqual(4.5);
    });
});
