/**
 * Panel sizing for the chat surfaces. A filled chat (`h-full`) needs a parent with a definite
 * height, or it collapses to header plus composer.
 */

/** Floating panel above the launcher button: a bottom sheet on phones, a compact panel from `sm`. */
export const CHAT_FLOATING_PANEL_CLASS = [
    'fixed z-60 flex flex-col overflow-hidden bg-white shadow-2xl',
    'inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))]',
    'h-[min(70dvh,560px)] rounded-2xl',
    'sm:inset-x-auto sm:right-5 sm:bottom-26 sm:left-auto',
    'sm:h-[min(560px,70vh)] sm:w-96 sm:rounded-lg',
].join(' ');

/** Body under the panel header. */
export const CHAT_PANEL_BODY_CLASS = 'min-h-0 flex-1';

/** Inline embed on a page, without floating chrome. */
export const CHAT_EMBED_FRAME_CLASS = 'h-[min(640px,70dvh)] min-h-[420px] w-full overflow-hidden rounded-lg';
