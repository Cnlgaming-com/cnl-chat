import { describe, expect, it } from 'vitest';

import { filterTemplates, findTemplateToken, insertTemplate, listTemplateLanguages, pickTemplateText } from './chat-template.ts';

const template = (shortcut: string, texts = [{ language: 'en', text: shortcut }]) => ({ id: shortcut, shortcut, texts });

describe('findTemplateToken', () => {
    it.each([
        ['/', 1, { start: 0, query: '' }],
        ['/se', 3, { start: 0, query: 'se' }],
        ['Hi /se', 6, { start: 3, query: 'se' }],
        ['Hi\n/se', 6, { start: 3, query: 'se' }],
        // The caret is inside the word.
        ['Hi /sell now', 6, { start: 3, query: 'se' }],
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

it.each([
    ['thánk', 'thanks'],
    ['rèund', 'refund'],
    ['dícord', 'discord'],
    ['ìno', 'info'],
    ['ađ', 'add'],
    ['frê', 'free'],
    ['ưait', 'wait'],
    ['DÍC', 'discord'],
    // The accent as a character of its own, as some keyboards write it.
    ['tha\u0301nk', 'thanks'],
])('finds what a Vietnamese keyboard makes of a shortcut: %j is %j', (query, shortcut) => {
    expect(filterTemplates([template('bye'), template(shortcut)], query).map(found => found.shortcut)).toEqual([shortcut]);
});

it.each(['ánkth', 'привет', '\u0301', 'sl'])('finds nothing for %j', (query) => {
    expect(filterTemplates([template('thanks'), template('sell')], query)).toEqual([]);
});

it('lists every language once, English first', () => {
    const text = (language: string) => ({ language, text: language });

    expect(listTemplateLanguages([template('a', [text('br'), text('en')]), template('b', [text('ru'), text('br')])])).toEqual(['en', 'br', 'ru']);
    expect(listTemplateLanguages([template('a', [text('ru')])])).toEqual(['ru']);
    expect(listTemplateLanguages([])).toEqual([]);
});

it('takes the customer\'s language, then English, then any', () => {
    const both = template('sell', [{ language: 'br', text: 'Oi' }, { language: 'en', text: 'Hi' }]);

    expect(pickTemplateText(both, 'br')?.text).toBe('Oi');
    expect(pickTemplateText(both, 'fr')?.text).toBe('Hi');
    expect(pickTemplateText(both, undefined)?.text).toBe('Hi');
    expect(pickTemplateText(template('x', [{ language: 'br', text: 'Oi' }]), 'fr')?.text).toBe('Oi');
    expect(pickTemplateText(template('x', []), 'fr')).toBeUndefined();
});

it.each([
    { name: 'the typed part', value: 'Hi /se', caret: 6, result: 'Hi Join us.' },
    { name: 'the whole shortcut with the caret inside it', value: 'Hi /sell now', caret: 6, result: 'Hi Join us. now' },
    { name: 'the shortcut in capitals', value: '/SELL now', caret: 3, result: 'Join us. now' },
    { name: 'not the text right after it', value: '/sellfriend, how are you?', caret: 5, result: 'Join us.friend, how are you?' },
    { name: 'not the text right after a part of it', value: '/sefriend', caret: 3, result: 'Join us.friend' },
    { name: 'not a message without spaces', value: '/sellご連絡ありがとうございます。', caret: 5, result: 'Join us.ご連絡ありがとうございます。' },
    { name: 'a part from its middle', value: '/ell now', caret: 4, result: 'Join us. now' },
])('replaces $name', ({ value, caret, result }) => {
    const token = findTemplateToken(value, caret)!;

    expect(insertTemplate(value, token, 'sell', 'Join us.')).toEqual({ value: result, caret: result.indexOf('Join us.') + 8 });
});
