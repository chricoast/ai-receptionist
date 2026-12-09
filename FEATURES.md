# Feature map

Where each feature lives and how to reach it, so you can find the code and then prove a change works in the
running app. Keep it short: one row per feature, and update it in the same change that adds or moves a feature.

**Run it:** `npm run verify` (types, lint, unit tests, database rules, a local Supabase emptied and rebuilt from the
migrations, build, the real app with a stand-in Claude, the main flows, every page in a headless browser with
screenshots in `.verify/screens/`). To click around yourself: `npm run verify -- --keep`, open the address it prints
and log in as `owner-a@verify.local` / `verify-password-123` (a business with services, FAQs and chats is ready).
Needs Docker for the local Supabase; nothing touches the live Supabase project or the real Claude API.

Layout: Next.js App Router in `src/app/` (owner pages in `src/app/(app)/`, login pages in `src/app/(auth)/`),
components in `src/components/`, server logic in `src/lib/`, settings and limits in `src/config/app.ts`, texts in
`src/messages/{cs,en}.json`, database in `supabase/migrations/` (RLS tests in `supabase/tests/`).

## Owner app (logged in)

| Feature | Reach it | UI code | Server code / data |
| --- | --- | --- | --- |
| Sign-up, login, forgot/reset password, email confirmation | `/signup`, `/login`, `/forgot-password`, `/reset-password`, email links to `/auth/confirm` | `src/app/(auth)/*`, `src/components/auth/auth-forms.tsx` | `src/lib/auth-actions.ts`, `src/app/auth/confirm/route.ts`, email templates `supabase/templates/` |
| Login guard (private pages redirect to `/login`) | any owner page while logged out | — | `src/proxy.ts`, `src/lib/supabase/proxy.ts` |
| Onboarding (6 steps: basics, contact, services, hours, FAQs, assistant) | `/onboarding/basics` … `/onboarding/done` (new owners land here) | `src/app/(app)/onboarding/`, `src/components/profile/*-form.tsx` | `src/lib/profile/actions.ts`, `schemas.ts`; business created by `create_business()` |
| "Fill in from website" (Claude drafts type, description, contacts from the homepage) | Onboarding/Settings → Basics → website field button | `src/components/profile/basics-form.tsx` | `src/lib/profile/import-actions.ts`, `src/lib/ai/website.ts` |
| Suggestions (service names, FAQ questions, never-answer topics by business type) | Services / FAQs / Assistant forms | profile forms | `src/lib/profile/suggestions.ts` |
| Business profile settings (same 6 sections) | `/settings/basics`, `/settings/contact`, `/settings/services`, `/settings/hours`, `/settings/faqs`, `/settings/assistant` | `src/app/(app)/settings/`, `src/components/profile/`, tabs `src/components/settings-tabs.tsx` | `src/lib/profile/actions.ts` (`replaceList` for lists) |
| Lead mode (find out the need, steer to a meeting; owner's questions) | Settings → Assistant → goal | `src/components/profile/assistant-form.tsx` | `businesses.goal`, `rules` kind `question`, prompt in `src/lib/ai/prompt.ts` |
| Whole-website knowledge (opt-in) | Settings → Basics → website knowledge | `src/components/profile/website-knowledge.tsx` | `src/lib/profile/knowledge.ts`, `knowledge-actions.ts`, table `knowledge_pages` |
| Website chat settings: snippet, on/off, test chat, look (accent, corners, font) | `/settings/widget` | `src/app/(app)/settings/widget/page.tsx`, `src/components/widget/appearance-form.tsx` | `src/lib/chat/channel.ts`, `src/lib/chat/actions.ts`, theme schema `src/lib/chat/theme.ts` |
| Dashboard (stat tiles, AI team, new enquiries) | `/dashboard` | `src/app/(app)/dashboard/page.tsx` | `src/lib/business.ts`, `src/lib/inbox/queries.ts` |
| Inbox: list + conversation, filters (open, waiting, enquiries, closed), take over, reply, hand back, close, live updates | `/inbox`, `/inbox/<id>` | `src/app/(app)/inbox/`, `src/components/inbox/*` (`live-refresh.tsx` = Supabase Realtime) | `src/lib/inbox/actions.ts`, `queries.ts`; database functions `send_human_reply()`, `set_conversation_status()` |
| Enquiries (lead summaries) | `/leads` | `src/app/(app)/leads/page.tsx` | `conversations.summary` / `lead_at` |
| Read-only transcript | `/conversations/<id>` | `src/app/(app)/conversations/[id]/page.tsx` | `src/lib/inbox/queries.ts` |
| Weekly summary (numbers + "Analyse week" with Claude, suggested FAQs) | `/summary?week=YYYY-MM-DD` | `src/app/(app)/summary/page.tsx`, `src/components/summary/analyse-button.tsx` | `src/lib/insights/` (`week.ts`, `queries.ts`, `ai.ts`, `actions.ts`), table `weekly_summaries` |
| App menu, language switch (cookie `NEXT_LOCALE`), logout | side menu (computer) / tab bar (phone) | `src/app/(app)/layout.tsx`, `src/components/app-nav.tsx`, `src/components/language-switcher.tsx` | `src/i18n/` |

## Customer side (no login)

| Feature | Reach it | UI code | Server code / data |
| --- | --- | --- | --- |
| Website chat widget (bubble + iframe on the client's site) | `<script src="/widget.js" data-key="wc_…">`; the iframe is `/widget/<key>` | `public/widget.js`, `src/app/widget/[key]/page.tsx`, `src/components/widget/chat-widget.tsx` | `POST`/`GET /api/widget/messages` (`src/app/api/widget/messages/route.ts`) → `src/lib/chat/service.ts` (keys, tokens, rate limits `CHAT_LIMITS`) |
| The receptionist (Claude answers from the profile, or hands over) | any widget message | — | `src/lib/ai/receptionist.ts`, prompt `src/lib/ai/prompt.ts`, model in `AI` (`src/config/app.ts`) |
| Privacy page | `/privacy` | `src/app/privacy/page.tsx` | operator details `OPERATOR` in `src/config/app.ts` |

## Checks

| What | Command | Where |
| --- | --- | --- |
| Everything below + the running app | `npm run verify` (`--quick`, `--no-ui`, `--keep`) | `scripts/verify.mjs` (stand-in Claude inside it) |
| Unit tests | `npm test` | `tests/` |
| Database rules (RLS isolation) on a throwaway Postgres | `npm run test:db` | `scripts/test-db.sh`, `supabase/tests/` |
| Receptionist answers with real Claude (costs money, needs a key) | `npm run eval`, `npm run eval:costahub` | `evals/` |
