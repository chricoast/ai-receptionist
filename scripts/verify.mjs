#!/usr/bin/env node
/**
 * npm run verify: one command that proves a change works.
 *
 *   1. types       next typegen + tsc, same as npm run typecheck
 *   2. lint        eslint, same as npm run lint
 *   3. unit tests  vitest, same as npm test
 *   4. db rules    every migration + the RLS isolation tests on a throwaway Postgres (npm run test:db;
 *                  skipped with a note if PostgreSQL isn't installed on this computer)
 *   5. supabase    a LOCAL Supabase (Docker, `npx supabase start`), wiped and rebuilt from the migrations
 *                  with `npx supabase db reset`, so every run starts from an empty database
 *   6. build       next build, pointed at the local Supabase
 *   7. smoke API   starts the real app (next start) with a stand-in Claude, and walks the main flows:
 *                  owner + business, website chat answers from the profile, handoff, take-over, isolation
 *   8. smoke UI    logs in through the real login page, opens every page in a headless browser (fails on
 *                  crashes and error pages, saves screenshots), chats in the widget, replies from the inbox,
 *                  and walks a brand-new owner through the first onboarding step
 *                  (skipped with a note if Playwright isn't installed on this computer)
 *
 * Flags: --quick (types + build only), --no-ui (skip step 8), --keep (leave the app running at the end
 * so you can click around; Ctrl+C stops it).
 *
 * Nothing touches the live app: the database is the local Supabase on 127.0.0.1 (the script refuses
 * anything else), Claude is a stand-in server inside this script (ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL are
 * overridden, so a real key in .env.local is never used), and no email is sent.
 * Note: step 5 wipes your LOCAL Supabase data (never the live project).
 * Screenshots and the server log land in .verify/ (git-ignored).
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import http from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const QUICK = args.has("--quick");
const NO_UI = args.has("--no-ui");
const KEEP = args.has("--keep");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(root, ".verify");
const require = createRequire(path.join(root, "package.json"));
const results = [];
const state = {};
let server = null;
let serverLog = "";

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

function record(step, ok, detail = "") {
  results.push({ step, ok, detail });
  console.log(`${ok === null ? dim("SKIP") : ok ? green("PASS") : red("FAIL")}  ${step}${detail ? dim("  " + detail) : ""}`);
}

function run(step, cmd, cmdArgs, env = {}) {
  const t = Date.now();
  const go = () => spawnSync(cmd, cmdArgs, { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, shell: process.platform === "win32" });
  let r = go();
  let note = "";
  // When an AI agent runs the build, Next.js stops every other build once to recommend a security upgrade
  // ("retry the same command to continue"). Retry once, and keep the recommendation visible in the summary.
  if (r.status !== 0 && /SecurityFatalError/.test((r.stdout || "") + (r.stderr || ""))) {
    r = go();
    note = "  (Next.js recommends a security upgrade: run `npx next upgrade` in a separate change)";
  }
  const ok = r.status === 0;
  record(step, ok, `${((Date.now() - t) / 1000).toFixed(1)}s${note}`);
  if (!ok) console.log(((r.stdout || "") + (r.stderr || "")).slice(-6000));
  return ok;
}

function freePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// Stand-in Claude: answers /v1/messages like the real API, from the request itself.
// The receptionist gets a reply that proves it saw the business profile; complaints are handed over.
// Any other structured call (weekly summary, website import) gets a valid object built from its schema.
// ---------------------------------------------------------------------------
const SERVICE = "Verify střih";
const claude = { calls: [] };

function fromSchema(s) {
  if (!s || typeof s !== "object") return "stand-in";
  if (s.enum) return s.enum[0];
  if (s.const !== undefined) return s.const;
  if (s.anyOf || s.oneOf) return fromSchema((s.anyOf || s.oneOf)[0]);
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === "object" || s.properties) return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, fromSchema(v)]));
  if (type === "array") return [fromSchema(s.items)];
  if (type === "boolean") return false;
  if (type === "number" || type === "integer") return 1;
  if (type === "null") return null;
  return "stand-in";
}

function standInAnswer(body) {
  const textOf = (c) => (typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join(" "));
  const system = textOf(body.system);
  const lastCustomer = textOf([...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content);
  const schema = body.output_config?.format?.schema;
  claude.calls.push({ system, lastCustomer, keys: Object.keys(schema?.properties ?? {}) });
  if (schema?.properties?.decision) {
    const handoff = /reklamac|complain|refund/i.test(lastCustomer);
    return {
      ...fromSchema(schema),
      decision: handoff ? "handoff" : "answer",
      reply: handoff
        ? "Stand-in: tohle předáme kolegům, ozveme se."
        : `Stand-in odpověď. ${system.includes(SERVICE) ? `Nabízíme ${SERVICE}.` : "(profil chybí)"}`,
      handoff_reason: handoff ? "complaint" : "",
      customer_name: "",
      customer_phone: "",
      customer_email: "",
      lead_ready: false,
      lead_summary: "",
    };
  }
  return fromSchema(schema);
}

function startClaude() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: req.url } }));
        }
        const body = JSON.parse(raw || "{}");
        const answer = standInAnswer(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `msg_standin_${claude.calls.length}`,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [{ type: "text", text: JSON.stringify(answer) }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }),
        );
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
}

// ---------------------------------------------------------------------------
// Local Supabase (Docker). Reused if it's already running, wiped with db reset either way.
// ---------------------------------------------------------------------------
function supabase(cmdArgs, extraEnv = {}) {
  return spawnSync("npx", ["--no-install", "supabase", ...cmdArgs], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    shell: process.platform === "win32",
  });
}

function supabaseStatus() {
  const r = supabase(["status", "-o", "json"]);
  const text = r.stdout || "";
  const start = text.indexOf("{");
  if (r.status !== 0 || start < 0) return null;
  try {
    const s = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
    return s.API_URL ? s : null;
  } catch {
    return null;
  }
}

function dockerUp() {
  if (spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0) return true;
  // Cloud sandboxes (running as root) have the Docker daemon installed but not started.
  if (process.getuid?.() === 0 && spawnSync("which", ["dockerd"]).status === 0) {
    spawn("dockerd", [], { stdio: "ignore", detached: true }).unref();
    for (let i = 0; i < 30; i++) {
      spawnSync("sleep", ["1"]);
      if (spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0) return true;
    }
  }
  return false;
}

/** Returns the local Supabase's address and keys, or null (with a SKIP/FAIL recorded) if there is none. */
function localSupabase() {
  const t = Date.now();
  let status = supabaseStatus();
  if (!status) {
    if (!dockerUp()) {
      record("supabase", null, "Docker isn't running, so the app steps can't run. Start Docker Desktop and run verify again.");
      return null;
    }
    // Only what the app uses: database, login, API, live updates.
    const env = process.getuid?.() === 0 && !process.env.SUPABASE_INTERNAL_IMAGE_REGISTRY ? { SUPABASE_INTERNAL_IMAGE_REGISTRY: "docker.io" } : {};
    const r = supabase(["start", "-x", "studio,imgproxy,storage-api,edge-runtime,logflare,vector,supavisor,postgres-meta,mailpit"], env);
    // On a cold start the services can still be getting healthy when `start` gives up; give them a minute.
    for (let i = 0; i < 30 && !(status = supabaseStatus()); i++) spawnSync("sleep", ["2"]);
    if (!status) {
      record("supabase", false, "npx supabase start failed");
      console.log(((r.stdout || "") + (r.stderr || "")).slice(-3000));
      return null;
    }
  }
  if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(status.API_URL)) {
    record("supabase", false, `refusing to use ${status.API_URL}: verify only runs against a local Supabase`);
    return null;
  }
  // Fresh, empty database rebuilt from supabase/migrations (local only; never --linked).
  const reset = supabase(["db", "reset", "--local", "--no-seed"]);
  if (reset.status !== 0) {
    record("supabase", false, "npx supabase db reset failed");
    console.log(((reset.stdout || "") + (reset.stderr || "")).slice(-3000));
    return null;
  }
  record("supabase", true, `${((Date.now() - t) / 1000).toFixed(1)}s, local at ${status.API_URL}, emptied and migrated`);
  return {
    url: status.API_URL,
    publishable: status.PUBLISHABLE_KEY || status.ANON_KEY,
    secret: status.SECRET_KEY || status.SERVICE_ROLE_KEY,
  };
}

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------
async function startApp(env) {
  const port = await freePort();
  server = spawn("npx", ["--no-install", "next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`The app stopped while starting. Server log: .verify/server.log`);
    try {
      const r = await fetch(base + "/login");
      if (r.status < 500) return base;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The app didn't start within 60 s. Server log: .verify/server.log");
}

function stopApp() {
  if (server && server.exitCode === null) server.kill();
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, "server.log"), serverLog);
}

const PASSWORD = "verify-password-123";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function smokeApi(base, sb) {
  const { createClient } = await import(require.resolve("@supabase/supabase-js"));
  const opts = { auth: { persistSession: false, autoRefreshToken: false } };
  const admin = createClient(sb.url, sb.secret, opts);
  const anon = () => createClient(sb.url, sb.publishable, opts);
  const must = ({ data, error }, what) => {
    if (error) throw new Error(`${what}: ${error.message}`);
    return data;
  };
  async function owner(email) {
    must(await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true }), `create user ${email}`);
    const client = anon();
    must(await client.auth.signInWithPassword({ email, password: PASSWORD }), `sign in ${email}`);
    return client;
  }
  async function chat(body, expect = 200) {
    const r = await fetch(`${base}/api/widget/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
      body: JSON.stringify({ key: state.key, language: "cs", ...body }),
    });
    const json = await r.json().catch(() => ({}));
    if (r.status !== expect) throw new Error(`POST /api/widget/messages → ${r.status} (expected ${expect}): ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  }
  const status = async () => must(await state.a.from("conversations").select("status").eq("id", state.conv).single(), "read conversation").status;

  const checks = [
    ["public pages load (home, login, sign-up, privacy)", async () => {
      for (const p of ["/", "/login", "/signup", "/forgot-password", "/privacy"]) {
        const r = await fetch(base + p);
        if (r.status !== 200) throw new Error(`${p} → ${r.status}`);
      }
    }],
    ["owner pages need a login", async () => {
      for (const p of ["/dashboard", "/inbox", "/settings/basics"]) {
        const r = await fetch(base + p, { redirect: "manual" });
        const loc = r.headers.get("location") ?? "";
        if (r.status < 300 || r.status > 399 || !loc.includes("/login")) throw new Error(`${p} → ${r.status} ${loc} (expected a redirect to /login)`);
      }
    }],
    ["owner creates a business with services, FAQs, hours, rules", async () => {
      state.a = await owner("owner-a@verify.local");
      state.biz = must(await state.a.rpc("create_business", { p_name: "Verify Salon", p_type: "kadeřnictví", p_languages: ["cs", "en"] }), "create_business");
      must(await state.a.from("businesses").update({ description: "Malé kadeřnictví v Praze.", booking_url: "https://example.com/book" }).eq("id", state.biz), "update business");
      must(await state.a.from("services").insert({ business_id: state.biz, name: SERVICE, price_from: 500, price_to: 700, duration_minutes: 45 }), "add service");
      must(await state.a.from("faqs").insert({ business_id: state.biz, question: "Máte parkování?", answer: "Ano, před salonem." }), "add FAQ");
      must(await state.a.from("opening_hours").insert({ business_id: state.biz, weekday: 1, opens_at: "09:00", closes_at: "18:00" }), "add hours");
      must(await state.a.from("rules").insert({ business_id: state.biz, kind: "never_answer", content: "Reklamace" }), "add rule");
      const ch = must(await state.a.from("channels").insert({ business_id: state.biz, type: "web_chat" }).select("public_key").single(), "turn on web chat");
      state.key = ch.public_key;
    }],
    ["website chat page loads for the widget key", async () => {
      const r = await fetch(`${base}/widget/${state.key}`);
      if (r.status !== 200) throw new Error(`/widget/<key> → ${r.status}`);
      const js = await fetch(`${base}/widget.js`);
      if (js.status !== 200) throw new Error(`/widget.js → ${js.status}`);
    }],
    ["customer gets an answer from the business profile", async () => {
      const r = await chat({ text: "Dobrý den, co nabízíte?" });
      state.conv = r.conversationId;
      state.token = r.token;
      const ai = r.messages.filter((m) => m.sender === "ai").at(-1);
      if (!ai?.content.includes(SERVICE)) throw new Error(`AI reply doesn't use the profile: ${JSON.stringify(ai)}`);
      if (r.status !== "ai_active") throw new Error(`status ${r.status}, expected ai_active`);
      if (!claude.calls.at(-1)?.system.includes("Máte parkování?")) throw new Error("the FAQ isn't in Claude's instructions");
    }],
    ["complaint is handed over to the team", async () => {
      const r = await chat({ conversationId: state.conv, token: state.token, text: "Chci reklamaci, střih se nepovedl." });
      if (r.status !== "needs_human") throw new Error(`status ${r.status}, expected needs_human`);
    }],
    ["wrong widget key or token is refused", async () => {
      await chat({ key: "wc_00000000000000000000000000000000", text: "Ahoj" }, 404);
      await chat({ conversationId: state.conv, token: "wrong-token", text: "Ahoj" }, 403);
    }],
    ["owner replies: takes over, AI stays quiet", async () => {
      must(await state.a.rpc("send_human_reply", { p_conversation_id: state.conv, p_content: "Dobrý den, tady tým. Omlouváme se." }), "send_human_reply");
      if ((await status()) !== "human_active") throw new Error("conversation not taken over");
      const before = claude.calls.length;
      const r = await chat({ conversationId: state.conv, token: state.token, text: "Děkuji." });
      if (claude.calls.length !== before) throw new Error("the AI answered while a person was handling the chat");
      if (!r.messages.some((m) => m.sender === "human")) throw new Error("the customer doesn't see the team's reply");
    }],
    ["customer reopens the chat and sees the history", async () => {
      const r = await fetch(`${base}/api/widget/messages?key=${state.key}&conversationId=${state.conv}&token=${state.token}`);
      const j = await r.json();
      if (r.status !== 200 || j.messages.length < 5) throw new Error(`GET history → ${r.status}, ${j.messages?.length} messages`);
    }],
    ["owner hands back to the AI, closes; a new message reopens", async () => {
      must(await state.a.rpc("set_conversation_status", { p_conversation_id: state.conv, p_status: "ai_active" }), "hand back");
      const r = await chat({ conversationId: state.conv, token: state.token, text: "Ještě: co nabízíte?" });
      if (!r.messages.at(-1)?.content.includes(SERVICE)) throw new Error("the AI didn't answer after hand back");
      must(await state.a.rpc("set_conversation_status", { p_conversation_id: state.conv, p_status: "closed" }), "close");
      if ((await status()) !== "closed") throw new Error("not closed");
      await chat({ conversationId: state.conv, token: state.token, text: "Ještě jedna otázka." });
      if ((await status()) === "closed") throw new Error("a new customer message didn't reopen the closed conversation");
    }],
    ["another business can't see or answer these chats", async () => {
      const b = await owner("owner-b@verify.local");
      must(await b.rpc("create_business", { p_name: "Other Café", p_type: "kavárna", p_languages: ["cs"] }), "create_business B");
      const convs = must(await b.from("conversations").select("id"), "B reads conversations");
      const msgs = must(await b.from("messages").select("id"), "B reads messages");
      const biz = must(await b.from("businesses").select("id"), "B reads businesses");
      if (convs.length || msgs.length || biz.length !== 1) throw new Error(`B sees ${convs.length} conversations, ${msgs.length} messages, ${biz.length} businesses`);
      const { error } = await b.rpc("send_human_reply", { p_conversation_id: state.conv, p_content: "hack" });
      if (!error) throw new Error("B could reply in A's conversation");
    }],
    ["anonymous visitors can't read chats from the database", async () => {
      const { data } = await anon().from("messages").select("id");
      if (data?.length) throw new Error(`anonymous key reads ${data.length} messages`);
    }],
  ];

  for (const [name, fn] of checks) {
    try {
      await fn();
      record(`api: ${name}`, true);
    } catch (e) {
      record(`api: ${name}`, false, e.message);
    }
  }
}

function loadPlaywright() {
  for (const from of [path.join(root, "package.json"), path.join(process.cwd(), "x.js")]) {
    try {
      return createRequire(from)("playwright");
    } catch {
      /* try the next place */
    }
  }
  const global = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout?.trim();
  if (global && existsSync(path.join(global, "playwright"))) return createRequire(path.join(global, "x.js"))("playwright");
  return null;
}

/** The first real error the page logged (a 404 for a missing image or file is not a crash). */
const crashOf = (page) => page.errors.find((e) => !/Failed to load resource/.test(e));
const ERROR_TEXT = /Něco se pokazilo|Something went wrong|Application error/;

async function smokeUi(base) {
  const pw = loadPlaywright();
  if (!pw) {
    record("ui", null, "Playwright isn't installed here (npm i -g playwright && npx playwright install chromium)");
    return;
  }
  if (!state.key || !state.conv) {
    record("ui", false, "the API steps failed, so there is nothing to show");
    return;
  }
  const shots = path.join(OUT, "screens");
  rmSync(shots, { recursive: true, force: true });
  mkdirSync(shots, { recursive: true });
  const browser = await pw.chromium.launch();

  async function newPage(size = { width: 1280, height: 860 }) {
    const ctx = await browser.newContext({ viewport: size, locale: "cs-CZ" });
    const page = await ctx.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && page.errors.push(m.text().slice(0, 200)));
    return page;
  }
  async function login(page, email) {
    await page.goto(base + "/login");
    await page.fill("#email", email);
    await page.fill("#password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20000, waitUntil: "commit" }), page.click('form:has(#email) button[type="submit"]')]);
  }
  async function check(name, fn) {
    try {
      await fn();
      record(`ui: ${name}`, true);
    } catch (e) {
      record(`ui: ${name}`, false, e.message.split("\n")[0]);
    }
  }
  async function visit(page, name, url, { allowStatus = [] } = {}) {
    page.errors.length = 0;
    const res = await page.goto(base + url, { waitUntil: "networkidle" });
    const code = res?.status() ?? 0;
    await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
    if (code >= 400 && !allowStatus.includes(code)) throw new Error(`${url} → HTTP ${code}`);
    if (new URL(page.url()).pathname === "/login" && url !== "/login") throw new Error(`${url} sent us to the login page`);
    const body = await page.locator("body").innerText();
    if (ERROR_TEXT.test(body)) throw new Error(`${url} shows the error page${page.errors.length ? `: ${page.errors[0]}` : " (see .verify/server.log)"}`);
    if (crashOf(page)) throw new Error(`${url} page error: ${crashOf(page)}`);
  }

  const page = await newPage();
  await check("log in through the login page", () => login(page, "owner-a@verify.local"));

  const pages = [
    ["dashboard", "/dashboard"],
    ["inbox", "/inbox"],
    ["inbox-conversation", `/inbox/${state.conv}`],
    ["leads", "/leads"],
    ["summary", "/summary"],
    ["conversation-transcript", `/conversations/${state.conv}`],
    ...["basics", "contact", "services", "hours", "faqs", "assistant"].map((s) => [`settings-${s}`, `/settings/${s}`]),
    ["settings-widget", "/settings/widget"],
    ["privacy", "/privacy"],
    ["widget", `/widget/${state.key}`],
  ];
  for (const [name, url] of pages) await check(`${name}  ${url}`, () => visit(page, name, url));
  await check("not-found page", () => visit(page, "not-found", "/this-page-does-not-exist", { allowStatus: [404] }));

  await check("customer chats in the website widget", async () => {
    const w = await newPage({ width: 400, height: 720 });
    await w.goto(`${base}/widget/${state.key}`, { waitUntil: "networkidle" });
    await w.locator("textarea").fill("Dobrý den, co nabízíte?");
    await w.locator('form:has(textarea) button[type="submit"]').click();
    await w.getByText(`Nabízíme ${SERVICE}`).first().waitFor({ timeout: 15000 });
    await w.screenshot({ path: path.join(shots, "widget-chat.png") });
    if (crashOf(w)) throw new Error(`page error: ${crashOf(w)}`);
  });

  await check("owner replies from the inbox", async () => {
    page.errors.length = 0;
    await page.goto(`${base}/inbox/${state.conv}`, { waitUntil: "networkidle" });
    await page.locator("textarea").fill("Odpověď z ověření");
    await page.locator('form:has(textarea) button[type="submit"]').click();
    let saved = [];
    for (let i = 0; i < 30 && !saved.length; i++) {
      await sleep(500);
      ({ data: saved = [] } = await state.a.from("messages").select("id").eq("conversation_id", state.conv).eq("sender", "human").eq("content", "Odpověď z ověření"));
    }
    if (!saved.length) throw new Error("the reply wasn't saved");
    await page.getByText("Odpověď z ověření").last().waitFor({ timeout: 15000 });
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: path.join(shots, "inbox-replied.png"), fullPage: true });
    if (crashOf(page)) throw new Error(`page error: ${crashOf(page)}`);
  });

  await check("phone size: dashboard and inbox", async () => {
    const phone = await newPage({ width: 390, height: 844 });
    await login(phone, "owner-a@verify.local");
    await visit(phone, "phone-dashboard", "/dashboard");
    await visit(phone, "phone-inbox", "/inbox");
  });

  await check("new owner: first onboarding step creates the business", async () => {
    const { createClient } = await import(require.resolve("@supabase/supabase-js"));
    const admin = createClient(state.sb.url, state.sb.secret, { auth: { persistSession: false } });
    const { error } = await admin.auth.admin.createUser({ email: "new-owner@verify.local", password: PASSWORD, email_confirm: true });
    if (error) throw new Error(error.message);
    const p = await newPage();
    await login(p, "new-owner@verify.local");
    if (!p.url().includes("/onboarding/basics")) await p.goto(base + "/onboarding/basics", { waitUntil: "networkidle" });
    await p.screenshot({ path: path.join(shots, "onboarding-basics.png"), fullPage: true });
    await p.fill("#name", "Nová kavárna");
    await p.fill("#type", "kavárna");
    await p.fill("#description", "Kavárna s výběrovou kávou.");
    await Promise.all([p.waitForURL(/\/onboarding\/contact/, { timeout: 20000, waitUntil: "commit" }), p.locator('form:has(#name) button[type="submit"]').click()]);
    await p.screenshot({ path: path.join(shots, "onboarding-contact.png"), fullPage: true });
    if (crashOf(p)) throw new Error(`page error: ${crashOf(p)}`);
  });

  await browser.close();
}

async function main() {
  console.log(dim(`verify${QUICK ? " --quick" : ""}${NO_UI ? " --no-ui" : ""}  (${root})\n`));
  mkdirSync(OUT, { recursive: true });
  run("types", "npm", ["run", "typecheck", "--silent"]);
  if (!QUICK) {
    run("lint", "npm", ["run", "lint", "--silent"]);
    run("unit tests", "npm", ["test", "--silent"]);
    const hasPg = spawnSync("sh", ["-c", "ls -d /usr/lib/postgresql/*/bin 2>/dev/null || command -v pg_config"], { encoding: "utf8" }).stdout?.trim();
    if (hasPg) run("db rules (migrations + RLS tests)", "npm", ["run", "test:db", "--silent"]);
    else record("db rules (migrations + RLS tests)", null, "PostgreSQL isn't installed here");
  }

  const sb = QUICK ? null : localSupabase();
  state.sb = sb;
  // NEXT_PUBLIC_* values are baked into the build, so the build points at the local Supabase (or a placeholder).
  const appEnv = {
    NEXT_PUBLIC_SUPABASE_URL: sb?.url ?? "http://127.0.0.1:54321",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: sb?.publishable ?? "sb_publishable_placeholder",
    NEXT_PUBLIC_SITE_URL: "",
    SUPABASE_SECRET_KEY: sb?.secret ?? "",
    ANTHROPIC_API_KEY: "stand-in-key",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9", // replaced below with the stand-in's address
  };
  const built = run("build", "npm", ["run", "build", "--silent"], appEnv);

  if (!QUICK && sb && built) {
    const { srv, port } = await startClaude();
    appEnv.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    let base = null;
    try {
      base = await startApp(appEnv);
      record("app starts", true, base);
    } catch (e) {
      record("app starts", false, e.message);
    }
    if (base) {
      await smokeApi(base, sb);
      if (!NO_UI) {
        try {
          await smokeUi(base);
        } catch (e) {
          record("ui", false, e.message.split("\n")[0]);
        }
      }
    }
    if (KEEP && base) {
      console.log(`\nApp running at ${base}  (log in as owner-a@verify.local / ${PASSWORD}). Ctrl+C to stop.`);
      await new Promise((resolve) => process.on("SIGINT", resolve));
    }
    stopApp();
    srv.close();
    if (/Error:|⨯/.test(serverLog)) console.log(dim("note: the server log has errors, see .verify/server.log"));
  } else if (!QUICK && !built) {
    record("app", null, "build failed, app steps not run");
  }

  const failed = results.filter((r) => r.ok === false);
  const skipped = results.filter((r) => r.ok === null);
  const passed = results.filter((r) => r.ok === true);
  console.log(
    `\n${failed.length ? red("VERIFY FAILED") : green("VERIFY PASSED")}  ${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped` +
      (QUICK || NO_UI ? "" : dim("   screenshots: .verify/screens/")),
  );
  for (const f of failed) console.log(red(`  ✗ ${f.step}`) + dim(f.detail ? `  ${f.detail}` : ""));
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  stopApp();
  process.exit(1);
});
