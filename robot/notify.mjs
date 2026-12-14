// Robot de notifications de « Tâches de l'appart ».
// Lancé par GitHub Actions toutes les 5 minutes. Il lit les tâches dans Firestore et envoie :
//  - une notification à la personne à qui une nouvelle tâche est attribuée ;
//  - un rappel à l'heure d'une tâche ;
//  - un récapitulatif des tâches du jour à 9 h.
// Le dépôt est public : on n'écrit jamais dans les journaux le contenu des tâches ni la phrase secrète.
import webpush from "web-push";

const PROJECT = "teamtask-1003";
const API_KEY = "AIzaSyA1OT2WQlPTyUlIg5sgZSa1Q7Uoh7P28rk";
const BASE = process.env.FIRESTORE_BASE || `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const HOME = (process.env.HOME_CODE || "").trim().toLowerCase().replace(/\s+/g, " ");
const NOW = process.env.NOW ? new Date(process.env.NOW) : new Date();

if (HOME.length < 12) {
  console.log("En attente : ajoutez le secret HOME_CODE (phrase secrète) dans les réglages GitHub.");
  process.exit(0);
}
const root = `${BASE}/foyers/${encodeURIComponent(HOME)}`;
const k = `key=${API_KEY}`;

// ---------- Firestore (API REST) ----------
const dec = v => {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(dec);
  if ("mapValue" in v) { const o = {}; for (const [n, x] of Object.entries(v.mapValue.fields || {})) o[n] = dec(x); return o; }
  return null;
};
async function list(col) {
  const out = []; let tok = "";
  do {
    const r = await fetch(`${root}/${col}?pageSize=300&${k}${tok ? "&pageToken=" + encodeURIComponent(tok) : ""}`);
    if (!r.ok) throw new Error(`Lecture ${col} impossible (${r.status})`);
    const j = await r.json();
    for (const d of j.documents || []) { const o = dec({ mapValue: { fields: d.fields || {} } }); o.id = d.name.split("/").pop(); out.push(o); }
    tok = j.nextPageToken || "";
  } while (tok);
  return out;
}
async function getVapid() {
  const r = await fetch(`${root}/meta/vapid?${k}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Lecture de la clé impossible (${r.status})`);
  const v = dec({ mapValue: { fields: (await r.json()).fields || {} } });
  return v.publicKey && v.privateKey ? v : null;
}
async function getState() {
  const r = await fetch(`${root}/meta/notifs?${k}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Lecture de l'état impossible (${r.status})`);
  const j = await r.json();
  try { return JSON.parse(dec(j.fields.state)); } catch { return null; }
}
async function saveState(s) {
  const r = await fetch(`${root}/meta/notifs?${k}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ fields: { state: { stringValue: JSON.stringify(s) }, updatedAt: { integerValue: String(Date.now()) } } })
  });
  if (!r.ok) throw new Error(`Écriture de l'état impossible (${r.status})`);
}
const delDoc = (col, id) => fetch(`${root}/${col}/${encodeURIComponent(id)}?${k}`, { method: "DELETE" });

// ---------- dates (heure de Paris) ----------
const pad = n => String(n).padStart(2, "0");
const key = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const parse = s => { const [a, b, c] = s.split("-").map(Number); return new Date(a, b - 1, c); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const sow = d => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return addDays(x, -((x.getDay() + 6) % 7)); };
function paris(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(date).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), hour: Number(p.hour) };
}
const now = paris(NOW), today = now.day, tomorrow = key(addDays(parse(today), 1)), yesterday = key(addDays(parse(today), -1));
const toMin = t => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
const fmtTime = t => t ? String(t).replace(":", "h") : "";
const DL = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const DS = ["Dim", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam"];
const ML = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const NAME = { marty: "Marty", alise: "Alisée" };

// même règle de répétition que dans l'appli
function occurs(t, day) {
  if (!t || !t.date) return false;
  if (t.type !== "recurring") return t.date === day;
  if (day < t.date) return false;
  const d = parse(day);
  if (t.freq === "daily") return true;
  if (t.freq === "weekly") {
    if (!Array.isArray(t.days) || !t.days.includes(d.getDay())) return false;
    const n = Math.max(1, (t.interval | 0) || 1);
    const w = Math.round((sow(d) - sow(parse(t.date))) / (7 * 864e5));
    return w % n === 0;
  }
  if (t.freq === "monthly") { const s = parse(t.date).getDate(); const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); return d.getDate() === Math.min(s, last); }
  return false;
}
const isDone = (t, day) => !!(t.done && t.done[day]);
const people = who => who === "marty" || who === "alise" ? [who] : ["marty", "alise"];
function when(t) {
  if (t.type === "recurring") {
    if (t.freq === "daily") return "tous les jours" + (t.time ? " à " + fmtTime(t.time) : "");
    if (t.freq === "monthly") return "le " + parse(t.date).getDate() + " de chaque mois";
    const ds = (t.days || []).slice().sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    const n = Math.max(1, (t.interval | 0) || 1);
    const base = ds.length === 1 ? "chaque " + DL[ds[0]] : ds.map(x => DS[x]).join(", ");
    return (n > 1 ? `toutes les ${n} semaines · ` : "") + base + (t.time ? " à " + fmtTime(t.time) : "");
  }
  const d = parse(t.date);
  const day = t.date === today ? "aujourd'hui" : t.date === tomorrow ? "demain" : `${DL[d.getDay()]} ${d.getDate()} ${ML[d.getMonth()]}`;
  return day + (t.time ? " à " + fmtTime(t.time) : "");
}

// ---------- envoi ----------
let sent = 0, failed = 0, removed = 0;
async function send(subs, person, msg) {
  for (const s of subs.filter(x => x.who === person)) {
    let sub; try { sub = JSON.parse(s.sub); } catch { continue; }
    try { await webpush.sendNotification(sub, JSON.stringify(msg), { TTL: 6 * 3600, urgency: "high" }); sent++; }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { await delDoc("push", s.id); removed++; }
      else { failed++; console.error("Échec d'envoi :", e.statusCode || e.message); }
    }
  }
}

async function main() {
  const vapid = await getVapid();
  if (!vapid) { console.log("Aucun téléphone n'a encore activé les notifications."); return; }
  webpush.setVapidDetails("mailto:veqhzip@users.noreply.github.com", vapid.publicKey, vapid.privateKey);
  const [tasks, subs, stateRaw] = await Promise.all([list("tasks"), list("push"), getState()]);
  const first = !stateRaw;
  const state = stateRaw || { seen: [], sent: {}, lastDigest: "" };
  const seen = new Set(state.seen || []);
  state.sent = state.sent || {};

  // 1) nouvelles tâches -> la personne à qui elles sont attribuées
  if (!first) {
    for (const t of tasks.filter(t => !seen.has(t.id) && t.title)) {
      const by = t.createdBy && NAME[t.createdBy] ? t.createdBy : "";
      for (const p of people(t.who).filter(p => p !== by)) {
        await send(subs, p, {
          title: by ? `${NAME[by]} t'a ajouté une tâche` : "Nouvelle tâche pour toi",
          body: `${t.title} · ${when(t)}`, tag: "new-" + t.id
        });
      }
    }
  }

  // 2) rappels à l'heure de la tâche (fenêtre d'une heure, car GitHub peut prendre du retard)
  for (const t of tasks) {
    if (!t.time || !t.title || !occurs(t, today) || isDone(t, today)) continue;
    const tm = toMin(t.time), id = `${t.id}|${today}`;
    if (now.min < tm || now.min - tm > 60 || state.sent[id]) continue;
    state.sent[id] = 1;
    if (t.createdAt) { const c = paris(new Date(t.createdAt)); if (c.day === today && c.min >= tm) continue; } // créée après l'heure : inutile
    for (const p of people(t.who)) await send(subs, p, { title: "C'est l'heure", body: `${t.title} · ${fmtTime(t.time)}`, tag: "rem-" + id });
  }

  // 3) récapitulatif du jour à 9 h (envoyé entre 9 h et midi si GitHub est en retard)
  if (now.hour >= 9 && now.hour < 12 && state.lastDigest !== today) {
    state.lastDigest = today;
    for (const p of ["marty", "alise"]) {
      const l = tasks.filter(t => t.title && occurs(t, today) && !isDone(t, today) && people(t.who).includes(p))
        .sort((a, b) => (a.time || "99") < (b.time || "99") ? -1 : 1);
      if (!l.length) continue;
      const names = l.slice(0, 4).map(t => (t.time ? fmtTime(t.time) + " " : "") + t.title).join(", ") + (l.length > 4 ? "…" : "");
      await send(subs, p, { title: l.length > 1 ? `${l.length} tâches aujourd'hui` : "1 tâche aujourd'hui", body: names, tag: "digest-" + today });
    }
  }

  state.seen = tasks.map(t => t.id);
  for (const id of Object.keys(state.sent)) { const d = id.split("|").pop(); if (d !== today && d !== yesterday) delete state.sent[id]; }
  await saveState(state);
  console.log(`OK · ${tasks.length} tâches · ${subs.length} appareils · ${sent} envoyées · ${failed} échecs · ${removed} appareils retirés${first ? " · première exécution" : ""}`);
}
main().catch(e => { console.error(e.message); process.exit(1); });
