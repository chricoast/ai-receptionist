<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Notes for coding agents

The full project notes are in [CLAUDE.md](CLAUDE.md); read them first. The two things that matter most:

1. **Prove your change works:** run `npm run verify` and report its summary. It type-checks, lints, runs the tests,
   rebuilds a local Supabase from the migrations, builds, starts the app with a stand-in Claude, runs the main flows
   and opens every page in a headless browser (screenshots in `.verify/screens/`). `npm run verify:quick` = types +
   build only.
2. **Find features with [FEATURES.md](FEATURES.md):** where each feature's code lives and how to reach it in the
   running app. Keep it current when you add or move a feature.
