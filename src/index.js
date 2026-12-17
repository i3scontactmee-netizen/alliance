import { Hono } from "hono";
import FORMATION from "../content/formation.json";
import { deliver, render, MAILS } from "./mail.js";

const MAX_FILE = 700_000; // octets : les fichiers sont stockés dans D1 (limite de 2 Mo par ligne)
const MAX_NEW_CONTACTS_PER_DAY = 10;
const SL = { en_verification: "en vérification", verifie: "vérifié (formation)", formation_validee: "formation validée", refuse: "refusé" };
const PERMS = [
  { id: "voir_comptes", label: "Consulter les comptes, leur parcours et les statistiques" },
  { id: "valider_actes", label: "Valider ou refuser les actes de naissance" },
  { id: "valider_pasteurs", label: "Enregistrer la réponse des pasteurs" },
  { id: "gerer_statuts", label: "Bloquer et débloquer des comptes" },
  { id: "reinitialiser_mdp", label: "Générer un lien de réinitialisation de mot de passe" },
  { id: "voir_journal", label: "Consulter le journal d’activité" },
];

// ---------- Base de données (D1) ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL, phone TEXT,
    password_hash TEXT NOT NULL, full_name TEXT NOT NULL, gender TEXT CHECK(gender IN ('homme','femme')), birth_date TEXT,
    church TEXT, pastor_name TEXT, pastor_contact TEXT, pastor_note TEXT, acte_file TEXT, acte_status TEXT DEFAULT 'pending',
    pastor_status TEXT DEFAULT 'pending', status TEXT DEFAULT 'en_verification', role TEXT DEFAULT 'user', permissions TEXT,
    city TEXT, country TEXT, profession TEXT, languages TEXT, ministry TEXT, looking_for TEXT, bio TEXT, photo TEXT,
    profile_done INTEGER DEFAULT 0, share_phone INTEGER DEFAULT 1, share_email INTEGER DEFAULT 1, blood_group TEXT, rhesus TEXT, health_consent_at TEXT,
    suspended INTEGER DEFAULT 0, suspend_reason TEXT, last_login TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
  "CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
  "CREATE TABLE IF NOT EXISTS progress(user_id INTEGER, module_id INTEGER, best_score INTEGER, passed INTEGER DEFAULT 0, PRIMARY KEY(user_id,module_id))",
  "CREATE TABLE IF NOT EXISTS contact_views(viewer_id INTEGER, target_id INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(viewer_id,target_id))",
  "CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, user_id INTEGER, actor_id INTEGER, type TEXT, detail TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP)",
  "CREATE TABLE IF NOT EXISTS password_resets(token_hash TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT, used INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
  "CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, mime TEXT, data TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
  "CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role,status)",
  "CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id)",
];

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const safeEq = (a, b) => a.length === b.length && [...a].reduce((r, ch, i) => r | (ch.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

// Mots de passe : PBKDF2 (le runtime Cloudflare plafonne à 100 000 itérations ; 50 000 par défaut pour le plan gratuit)
const iters = (env) => Math.min(100000, Math.max(10000, Number(env.PBKDF2_ITERATIONS) || 50000));
const pbkdf2 = async (pw, salt, it) => {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: it }, k, 256));
};
const hashPw = async (env, pw) => { const it = iters(env), salt = rand(16); return `pbkdf2$${it}$${salt}$${await pbkdf2(pw, salt, it)}`; };
const checkPw = async (pw, stored) => { const [, it, salt, h] = String(stored).split("$"); return !!h && safeEq(await pbkdf2(pw, salt, +it), h); };

let ready;
function init(env) {
  ready ??= (async () => {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    // Bases créées avant l'ajout du groupe sanguin : on ajoute les colonnes manquantes
    const cols = (await env.DB.prepare("SELECT name FROM pragma_table_info('users')").all()).results.map((r) => r.name);
    for (const col of ["blood_group", "rhesus", "health_consent_at"]) if (!cols.includes(col)) await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col} TEXT`).run();
    const admin = await env.DB.prepare("SELECT 1 x FROM users WHERE role='admin'").first();
    if (!admin && env.ADMIN_PASSWORD)
      await env.DB.prepare("INSERT INTO users(username,email,password_hash,full_name,role,status) VALUES('admin',?,?,'Administrateur','admin','verifie')")
        .bind((env.ADMIN_EMAIL || "admin@local").trim().toLowerCase(), await hashPw(env, env.ADMIN_PASSWORD)).run();
  })().catch((e) => { ready = undefined; throw e; });
  return ready;
}

const get = (c, sql, ...a) => c.env.DB.prepare(sql).bind(...a).first();
const all = async (c, sql, ...a) => (await c.env.DB.prepare(sql).bind(...a).all()).results;
const run = (c, sql, ...a) => c.env.DB.prepare(sql).bind(...a).run();
const log = (c, userId, type, detail = "", actor = null) => run(c, "INSERT INTO events(user_id,actor_id,type,detail) VALUES(?,?,?,?)", userId, actor, type, detail);
const body = async (c) => (await c.req.json().catch(() => ({}))) || {};
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (v, n = 300) => String(v ?? "").trim().slice(0, n);

// ---------- E-mails ----------
const site = (c) => new URL(c.req.url).origin;
// Envoi sans bloquer la réponse. Sans fournisseur configuré, le message (et son lien) apparaît dans les journaux du Worker.
function notify(c, to, key, ...args) {
  const msg = MAILS[key](site(c), ...args), { html, text } = render(msg);
  c.executionCtx.waitUntil((async () => {
    try { if (!(await deliver(c.env, to, msg.title, html, text))) console.log(`[E-MAIL non configuré] ${to} : ${msg.title}${msg.action ? " → " + msg.action.url : ""}`); }
    catch (e) { console.error(`[E-MAIL] échec : ${e.message}`); }
  })());
}

// ---------- Droits ----------
const perms = (u) => (u.role === "admin" ? PERMS.map((p) => p.id) : JSON.parse(u.permissions || "[]"));
const stage = (u) => ({ verifie: 1, formation_validee: 2 }[u.status] || 0);
const pub = (u) => ({
  username: u.username, full_name: u.full_name, gender: u.gender, church: u.church, pastor_name: u.pastor_name, status: u.status,
  acte_status: u.acte_status, pastor_status: u.pastor_status, role: u.role, profile_done: !!(u.profile_done && u.rhesus), permissions: perms(u),
});
const sid = (c) => (c.req.header("cookie") || "").split(/;\s*/).map((x) => x.split("=")).find((x) => x[0] === "sid")?.[1];

const auth = async (c, next) => {
  const t = sid(c);
  const u = t && (await get(c, "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created_at>datetime('now','-7 day')", await sha(t)));
  if (!u) throw fail("Non connecté.", 401);
  if (u.suspended) throw fail("Compte bloqué. Contactez l’équipe.", 403);
  c.set("user", u);
  await next();
};
const needs = (n) => async (c, next) => {
  if (stage(c.get("user")) < n) throw fail(n === 1 ? "Votre identité doit d’abord être vérifiée." : "Terminez la formation pour accéder aux rencontres.", 403);
  await next();
};
const can = (p) => async (c, next) => {
  const u = c.get("user");
  if (u.role === "user" || !perms(u).includes(p)) throw fail("Droit insuffisant.", 403);
  await next();
};
const adminOnly = async (c, next) => {
  if (c.get("user").role !== "admin") throw fail("Réservé à l’administrateur.", 403);
  await next();
};
const opposite = (u) => (u.gender === "homme" ? "femme" : "homme");
const VISIBLE = "role='user' AND status='formation_validee' AND profile_done=1 AND suspended=0 AND rhesus IS NOT NULL";

// Compatibilité rhésus : incompatible si la femme est Rh- et l'homme Rh+.
// RHESUS_MODE : "filter" (défaut) masque ces profils l'un à l'autre, "warn" les montre avec un avertissement, "off" désactive le contrôle.
const rhMode = (env) => (["filter", "warn", "off"].includes(env.RHESUS_MODE) ? env.RHESUS_MODE : "filter");
const rhClash = (a, b) => { const w = a.gender === "femme" ? a : b, m = a.gender === "femme" ? b : a; return w.rhesus === "-" && m.rhesus === "+"; };
// Le contrôle suppose que le groupe sanguin du membre est connu : profil complet exigé pour accéder aux rencontres
const profileReady = async (c, next) => {
  const u = c.get("user");
  if (!u.profile_done || !u.rhesus) throw fail("Complétez votre profil, y compris le groupe sanguin, pour accéder aux rencontres.", 403);
  await next();
};

// ---------- Fichiers (acte de naissance, photo) stockés dans D1 ----------
async function saveFile(c, f) {
  if (!f || typeof f === "string" || !f.size) return null;
  if (!/^(image\/(jpeg|png)|application\/pdf)$/.test(f.type)) throw fail("Format de fichier non accepté (JPG, PNG ou PDF).");
  if (f.size > MAX_FILE) throw fail("Fichier trop lourd. Prenez une photo plutôt qu’un PDF, ou choisissez un PDF de moins de 700 Ko.");
  const id = rand(12);
  await run(c, "INSERT INTO files(id,mime,data) VALUES(?,?,?)", id, f.type, Buffer.from(await f.arrayBuffer()).toString("base64"));
  return id;
}
async function sendFile(c, id) {
  const f = id && (await get(c, "SELECT mime,data FROM files WHERE id=?", id));
  if (!f) return c.notFound();
  return c.body(Buffer.from(f.data, "base64"), 200, { "Content-Type": f.mime, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
}

// ---------- Formation ----------
async function modulesFor(c, uid) {
  const p = Object.fromEntries((await all(c, "SELECT module_id,best_score,passed FROM progress WHERE user_id=?", uid)).map((r) => [r.module_id, r]));
  let open = true;
  const modules = FORMATION.modules.map((m) => {
    const passed = !!p[m.id]?.passed, locked = !open;
    if (!passed) open = false;
    return { id: m.id, title: m.title, duree: m.duree, passed, locked, best_score: p[m.id]?.best_score ?? null };
  });
  return { c: FORMATION, modules };
}

// Statut global : vérifié seulement si l'acte est validé ET le pasteur a confirmé
async function refresh(c, id) {
  const u = await get(c, "SELECT acte_status a, pastor_status p, status st, email FROM users WHERE id=?", id);
  let s = u.a === "approved" && u.p === "confirmed" ? "verifie" : u.a === "rejected" || u.p === "rejected" ? "refuse" : "en_verification";
  if (s === "verifie") { const m = (await modulesFor(c, id)).modules; if (m.length && m.every((x) => x.passed)) s = "formation_validee"; }
  await run(c, "UPDATE users SET status=? WHERE id=?", s, id);
  if (s !== u.st) {
    await log(c, id, "statut", `${SL[u.st]} → ${SL[s]}`);
    const key = { verifie: "verifie", refuse: "refuse", formation_validee: "formation" }[s];
    if (key) notify(c, u.email, key);
  }
}

// Efface définitivement un membre : base de données et fichiers (acte de naissance, photo)
async function purgeUser(c, u, detail, actor = null) {
  const d = c.env.DB;
  await d.batch([
    ...["sessions", "progress", "password_resets", "events"].map((t) => d.prepare(`DELETE FROM ${t} WHERE user_id=?`).bind(u.id)),
    d.prepare("DELETE FROM contact_views WHERE viewer_id=? OR target_id=?").bind(u.id, u.id),
    d.prepare("DELETE FROM files WHERE id IN (?,?)").bind(u.acte_file || "", u.photo || ""),
    d.prepare("DELETE FROM users WHERE id=?").bind(u.id),
    d.prepare("INSERT INTO events(user_id,actor_id,type,detail) VALUES(NULL,?,?,?)").bind(actor, "suppression", detail), // aucune donnée personnelle conservée
  ]);
}

async function makeResetToken(c, userId, hours = 1) {
  const t = rand(24);
  await run(c, "INSERT INTO password_resets(token_hash,user_id,expires_at) VALUES(?,?,datetime('now',?))", await sha(t), userId, `+${hours} hour`);
  return `${new URL(c.req.url).origin}/reinitialiser/${t}`;
}

// ---------- Application ----------
const app = new Hono();
app.use("/api/*", async (c, next) => { await init(c.env); c.header("Cache-Control", "no-store"); await next(); });
app.onError((e, c) => (e.status ? c.json({ error: e.message }, e.status) : (console.error(e), c.json({ error: "Erreur du serveur." }, 500))));

app.post("/api/register", async (c) => {
  const f = await c.req.formData(), b = Object.fromEntries([...f].filter(([, v]) => typeof v === "string"));
  const required = ["username", "email", "password", "full_name", "gender", "birth_date", "church", "pastor_name", "pastor_contact"];
  const file = f.get("acte");
  if (required.some((k) => !str(b[k])) || !file || typeof file === "string" || !file.size)
    throw fail("Tous les champs et la photo de l’acte de naissance sont obligatoires.");
  if (!["homme", "femme"].includes(b.gender)) throw fail("Genre invalide.");
  if (b.password.length < 8) throw fail("Le mot de passe doit contenir au moins 8 caractères.");
  const bd = new Date(b.birth_date);
  if (isNaN(bd) || (Date.now() - bd) / 31557600000 < 18) throw fail("L’inscription est réservée aux personnes de 18 ans et plus.");
  const bg = str(b.blood_group, 3), rh = str(b.rhesus, 1);
  if (!["A", "B", "AB", "O"].includes(bg) || !["+", "-"].includes(rh)) throw fail("Indiquez votre groupe sanguin (A, B, AB ou O) et votre facteur rhésus (positif ou négatif).");
  if (!b.health_consent) throw fail("Vous devez accepter l’utilisation de votre groupe sanguin pour la compatibilité rhésus.");
  const fid = await saveFile(c, file);
  let id;
  try {
    id = (await run(c,
      `INSERT INTO users(username,email,phone,password_hash,full_name,gender,birth_date,church,pastor_name,pastor_contact,acte_file,blood_group,rhesus,health_consent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
      str(b.username, 60), str(b.email, 120).toLowerCase(), str(b.phone, 40) || null, await hashPw(c.env, b.password), str(b.full_name, 120), b.gender, b.birth_date,
      str(b.church, 150), str(b.pastor_name, 120), str(b.pastor_contact, 120), fid, bg, rh)).meta.last_row_id;
  } catch {
    await run(c, "DELETE FROM files WHERE id=?", fid);
    throw fail("Ce nom d’utilisateur ou cet e-mail est déjà utilisé.", 409);
  }
  await log(c, id, "inscription", `Compte créé (${str(b.church, 150)}, pasteur ${str(b.pastor_name, 120)})`);
  notify(c, str(b.email, 120).toLowerCase(), "inscription");
  return c.json({ ok: true });
});

app.post("/api/login", async (c) => {
  const { login = "", password = "" } = await body(c);
  const u = await get(c, "SELECT * FROM users WHERE email=? OR username=?", str(login, 120).toLowerCase(), str(login, 120));
  if (!u || !(await checkPw(String(password), u.password_hash))) throw fail("Identifiants incorrects.", 401);
  if (u.suspended) throw fail("Compte bloqué. Contactez l’équipe.", 403);
  const t = rand(24);
  await run(c, "INSERT INTO sessions(token,user_id) VALUES(?,?)", await sha(t), u.id);
  await run(c, "UPDATE users SET last_login=CURRENT_TIMESTAMP WHERE id=?", u.id);
  c.header("Set-Cookie", `sid=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`);
  return c.json(pub(u));
});

app.post("/api/logout", async (c) => {
  const t = sid(c);
  if (t) await run(c, "DELETE FROM sessions WHERE token=?", await sha(t));
  c.header("Set-Cookie", "sid=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax");
  return c.json({ ok: true });
});

// --- Mot de passe oublié ---
app.post("/api/forgot", async (c) => {
  const login = str((await body(c)).login, 120);
  const u = login && (await get(c, "SELECT * FROM users WHERE (email=? OR username=?) AND suspended=0", login.toLowerCase(), login));
  if (u && (await get(c, "SELECT COUNT(*) n FROM password_resets WHERE user_id=? AND created_at>datetime('now','-1 hour')", u.id)).n < 3) {
    notify(c, u.email, "reset", await makeResetToken(c, u.id));
    await log(c, u.id, "mot de passe", "Réinitialisation demandée");
  }
  return c.json({ ok: true }); // même réponse que le compte existe ou non
});
app.post("/api/reset", async (c) => {
  const { token = "", password = "" } = await body(c);
  if (String(password).length < 8) throw fail("Le mot de passe doit contenir au moins 8 caractères.");
  const r = await get(c, "SELECT user_id FROM password_resets WHERE token_hash=? AND used=0 AND expires_at>datetime('now')", await sha(String(token)));
  if (!r) throw fail("Ce lien n’est plus valide. Demandez-en un nouveau.");
  await run(c, "UPDATE users SET password_hash=? WHERE id=?", await hashPw(c.env, String(password)), r.user_id);
  await run(c, "UPDATE password_resets SET used=1 WHERE user_id=?", r.user_id);
  await run(c, "DELETE FROM sessions WHERE user_id=?", r.user_id);
  await log(c, r.user_id, "mot de passe", "Mot de passe réinitialisé");
  const who = await get(c, "SELECT email FROM users WHERE id=?", r.user_id);
  if (who) notify(c, who.email, "motdepasse");
  return c.json({ ok: true });
});

// --- Suppression définitive du compte par le membre ---
app.post("/api/account/delete", auth, async (c) => {
  const u = c.get("user"), b = await body(c);
  if (u.role !== "user") throw fail("Ce type de compte ne peut pas être supprimé ici.", 403);
  if (str(b.confirm).toUpperCase() !== "SUPPRIMER" || !(await checkPw(String(b.password || ""), u.password_hash)))
    throw fail("Mot de passe incorrect ou confirmation manquante (tapez SUPPRIMER).");
  await purgeUser(c, u, "Un membre a supprimé définitivement son compte");
  notify(c, u.email, "supprime");
  c.header("Set-Cookie", "sid=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax");
  return c.json({ ok: true });
});

app.get("/api/me", auth, (c) => c.json(pub(c.get("user"))));

// --- Formation ---
app.get("/api/formation", auth, needs(1), async (c) => c.json({ pass_mark: FORMATION.pass_mark, modules: (await modulesFor(c, c.get("user").id)).modules }));
async function findModule(c) {
  const { modules } = await modulesFor(c, c.get("user").id), m = FORMATION.modules.find((x) => x.id == c.req.param("id"));
  if (!m) throw fail("Module introuvable.", 404);
  if (modules.find((x) => x.id === m.id).locked) throw fail("Validez d’abord le module précédent.", 403);
  return m;
}
app.get("/api/formation/:id", auth, needs(1), async (c) => {
  const m = await findModule(c);
  return c.json({
    id: m.id, position: FORMATION.modules.indexOf(m) + 1, total: FORMATION.modules.length, title: m.title, refs: m.refs, duree: m.duree, intro: m.intro,
    sections: m.sections, retenir: m.retenir, reflexion: m.reflexion, quiz: m.quiz.map(({ q, options }) => ({ q, options })),
  });
});
app.post("/api/formation/:id/quiz", auth, needs(1), async (c) => {
  const u = c.get("user"), m = await findModule(c), a = (await body(c)).answers;
  if (!Array.isArray(a) || a.length !== m.quiz.length) throw fail("Répondez à toutes les questions.");
  const results = m.quiz.map((q, i) => a[i] === q.answer);
  const score = Math.round((100 * results.filter(Boolean).length) / results.length), passed = score >= FORMATION.pass_mark ? 1 : 0;
  await run(c, `INSERT INTO progress(user_id,module_id,best_score,passed) VALUES(?,?,?,?)
    ON CONFLICT(user_id,module_id) DO UPDATE SET best_score=MAX(best_score,excluded.best_score), passed=MAX(passed,excluded.passed)`, u.id, m.id, score, passed);
  await log(c, u.id, "quiz", `Module ${m.id} « ${m.title} » : ${score} % (${passed ? "réussi" : "échoué"})`);
  const done = (await modulesFor(c, u.id)).modules.every((x) => x.passed);
  if (done) {
    await run(c, "UPDATE users SET status='formation_validee' WHERE id=?", u.id);
    if (u.status !== "formation_validee") { await log(c, u.id, "statut", `${SL[u.status]} → ${SL.formation_validee}`); notify(c, u.email, "formation"); }
  }
  return c.json({ score, passed: !!passed, results, done });
});

// --- Profil, recherche, contacts ---
app.get("/api/profile", auth, needs(2), (c) => {
  const u = c.get("user");
  return c.json({
    id: u.id, username: u.username, church: u.church, has_photo: !!u.photo, age: Math.floor((Date.now() - new Date(u.birth_date)) / 31557600000),
    city: u.city, country: u.country, profession: u.profession, languages: u.languages, ministry: u.ministry, looking_for: u.looking_for, bio: u.bio,
    share_phone: u.share_phone, share_email: u.share_email, profile_done: !!(u.profile_done && u.rhesus), blood_group: u.blood_group, rhesus: u.rhesus, health_consent: !!u.health_consent_at,
  });
});
app.post("/api/profile", auth, needs(2), async (c) => {
  const u = c.get("user"), f = await c.req.formData(), v = (k, n = 150) => str(f.get(k), n);
  if (!v("city", 80) || !v("country", 80) || !v("bio", 1000)) throw fail("La ville, le pays et la présentation sont obligatoires.");
  const bg = v("blood_group", 3), rh = v("rhesus", 1);
  if (!["A", "B", "AB", "O"].includes(bg) || !["+", "-"].includes(rh)) throw fail("Indiquez votre groupe sanguin (A, B, AB ou O) et votre facteur rhésus (positif ou négatif).");
  if (!f.get("health_consent")) throw fail("Vous devez accepter l’utilisation de votre groupe sanguin pour la compatibilité rhésus.");
  const photo = f.get("photo");
  if (photo && typeof photo !== "string" && photo.size && !/^image\/(jpeg|png)$/.test(photo.type)) throw fail("La photo doit être au format JPG ou PNG.");
  const fid = await saveFile(c, photo);
  if (fid && u.photo) await run(c, "DELETE FROM files WHERE id=?", u.photo);
  await run(c, "UPDATE users SET city=?,country=?,profession=?,languages=?,ministry=?,looking_for=?,bio=?,blood_group=?,rhesus=?,health_consent_at=COALESCE(health_consent_at,datetime('now')),share_phone=?,share_email=?,profile_done=1,photo=COALESCE(?,photo) WHERE id=?",
    v("city", 80), v("country", 80), v("profession", 100), v("languages", 100), v("ministry"), v("looking_for", 500), v("bio", 1000), bg, rh,
    f.get("share_phone") ? 1 : 0, f.get("share_email") ? 1 : 0, fid, u.id);
  await log(c, u.id, "profil", u.profile_done ? "Profil mis à jour" : "Profil complété");
  return c.json({ ok: true });
});
// Photos : visibles seulement par les membres ayant terminé la formation, uniquement celles du genre opposé et compatibles
app.get("/api/photo/:id", auth, needs(2), profileReady, async (c) => {
  const u = c.get("user");
  const t = await get(c, `SELECT photo,gender,rhesus FROM users WHERE id=? AND photo IS NOT NULL AND (id=? OR (${VISIBLE} AND gender=?))`, c.req.param("id"), u.id, opposite(u));
  if (!t || (t.gender !== u.gender && rhMode(c.env) === "filter" && rhClash(u, t))) return c.notFound();
  return sendFile(c, t.photo);
});
app.get("/api/rencontres", auth, needs(2), profileReady, async (c) => {
  const u = c.get("user"), mode = rhMode(c.env), q = c.req.query(), age = "CAST((julianday('now')-julianday(birth_date))/365.25 AS INTEGER)", args = [opposite(u)];
  let sql = `SELECT id,username,${age} AS age,church,city,country,profession,languages,ministry,bio,looking_for,rhesus,(photo IS NOT NULL) AS has_photo FROM users WHERE ${VISIBLE} AND gender=?`;
  if (mode === "filter" && u.gender === "femme" && u.rhesus === "-") sql += " AND rhesus!='+'";
  if (mode === "filter" && u.gender === "homme" && u.rhesus === "+") sql += " AND rhesus!='-'";
  if (+q.min_age) { sql += ` AND ${age}>=?`; args.push(+q.min_age); }
  if (+q.max_age) { sql += ` AND ${age}<=?`; args.push(+q.max_age); }
  if (q.country) { sql += " AND country LIKE ?"; args.push(`%${str(q.country, 40)}%`); }
  if (q.city) { sql += " AND city LIKE ?"; args.push(`%${str(q.city, 40)}%`); }
  const rows = await all(c, sql + " ORDER BY id DESC LIMIT 50", ...args);
  // Le groupe sanguin des autres membres n'est jamais envoyé au navigateur : seulement un avertissement en mode « warn »
  return c.json(rows.map(({ rhesus, ...r }) => ({ ...r, rh_warning: mode === "warn" && rhClash(u, { gender: opposite(u), rhesus }) })));
});
// Contacts libres, avec une limite de nouveaux contacts par jour contre le harcèlement
app.get("/api/rencontres/:id/contact", auth, needs(2), profileReady, async (c) => {
  const u = c.get("user"), id = c.req.param("id");
  const t = await get(c, `SELECT username,phone,email,share_phone,share_email,gender,rhesus FROM users WHERE id=? AND ${VISIBLE} AND gender=?`, id, opposite(u));
  if (!t || (rhMode(c.env) === "filter" && rhClash(u, t))) return c.notFound();
  if (!(await get(c, "SELECT 1 x FROM contact_views WHERE viewer_id=? AND target_id=?", u.id, id))) {
    const n = (await get(c, "SELECT COUNT(*) n FROM contact_views WHERE viewer_id=? AND at>=date('now')", u.id)).n;
    if (n >= MAX_NEW_CONTACTS_PER_DAY) throw fail(`Vous avez atteint la limite de ${MAX_NEW_CONTACTS_PER_DAY} nouveaux contacts par jour. Revenez demain.`, 429);
    await run(c, "INSERT INTO contact_views(viewer_id,target_id) VALUES(?,?)", u.id, id);
    await log(c, u.id, "contact", `A consulté le contact de ${t.username}`);
  }
  return c.json({ phone: t.share_phone ? t.phone : null, email: t.share_email ? t.email : null });
});

// --- Administration ---
app.get("/api/admin/acte/:id", auth, can("valider_actes"), async (c) => sendFile(c, (await get(c, "SELECT acte_file FROM users WHERE id=?", c.req.param("id")))?.acte_file));
app.post("/api/admin/acte/:id", auth, can("valider_actes"), async (c) => {
  const id = c.req.param("id"), ok = (await body(c)).decision === "yes";
  await run(c, "UPDATE users SET acte_status=? WHERE id=?", ok ? "approved" : "rejected", id);
  await log(c, id, "acte", ok ? "Acte de naissance validé" : "Acte de naissance refusé", c.get("user").id);
  await refresh(c, id);
  return c.json({ ok: true });
});
app.post("/api/admin/pasteur/:id", auth, can("valider_pasteurs"), async (c) => {
  const id = c.req.param("id"), b = await body(c), ok = b.decision === "yes", note = str(b.note);
  await run(c, "UPDATE users SET pastor_status=?, pastor_note=? WHERE id=?", ok ? "confirmed" : "rejected", note, id);
  await log(c, id, "pasteur", (ok ? "Le pasteur confirme" : "Le pasteur refuse") + (note ? ` (${note})` : ""), c.get("user").id);
  await refresh(c, id);
  return c.json({ ok: true });
});

app.get("/api/admin/stats", auth, can("voir_comptes"), async (c) => {
  const n = async (w) => (await get(c, `SELECT COUNT(*) n FROM users WHERE role='user'${w ? " AND " + w : ""}`)).n;
  return c.json({
    total: await n(), en_verification: await n("status='en_verification'"), verifie: await n("status='verifie'"), formation_validee: await n("status='formation_validee'"),
    refuse: await n("status='refuse'"), suspendus: await n("suspended=1"), hommes: await n("gender='homme'"), femmes: await n("gender='femme'"),
    actes_en_attente: await n("acte_status='pending'"), pasteurs_en_attente: await n("pastor_status='pending'"),
    profils_visibles: await n("status='formation_validee' AND profile_done=1 AND suspended=0 AND rhesus IS NOT NULL"), nouveaux_7j: await n("created_at>=datetime('now','-7 day')"),
  });
});

app.get("/api/admin/users", auth, can("voir_comptes"), async (c) => {
  const q = c.req.query(), args = [];
  let w = "role='user'";
  if (q.status) { w += " AND status=?"; args.push(q.status); }
  if (q.filter === "todo") w += " AND (acte_status='pending' OR pastor_status='pending')";
  if (q.filter === "suspended") w += " AND suspended=1";
  if (q.q) { w += " AND (username LIKE ? OR full_name LIKE ? OR email LIKE ? OR church LIKE ? OR pastor_name LIKE ?)"; args.push(...Array(5).fill(`%${str(q.q, 40)}%`)); }
  const sql = `SELECT id,username,full_name,gender,birth_date,email,phone,church,status,acte_status,pastor_status,suspended,created_at,last_login,
    (SELECT COUNT(*) FROM progress p WHERE p.user_id=users.id AND p.passed=1) AS modules_ok FROM users WHERE ${w} ORDER BY id DESC LIMIT 200`;
  return c.json({ users: await all(c, sql, ...args), modules_total: FORMATION.modules.length });
});

app.get("/api/admin/users/:id", auth, can("voir_comptes"), async (c) => {
  const u = await get(c, "SELECT * FROM users WHERE id=? AND role='user'", c.req.param("id"));
  if (!u) return c.notFound();
  const { password_hash, acte_file, photo, permissions, ...info } = u, { c: cnt, modules } = await modulesFor(c, u.id);
  return c.json({
    ...info, has_acte: !!acte_file,
    modules: cnt.modules.map((m) => { const st = modules.find((x) => x.id === m.id); return { id: m.id, title: m.title, best_score: st.best_score, passed: st.passed }; }),
    events: await all(c, "SELECT e.at,e.type,e.detail,a.username AS actor FROM events e LEFT JOIN users a ON a.id=e.actor_id WHERE e.user_id=? ORDER BY e.id DESC LIMIT 200", u.id),
    consulted: await all(c, "SELECT x.username,v.at FROM contact_views v JOIN users x ON x.id=v.target_id WHERE v.viewer_id=? ORDER BY v.at DESC", u.id),
    consulted_by: (await get(c, "SELECT COUNT(*) n FROM contact_views WHERE target_id=?", u.id)).n,
  });
});

const memberOr404 = async (c) => (await get(c, "SELECT * FROM users WHERE id=? AND role='user'", c.req.param("id"))) || Promise.reject(fail("Compte introuvable.", 404));
app.post("/api/admin/users/:id/suspend", auth, can("gerer_statuts"), async (c) => {
  const t = await memberOr404(c), b = await body(c), on = b.suspend ? 1 : 0, reason = str(b.reason);
  if (on && !reason) throw fail("Indiquez le motif du blocage.");
  await run(c, "UPDATE users SET suspended=?, suspend_reason=? WHERE id=?", on, on ? reason : null, t.id);
  if (on) await run(c, "DELETE FROM sessions WHERE user_id=?", t.id);
  await log(c, t.id, on ? "blocage" : "déblocage", reason, c.get("user").id);
  notify(c, t.email, on ? "bloque" : "debloque");
  return c.json({ ok: true });
});
app.post("/api/admin/users/:id/note", auth, can("voir_comptes"), async (c) => {
  const t = await memberOr404(c), text = str((await body(c)).text, 500);
  if (!text) throw fail("La note est vide.");
  await log(c, t.id, "note", text, c.get("user").id);
  return c.json({ ok: true });
});
app.post("/api/admin/users/:id/reset-link", auth, can("reinitialiser_mdp"), async (c) => {
  const t = await memberOr404(c);
  await log(c, t.id, "mot de passe", "Lien de réinitialisation généré (valable 24 h)", c.get("user").id);
  return c.json({ link: await makeResetToken(c, t.id, 24) });
});
app.post("/api/admin/users/:id/delete", auth, adminOnly, async (c) => {
  const u = await memberOr404(c), b = await body(c), reason = str(b.reason);
  if (!reason) throw fail("Indiquez le motif de la suppression.");
  if (str(b.confirm) !== u.username) throw fail("Tapez le nom d’utilisateur du membre pour confirmer.");
  await purgeUser(c, u, `Compte supprimé par l’administrateur (motif : ${reason})`, c.get("user").id);
  notify(c, u.email, "supprimeAdmin");
  return c.json({ ok: true });
});

app.get("/api/admin/journal", auth, can("voir_journal"), async (c) => c.json(await all(c,
  `SELECT e.at,e.type,e.detail,u.id AS user_id,u.username,a.username AS actor FROM events e
   LEFT JOIN users u ON u.id=e.user_id LEFT JOIN users a ON a.id=e.actor_id ORDER BY e.id DESC LIMIT 200`)));

// Collaborateurs : seul l'administrateur crée les comptes et attribue les droits
const cleanPerms = (p) => JSON.stringify((Array.isArray(p) ? p : []).filter((x) => PERMS.some((y) => y.id === x)));
app.get("/api/admin/staff", auth, adminOnly, async (c) =>
  c.json({ perms: PERMS, staff: (await all(c, "SELECT id,username,full_name,email,permissions,suspended,created_at,last_login FROM users WHERE role='staff' ORDER BY id")).map((t) => ({ ...t, permissions: JSON.parse(t.permissions || "[]") })) }));
app.post("/api/admin/staff", auth, adminOnly, async (c) => {
  const b = await body(c);
  if (!["username", "email", "full_name", "password"].every((k) => str(b[k])) || String(b.password).length < 8)
    throw fail("Nom d’utilisateur, nom complet, e-mail et mot de passe (8 caractères minimum) sont obligatoires.");
  let id;
  try {
    id = (await run(c, "INSERT INTO users(username,email,password_hash,full_name,role,status,permissions) VALUES(?,?,?,?,'staff','verifie',?)",
      str(b.username, 60), str(b.email, 120).toLowerCase(), await hashPw(c.env, String(b.password)), str(b.full_name, 120), cleanPerms(b.permissions))).meta.last_row_id;
  } catch { throw fail("Ce nom d’utilisateur ou cet e-mail est déjà utilisé.", 409); }
  await log(c, id, "collaborateur", "Compte collaborateur créé", c.get("user").id);
  return c.json({ ok: true });
});
app.post("/api/admin/staff/:id", auth, adminOnly, async (c) => {
  const t = await get(c, "SELECT id FROM users WHERE id=? AND role='staff'", c.req.param("id")), b = await body(c);
  if (!t) throw fail("Collaborateur introuvable.", 404);
  if (b.password && String(b.password).length < 8) throw fail("Le mot de passe doit contenir au moins 8 caractères.");
  try {
    await run(c, "UPDATE users SET full_name=COALESCE(?,full_name), email=COALESCE(?,email), permissions=?, suspended=? WHERE id=?",
      str(b.full_name, 120) || null, str(b.email, 120).toLowerCase() || null, cleanPerms(b.permissions), b.suspended ? 1 : 0, t.id);
  } catch { throw fail("Cet e-mail est déjà utilisé.", 409); }
  if (b.password) await run(c, "UPDATE users SET password_hash=? WHERE id=?", await hashPw(c.env, String(b.password)), t.id);
  if (b.password || b.suspended) await run(c, "DELETE FROM sessions WHERE user_id=?", t.id);
  await log(c, t.id, "collaborateur", `Droits mis à jour : ${JSON.parse(cleanPerms(b.permissions)).join(", ") || "aucun"}${b.suspended ? " (compte bloqué)" : ""}`, c.get("user").id);
  return c.json({ ok: true });
});

export default app;
