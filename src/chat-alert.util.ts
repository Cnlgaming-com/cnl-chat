const STORAGE_KEY = 'cnl-chat-alerts';

export interface ChatAlertPreferences {
    sound: boolean;
    desktop: boolean;
}

export const DEFAULT_ALERT_PREFERENCES: ChatAlertPreferences = { sound: true, desktop: false };

export function loadAlertPreferences(): ChatAlertPreferences {
    try {
        const stored = window.localStorage.getItem(STORAGE_KEY);

        return stored ? { ...DEFAULT_ALERT_PREFERENCES, ...JSON.parse(stored) } : DEFAULT_ALERT_PREFERENCES;
    }
    catch {
        return DEFAULT_ALERT_PREFERENCES;
    }
}

export function saveAlertPreferences(preferences: ChatAlertPreferences): void {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
    }
    catch {
        // Private windows can refuse storage. The choice then lasts for this visit only.
    }
}

/** Short two-note chime, generated so the chat doesn't ship an audio asset. */
export function playMessageSound(): void {
    try {
        const context = new AudioContext();
        const start = context.currentTime;

        [660, 880].forEach((frequency, index) => {
            const oscillator = context.createOscillator();
            const gain = context.createGain();
            const noteStart = start + index * 0.11;

            oscillator.frequency.value = frequency;
            gain.gain.setValueAtTime(0.08, noteStart);
            gain.gain.exponentialRampToValueAtTime(0.001, noteStart + 0.16);
            oscillator.connect(gain).connect(context.destination);
            oscillator.start(noteStart);
            oscillator.stop(noteStart + 0.16);
        });

        window.setTimeout(() => void context.close(), 500);
    }
    catch {
        // Audio is a nicety: never let it break message handling.
    }
}

/** Still on screen: they name the sender and show the message. */
const shown = new Set<Notification>();

/** Notifications with the same `tag` replace each other, so several tabs show one. */
export function showDesktopNotification(title: string, body: string, tag?: string): void {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
        return;
    }

    try {
        const notification = new Notification(title, { body, icon: '/favicon.ico', ...(tag ? { tag } : {}) });

        shown.add(notification);
        notification.onclose = () => shown.delete(notification);
        notification.onclick = () => {
            window.focus();
            notification.close();
        };
    }
    catch {
        // Some mobile browsers only allow notifications from a service worker.
    }
}

/** Closes the notifications this tab has shown. */
export function closeDesktopNotifications(): void {
    const notifications = [...shown];

    shown.clear();
    notifications.forEach(notification => notification.close());
}
