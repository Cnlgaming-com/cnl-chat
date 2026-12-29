/** Ready-made texts that agents insert by typing `/` and a shortcut. The host app loads and manages them. */

export interface ChatTemplateText {
    /** The host app's language code, the same as `ChatProviderProps.getTemplateLanguage` answers with. */
    language: string;
    text: string;
}

export interface ChatTemplate {
    id: string;
    /** Without the slash, e.g. `sell`. */
    shortcut: string;
    texts: ChatTemplateText[];
}

/** The `/shortcut` being written. */
export interface ChatTemplateToken {
    /** Where the slash is. */
    start: number;
    /** From after the slash to the caret. */
    query: string;
}

/** For a customer whose language has no text. */
export const CHAT_TEMPLATE_FALLBACK_LANGUAGE = 'en';

/**
 * The slash starts a message or follows a space, so links and "24/7" don't count, and neither does a
 * path like `/a/b`.
 */
export function findTemplateToken(value: string, caret: number): ChatTemplateToken | null {
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(value.slice(0, caret));

    if (!match) {
        return null;
    }

    const query = match[1]!;
    const rest = /^\S*/.exec(value.slice(caret))![0];

    return rest.includes('/') ? null : { start: caret - query.length - 1, query };
}

/**
 * Whether a Vietnamese keyboard can have made this query out of the shortcut. It turns some letters into
 * accents: "/thanks" becomes "/thánk", "/refund" "/rèund" and "/add" "/ađ". The letters that are left stand in
 * the shortcut in the same order.
 */
function isAccentedForm(query: string, shortcut: string): boolean {
    let from = 0;
    let letters = 0;

    for (const letter of query.normalize('NFC')) {
        const decomposed = letter.normalize('NFD');

        if (/^\p{M}/u.test(decomposed)) {
            continue;
        }

        // The horn of "ư" is a typed "w", which alone gives "ư" too.
        const allowed = decomposed.startsWith('u\u031B') ? 'uw' : letter === 'đ' ? 'd' : decomposed[0]!;

        while (from < shortcut.length && !allowed.includes(shortcut[from]!)) {
            from += 1;
        }
        if (from === shortcut.length) {
            return false;
        }
        from += 1;
        letters += 1;
    }

    return letters > 0;
}

/** Shortcuts that start with the query, then those that contain it. Keeps the given order otherwise. */
export function filterTemplates(templates: readonly ChatTemplate[], query: string): ChatTemplate[] {
    const search = query.toLowerCase();
    // Plain letters mean what they say, so "/sl" doesn't list "/sell".
    const isAccented = /[^\p{ASCII}]/u.test(search);
    const isMatch = (shortcut: string) => shortcut.includes(search) || (isAccented && isAccentedForm(search, shortcut));
    const matches = templates.filter(({ shortcut, texts }) => texts.length > 0 && isMatch(shortcut.toLowerCase()));
    const isPrefix = ({ shortcut }: ChatTemplate) => shortcut.toLowerCase().startsWith(search);

    return [...matches.filter(isPrefix), ...matches.filter(template => !isPrefix(template))];
}

/** The customer's language, else English, else the first text there is. */
export function pickTemplateText({ texts }: ChatTemplate, language: string | undefined): ChatTemplateText | undefined {
    return texts.find(text => text.language === language)
        ?? texts.find(text => text.language === CHAT_TEMPLATE_FALLBACK_LANGUAGE)
        ?? texts[0];
}

/** Every language the templates have a text in: English first, the others in the templates' order. */
export function listTemplateLanguages(templates: readonly ChatTemplate[]): string[] {
    const languages = new Set(templates.flatMap(({ texts }) => texts.map(({ language }) => language)));

    return languages.delete(CHAT_TEMPLATE_FALLBACK_LANGUAGE) ? [CHAT_TEMPLATE_FALLBACK_LANGUAGE, ...languages] : [...languages];
}

/**
 * The message with only the typed shortcut replaced, and where the caret goes. A shortcut can stand right
 * before other text ("/sellHello"; Japanese and Thai have no spaces), so what follows the caret goes only
 * where it is the rest of this shortcut.
 */
export function insertTemplate(value: string, { start, query }: ChatTemplateToken, shortcut: string, text: string): { value: string; caret: number } {
    const wholeEnd = start + 1 + shortcut.length;
    const isWhole = value.slice(start + 1, wholeEnd).toLowerCase() === shortcut.toLowerCase();
    const end = isWhole ? wholeEnd : start + 1 + query.length;

    return { value: `${value.slice(0, start)}${text}${value.slice(end)}`, caret: start + text.length };
}
