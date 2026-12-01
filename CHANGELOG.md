# Changelog

## 0.1.0 - 2026-12-01

- First release, moved out of `cnlgaming-fe` (`src/shared/component/chat`).
- Chat UI: box, inbox, floating launcher, message list, composer, protected images, failure reasons.
- Chat v2 transport for `CUSTOMER` and `STAFF`. Staff mode loads and listens to the shared inbox
  and opens conversations by id.
- App-neutral: translations, locale, notifications and the login prompt come from `ChatProvider`
  props; GraphQL documents are bundled, so the host app's generated schema isn't needed.
- Fixes from review: one subscription per conversation after an error, no reconnect loop on an
  Origin refusal, no stuck "Reconnecting…", no missing messages after a long gap or while a thread
  loads, history paging from a saved message, local preview kept when the server gives no image
  URL, discarded previews freed.
