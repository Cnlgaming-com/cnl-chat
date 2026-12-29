import { describe, expect, it } from 'vitest';

import { filterTemplates, findTemplateToken, insertTemplate, pickTemplateText } from './chat-template.ts';

const template = (shortcut: string, texts = [{ language: 'en', text: shortcut }]) => ({ id: shortcut, shortcut, texts });

describe('findTemplateToken', () => {
    it.each([
        ['/', 1, { start: 0, end: 1, query: '' }],
        ['/se', 3, { start: 0, end: 3, query: 'se' }],
        ['Hi /se', 6, { start: 3, end: 6, query: 'se' }],
        ['Hi\n/se', 6, { start: 3, end: 6, query: 'se' }],
        // The caret is inside the word: the whole word goes.
        ['Hi /sell now', 6, { start: 3, end: 8, query: 'se' }],
    ])('finds the shortcut in %j at %i', (value, caret, token) => {
        expect(findTemplateToken(value, caret)).toEqual(token);
    });

    it.each([
        ['https://cnlgaming.com', 21],
        ['24/7', 4],
        ['and/or', 6],
        ['/home/user', 10],
        ['/home/user', 3],
        ['/sell now', 9],
        ['Hi /sell', 2],
        ['', 0],
    ])('finds none in %j at %i', (value, caret) => {
        expect(findTemplateToken(value, caret)).toBeNull();
    });
});

it('lists shortcuts that start with the query first, then those that contain it', () => {
    const templates = [template('resell'), template('sell'), template('buy'), template('selfie'), template('sel-empty', [])];

    expect(filterTemplates(templates, 'SEL').map(({ shortcut }) => shortcut)).toEqual(['sell', 'selfie', 'resell']);
    expect(filterTemplates(templates, '')).toHaveLength(4);
    expect(filterTemplates(templates, 'nope')).toEqual([]);
});

it('takes the customer\'s language, then English, then any', () => {
    const both = template('sell', [{ language: 'br', text: 'Oi' }, { language: 'en', text: 'Hi' }]);

    expect(pickTemplateText(both, 'br')?.text).toBe('Oi');
    expect(pickTemplateText(both, 'fr')?.text).toBe('Hi');
    expect(pickTemplateText(both, undefined)?.text).toBe('Hi');
    expect(pickTemplateText(template('x', [{ language: 'br', text: 'Oi' }]), 'fr')?.text).toBe('Oi');
    expect(pickTemplateText(template('x', []), 'fr')).toBeUndefined();
});

it('replaces only the shortcut', () => {
    expect(insertTemplate('Hi /sell now', { start: 3, end: 8 }, 'Join us.')).toEqual({ value: 'Hi Join us. now', caret: 11 });
});
