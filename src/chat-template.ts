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
    /** The end of the word, which can be after the caret. */
    end: number;
    /** From the slash to the caret. */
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

    return rest.includes('/') ? null : { start: caret - query.length - 1, end: caret + rest.length, query };
}

/** Shortcuts that start with the query, then those that contain it. Keeps the given order otherwise. */
export function filterTemplates(templates: readonly ChatTemplate[], query: string): ChatTemplate[] {
    const search = query.toLowerCase();
    const matches = templates.filter(({ shortcut, texts }) => texts.length > 0 && shortcut.toLowerCase().includes(search));
    const isPrefix = ({ shortcut }: ChatTemplate) => shortcut.toLowerCase().startsWith(search);

    return [...matches.filter(isPrefix), ...matches.filter(template => !isPrefix(template))];
}

/** The customer's language, else English, else the first text there is. */
export function pickTemplateText({ texts }: ChatTemplate, language: string | undefined): ChatTemplateText | undefined {
    return texts.find(text => text.language === language)
        ?? texts.find(text => text.language === CHAT_TEMPLATE_FALLBACK_LANGUAGE)
        ?? texts[0];
}

/** The message with only the typed shortcut replaced, and where the caret goes. */
export function insertTemplate(value: string, { start, end }: Pick<ChatTemplateToken, 'end' | 'start'>, text: string): { value: string; caret: number } {
    return { value: `${value.slice(0, start)}${text}${value.slice(end)}`, caret: start + text.length };
}
