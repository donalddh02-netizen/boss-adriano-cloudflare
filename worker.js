// Boss Adriano - Worker Cloudflare, matchs reels uniquement
const CSV_LEAGUES = [
  ["E0", "Premier League"], ["E1", "Championship"],
  ["SP1", "Liga"], ["SP2", "Liga 2"],
  ["I1", "Serie A"], ["I2", "Serie B"],
  ["D1", "Bundesliga"], ["D2", "Bundesliga 2"],
  ["F1", "Ligue 1"], ["F2", "Ligue 2"],
  ["N1", "Eredivisie"], ["P1", "Primeira Liga"]
];

const HELP = [
  "Salut, c'est Adriano.",
  "",
  "Je suis la pour le foot reel : les matchs a venir, la forme des equipes, et mon avis sur ce que j'aurais joue.",
  "",
  "Demande-moi par exemple : les matchs de demain, ou la forme du Real Madrid.",
  "",
  "Je lis des statistiques et des resultats, je ne devine pas l'avenir : aucun pari n'est sur."
].join("\n");

const MENU = { inline_keyboard: [
  [{ text: "Matchs a venir", callback_data: "/matchs" }, { text: "Aide", callback_data: "/aide" }]
] };

async function tg(env, method, payload) {
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return r.json().catch(() => ({}));
}

function send(env, chat_id, text, markup, html) {
  const p = { chat_id, text, disable_web_page_preview: true };
  if (markup) p.reply_markup = markup;
  if (html !== false) p.parse_mode = "HTML";
  return tg(env, "sendMessage", p);
}

function kbReply(rows) {
  return { keyboard: rows, resize_keyboard: true, one_time_keyboard: false, is_persistent: true };
}

const KB_TIPS = kbReply([
  [{ text: "\uD83C\uDFAF 1X2" }, { text: "\u26BD Plus/Moins 2,5" }],
  [{ text: "\uD83D\uDEE1\uFE0F Double chance" }, { text: "\uD83E\uDD45 Les deux marquent" }],
  [{ text: "\uD83D\uDD22 Score exact" }],
  [{ text: "\uD83C\uDFE0 Menu" }]
]);
const KB_MAIN = kbReply([
  [{ text: "\u26BD Matchs du jour" }, { text: "\uD83C\uDFAF Pronostics du jour" }],
  [{ text: "\uD83C\uDFC6 Ligues" }, { text: "\uD83D\uDCCA Forme d'une equipe" }],
  [{ text: "\uD83C\uDFE0 Menu" }]
]);

function esc(t) {
  return String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function bar(pct) {
  const n = Math.max(0, Math.min(10, Math.round((Number(pct) || 0) / 10)));
  return "\u25B0".repeat(n) + "\u25B1".repeat(10 - n);
}

async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS fixtures (id TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, ts TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS played (id TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, hs INTEGER, as_ INTEGER, ts TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tips (id TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, ts TEXT, pick TEXT, prob INTEGER, over INTEGER, lh REAL, la REAL, created TEXT, src TEXT, tip TEXT)")
  ]);
  try { await env.DB.prepare("ALTER TABLE tips ADD COLUMN src TEXT").run(); } catch (e) {}
  try { await env.DB.prepare("ALTER TABLE tips ADD COLUMN tip TEXT").run(); } catch (e) {}
}

async function refreshData(env, log, withResults) {
  const trace = log || [];
  try { await ensureSchema(env); } catch (e) { trace.push("schema: " + String(e && e.message || e)); }

  if (withResults) for (const [code, name] of CSV_LEAGUES) {
    try {
      const r = await fetch("https://www.football-data.co.uk/mmz4281/2627/" + code + ".csv");
      const t = await r.text();
      const lines = t.split("\n");
      const stmts = [];
      for (let i = 1; i < lines.length; i++) {
        const c = lines[i].split(",");
        if (c.length < 7) continue;
        const hg = c[5], ag = c[6];
        if (!hg || !ag || isNaN(Number(hg)) || isNaN(Number(ag))) continue;
        const parts = (c[1] || "").split("/");
        if (parts.length !== 3) continue;
        const ts = parts[2] + "-" + parts[1].padStart(2, "0") + "-" + parts[0].padStart(2, "0") + "T" + (c[2] || "00:00");
        const id = name + "|" + ts + "|" + (c[3] || "") + "|" + (c[4] || "");
        stmts.push(env.DB.prepare("INSERT OR REPLACE INTO played (id, league, home, away, hs, as_, ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(id, name, c[3] || "", c[4] || "", Number(hg), Number(ag), ts));
      }
      for (let i = 0; i < stmts.length; i += 60) {
        await env.DB.batch(stmts.slice(i, i + 60));
      }
      trace.push(name + " csv " + r.status + " matchs=" + stmts.length);
    } catch (e) { trace.push(name + " csv erreur: " + String(e && e.message || e)); }
  }

  try {
    const rt = await fetch("https://tejtips.com/upcoming-matches", { headers: { "user-agent": "Mozilla/5.0" } });
    const html = await rt.text();
    const months = { jan: 1, fev: 2, "fév": 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12 };
    const blocks = html.split('<article class="tt-match');
    const stmts = [];
    for (const bl of blocks.slice(1)) {
      const id = (bl.match(/match=(\d+)/) || [])[1];
      let label = (bl.match(/aria-label="([^"]+)"/) || [])[1] || "";
      label = label.split(/\s+[\u2014\u2013-]\s+/)[0].trim();
      if (!id || label.indexOf(" vs ") < 0) continue;
      const pair = label.split(" vs ");
      const comp = (bl.match(/tt-match__comp">([^<]+)</) || [])[1] || "Football";
      const tm = bl.match(/tt-match__tip">\s*<span>([^<]*)<b>([^<]+)<\/b>/);
      const tip = tm ? (tm[1].replace("Mais de:", "Plus de").replace("Abaixo de:", "Moins de").replace("Resultado Final:", "Resultat").trim() + " " + tm[2].trim()) : "";
      const dm = bl.match(/tt-match__date">(\d{1,2})\s*([A-Za-zÀ-ÿ]{3,4})</) || [];
      const day = String(dm[1] || "01").padStart(2, "0");
      const mon = months[(dm[2] || "jan").toLowerCase()] || 1;
      const ts = "2026-" + String(mon).padStart(2, "0") + "-" + day + "T00:00";
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO fixtures (id, league, home, away, ts) VALUES (?, ?, ?, ?, ?)")
        .bind("T|" + id, comp.trim(), pair[0].trim(), pair[1].trim(), ts));
      if (tip) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO tips (id, league, home, away, ts, pick, prob, over, lh, la, created, src, tip) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, 'tejtips', ?)")
        .bind("T|" + id, comp.trim(), pair[0].trim(), pair[1].trim(), ts, new Date().toISOString(), tip));
    }
    for (let i = 0; i < stmts.length; i += 60) await env.DB.batch(stmts.slice(i, i + 60));
    trace.push("matchs du jour " + rt.status + " n=" + stmts.length);
  } catch (e) { trace.push("matchs erreur: " + String(e && e.message || e)); }

  try {
    const fbx = await fetch("https://cdn.jsdelivr.net/gh/donalddh02-netizen/boss-adriano-cloudflare@main/forebet.json", { headers: { "cache-control": "no-cache" } });
    if (fbx.status === 200) {
      const list = await fbx.json();
      const st = [];
      for (const it of (list || [])) {
        if (!it || !it.home || !it.away) continue;
        const id = "B|" + it.id;
        const ts = it.ts || "2026-01-01T00:00";
        st.push(env.DB.prepare("INSERT OR REPLACE INTO fixtures (id, league, home, away, ts) VALUES (?, ?, ?, ?, ?)")
          .bind(id, it.league || "Football", it.home, it.away, ts));
        if (it.tip) st.push(env.DB.prepare("INSERT OR REPLACE INTO tips (id, league, home, away, ts, pick, prob, over, lh, la, created, src, tip) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?, 'forebet', ?)")
          .bind(id, it.league || "Football", it.home, it.away, ts, it.prob || null, new Date().toISOString(), it.tip));
      }
      for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
      trace.push("pronostics externes n=" + (list || []).length);
    } else {
      trace.push("pronostics externes statut=" + fbx.status);
    }
  } catch (e) { trace.push("pronostics externes erreur: " + String(e && e.message || e)); }

  try {
    const cur = await env.DB.prepare("SELECT COUNT(*) AS n FROM fixtures").first();
    if (!cur.n) {
      const rf = await fetch("https://www.football-data.co.uk/fixtures.csv");
      const tf = await rf.text();
      const lf = tf.split("\n");
      const stmts = [];
      for (let i = 1; i < lf.length; i++) {
        const c = lf[i].replace(/\r/g, "").split(",");
        if (c.length < 5) continue;
        const parts = (c[1] || "").split("/");
        if (parts.length !== 3) continue;
        const ts = parts[2] + "-" + parts[1].padStart(2, "0") + "-" + parts[0].padStart(2, "0") + "T" + (c[2] || "00:00");
        stmts.push(env.DB.prepare("INSERT OR REPLACE INTO fixtures (id, league, home, away, ts) VALUES (?, ?, ?, ?, ?)")
          .bind("F|" + c[0] + "|" + ts + "|" + c[3] + "|" + c[4], (CSV_LEAGUES.find((x) => x[0] === c[0]) || [c[0], c[0]])[1], c[3] || "", c[4] || "", ts));
      }
      for (let i = 0; i < stmts.length; i += 60) await env.DB.batch(stmts.slice(i, i + 60));
      trace.push("repli calendrier n=" + stmts.length);
    }
  } catch (e) { trace.push("repli erreur: " + String(e && e.message || e)); }

  return trace;
}

async function upcoming(env, limit) {
  const { results } = await env.DB.prepare("SELECT league, home, away, ts FROM fixtures ORDER BY ts ASC LIMIT ?").bind(limit).all();
  return results || [];
}

function fmt(ts) {
  const d = new Date(ts.endsWith("Z") ? ts : ts + "Z");
  const withTime = !String(ts).includes("T00:00");
  if (!withTime) return d.toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "short" });
  const day = d.toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "short" });
  const hh = String((d.getUTCHours() + 1) % 24).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return day + " a " + hh + "h" + mm;
}

async function listMatches(env) {
  let rows = await upcoming(env, 12);
  if (!rows.length) { await refreshData(env); rows = await upcoming(env, 12); }
  if (!rows.length) return "Je n'ai pas encore de matchs en base, redemande dans un instant.";
  return rows.map((r) => "- " + r.home + " - " + r.away + " (" + r.league + ", " + fmt(r.ts) + ")").join("\n");
}

async function analyzePair(env, home, away) {
  const h = await teamForm(env, home);
  const a = await teamForm(env, away);
  if (!h || !a) return null;
  return predictFromForm(h, a);
}


async function verdictFor(env, row, tip) {
  if (!tip) return null;
  try {
    const list = await env.DB.prepare("SELECT home, away, hs, as_ FROM played WHERE league = ? ORDER BY ts DESC LIMIT 400").bind(row.league || "").all().then((r) => r.results || []);
    const nh = norm(row.home).slice(0, 6), na = norm(row.away).slice(0, 6);
    const hit = list.find((x) => norm(x.home).indexOf(nh) === 0 && norm(x.away).indexOf(na) === 0);
    if (!hit) return null;
    const score = hit.hs + "-" + hit.as_;
    const total = hit.hs + hit.as_;
    let ok = null;
    if (/Plus de 1[.,]5/i.test(tip)) ok = total > 1;
    else if (/Plus de 2[.,]5/i.test(tip)) ok = total > 2;
    else if (/Plus de 3[.,]5/i.test(tip)) ok = total > 3;
    else if (/Moins de 3[.,]5/i.test(tip)) ok = total < 3;
    else if (/Moins de 2[.,]5/i.test(tip)) ok = total < 2;
    else if (/1X/i.test(tip)) ok = hit.hs >= hit.as_;
    else if (/X2/i.test(tip)) ok = hit.as_ >= hit.hs;
    else if (/Victoire a domicile|Resultat 1\b/i.test(tip)) ok = hit.hs > hit.as_;
    else if (/Victoire a l exterieur|Resultat 2\b/i.test(tip)) ok = hit.as_ > hit.hs;
    else if (/Match nul|Resultat X\b/i.test(tip)) ok = hit.hs === hit.as_;
    return { score, ok };
  } catch (e) { return null; }
}

function norm(t) {
  return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

function countryOf(name) {
  const n = String(name || "");
  const map = {
    "Premier League": "Angleterre", "Championship": "Angleterre",
    "Liga": "Espagne", "Liga 2": "Espagne",
    "Serie A": "Italie", "Serie B": "Italie",
    "Bundesliga": "Allemagne", "Bundesliga 2": "Allemagne",
    "Ligue 1": "France", "Ligue 2": "France",
    "Eredivisie": "Pays-Bas", "Primeira Liga": "Portugal"
  };
  if (map[n]) return map[n];
  const first = n.split(" ")[0];
  const known = ["Allemagne", "Angleterre", "Espagne", "Italie", "France", "Portugal", "Pays-Bas", "Belgique", "Turquie", "Maroc", "Autriche", "Roumanie", "Arabie", "Afrique", "Ecosse", "Grece", "Suisse", "Danemark", "Suede", "Pologne", "Bresil", "Argentine", "Mexique", "Etats-Unis", "Japon", "Chine", "Egypte", "Algerie", "Tunisie", "Cameroun", "Ghana", "Nigeria", "Inde", "Australie", "Russie", "Ukraine", "Croatie", "Serbie", "Bulgarie", "Hongrie", "Slovaquie", "Slovenie", "Israel", "Chypre", "Finlande", "Islande", "Irlande", "Coree", "Thailande", "Indonesie", "Malaisie", "Vietnam", "Qatar", "Emirats", "feminin"];
  if (known.indexOf(first) >= 0) return first;
  return "Autres";
}

function marketRe(kind) {
  if (kind === "1x2") return /Victoire|Resultat|Match nul|1X2|\b1\b.*\bX\b/i;
  if (kind === "ou25") return /Plus de|Moins de|\+2[.,]5|-2[.,]5/i;
  if (kind === "dc") return /1X|X2|12\b|Double chance/i;
  if (kind === "btts") return /deux equipes|deux marquent|BTTS|Les deux/i;
  if (kind === "score") return /score prevu|score exact/i;
  return null;
}

async function marketList(env, kind) {
  const rows = await env.DB.prepare("SELECT league, home, away, ts, tip FROM tips WHERE ts >= strftime('%Y-%m-%dT%H:%M','now','-3 hours') ORDER BY league ASC, ts ASC LIMIT 400").all().then((r) => r.results || []);
  const re = marketRe(kind);
  let list = rows.filter((r) => r.tip && re && re.test(r.tip));
  if (kind === "score") {
    list = list.map((r) => {
      const m = String(r.tip).match(/score prevu\s*:?\s*(\d+)\s*-\s*(\d+)/i);
      return m ? { ...r, sc: m[1] + " - " + m[2] } : null;
    }).filter(Boolean);
  }
  const titles = { "1x2": "PRONOSTICS 1X2", "ou25": "PLUS / MOINS DE 2,5", dc: "DOUBLE CHANCE", btts: "LES DEUX MARQUENT", score: "SCORE EXACT" };
  if (!list.length) return { text: "Rien sur ce marche pour l'instant. Redemande apres le prochain releve.", keyboard: KB_TIPS };
  const out = ["\uD83C\uDFAF <b>" + titles[kind] + "</b>", ""];
  let last = "";
  for (const r of list.slice(0, 22)) {
    const head = "\uD83C\uDFC6 " + r.league + "   \uD83D\uDD52 " + fmt(r.ts);
    if (head !== last) { out.push(""); out.push("<b>" + esc(head) + "</b>"); last = head; }
    const val = kind === "score" ? r.sc : r.tip;
    out.push("\u25AB\uFE0F " + esc(r.home) + " \uD83C\uDD9A " + esc(r.away) + " \u2192 <b>" + esc(val) + "</b>");
  }
  out.push("");
  out.push("\u26A0\uFE0F <i>Probabilites, pas des certitudes.</i>");
  return { text: out.join("\n"), keyboard: KB_TIPS };
}

function dateStr(day) {
  const d = new Date(Date.now() + 3600 * 1000);
  if (day) d.setUTCDate(d.getUTCDate() + day);
  return d.toISOString().slice(0, 10);
}

async function allFixtures(env, day) {
  day = day || 0;
  const ds = dateStr(day);
  let q = "SELECT id, league, home, away, ts, tip FROM tips WHERE ts LIKE '" + ds + "%'";
  if (!day) q += " AND ts >= strftime('%Y-%m-%dT%H:%M','now','-3 hours')";
  q += " ORDER BY ts ASC LIMIT 400";
  let rows = await env.DB.prepare(q).all().then((r) => r.results || []);
  if (!rows.length) { try { await refreshData(env); } catch (e) {} rows = await env.DB.prepare(q).all().then((r) => r.results || []); }
  const seen = new Set();
  return rows.filter((r) => { const k = r.home + "|" + r.away + "|" + r.ts; if (seen.has(k)) return false; seen.add(k); return true; });
}

function leagueList(rows) {
  const map = {};
  for (const r of rows) { const lg = r.league || "Football"; map[lg] = (map[lg] || 0) + 1; }
  return Object.keys(map).sort().map((k) => ({ name: k, n: map[k] }));
}

function hourKey(ts) {
  const t = String(ts || "");
  return t.includes("T00:00") ? "00:00" : t.slice(11, 16);
}

async function leaguesMenu(env, day) {
  day = day || 0;
  const rows = await allFixtures(env, day);
  const ds = dateStr(day);
  const label = day === 0 ? "Aujourd'hui" : day === 1 ? "Demain" : "Apres-demain";
  if (!rows.length) return { text: "\uD83D\uDCC5 <b>" + label + "</b> (" + ds + ")\n\nAucun match avec pronostic pour cette date.", keyboard: kbReply([[{ text: "\uD83D\uDCC5 Aujourd'hui" }, { text: "\uD83D\uDCC5 Demain" }], [{ text: "\uD83C\uDFE0 Menu" }]]) };
  const lg = leagueList(rows);
  const sorted = lg.slice().sort((a, b) => {
    const ca = countryOf(a.name), cb = countryOf(b.name);
    return ca === cb ? a.name.localeCompare(b.name) : ca.localeCompare(cb);
  });
  const rowsTxt = [], flat = [];
  const suf = day === 0 ? " J" : day === 1 ? " D" : " A";
  for (const it of sorted.slice(0, 40)) {
    const full = countryOf(it.name) + " \u00B7 " + it.name;
    const nm = full.length > 23 ? full.slice(0, 22) + "." : full;
    rowsTxt.push(nm.padEnd(24, " ") + String(it.n).padStart(4, " "));
    flat.push(it.name + " (" + it.n + ")" + suf);
  }
  const table = "<pre>" + " PAYS \u00B7 LIGUE            NB" + "\n" + "\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500" + "\n" + rowsTxt.join("\n") + "</pre>";
  const lines = ["\uD83D\uDCC5 <b>" + label + "</b> (" + ds + ") \u00B7 " + rows.length + " matchs", "", table];
  const kb = [[{ text: day === 0 ? "\uD83D\uDCC5 Aujourd'hui \u2713" : "\uD83D\uDCC5 Aujourd'hui" }, { text: day === 1 ? "\uD83D\uDCC5 Demain \u2713" : "\uD83D\uDCC5 Demain" }]];
  for (let i = 0; i < flat.length; i += 2) kb.push(flat.slice(i, i + 2).map((t) => ({ text: t.slice(0, 60) })));
  kb.push([{ text: "\uD83C\uDFE0 Menu" }]);
  return { text: lines.join("\n"), keyboard: kbReply(kb) };
}

function hoursOf(rows, leagueName) {
  const mine = rows.filter((r) => (r.league || "Football") === leagueName);
  const hours = {};
  for (const r of mine) { const h = hourKey(r.ts); (hours[h] = hours[h] || []).push(r); }
  return { mine, hours };
}

async function hoursMenu(env, leagueName, day) {
  day = day || 0;
  const rows = await allFixtures(env, day);
  const lg = leagueList(rows);
  const item = lg.find((x) => x.name === leagueName) || lg.find((x) => leagueName && x.name.indexOf(leagueName) === 0);
  if (!item) return leaguesMenu(env, day);
  const { mine, hours } = hoursOf(rows, item.name);
  const keys = Object.keys(hours).sort();
  const suf = day === 0 ? " J" : day === 1 ? " D" : " A";
  const lines = ["\uD83C\uDFC6 <b>" + esc(item.name) + "</b> \u00B7 " + mine.length + " matchs", "", "\uD83D\uDD52 Appuie sur une tranche horaire :"];
  const flat = [];
  keys.forEach((h, i) => {
    const next = keys[i + 1];
    const label = next && next !== "00:00" ? h + " - " + next : h;
    lines.push("\u2022 <b>" + label + "</b> : " + hours[h].length + (hours[h].length > 1 ? " matchs" : " match"));
    flat.push(item.name.slice(0, 16) + " \u00B7 " + label + " (" + hours[h].length + ")" + suf);
  });
  const kb = [];
  for (let i = 0; i < flat.length; i += 2) kb.push(flat.slice(i, i + 2).map((t) => ({ text: t.slice(0, 60) })));
  kb.push([{ text: "\u25C0 Ligues" }, { text: "\uD83C\uDFE0 Menu" }]);
  return { text: lines.join("\n"), keyboard: kbReply(kb.slice(0, 40)) };
}

async function matchesOfHour(env, leagueName, hourLabel, day, suffix) {
  day = day || 0;
  const rows = await allFixtures(env, day);
  const lg = leagueList(rows);
  const item = lg.find((x) => x.name === leagueName) || lg.find((x) => leagueName && x.name.indexOf(leagueName) === 0);
  if (!item) return leaguesMenu(env, day);
  const { mine, hours } = hoursOf(rows, item.name);
  const keys = Object.keys(hours).sort();
  let target = hourLabel.slice(0, 5);
  if (!hours[target]) target = keys.find((h) => hourLabel.indexOf(h) === 0) || keys[0];
  const list = hours[target] || mine;
  const suf = day === 0 ? " J" : day === 1 ? " D" : " A";
  const lines = ["\uD83C\uDFC6 <b>" + esc(item.name) + "</b>", "\uD83D\uDD52 <b>" + esc(target) + "</b> \u00B7 " + list.length + (list.length > 1 ? " matchs" : " match"), "", "\uD83D\uDC47 Appuie sur ton match :"];
  const kb = list.slice(0, 30).map((r) => [{ text: (r.home + " - " + r.away).slice(0, 60) }]);
  kb.push([{ text: "\u25C0 Ligues" }, { text: "\uD83C\uDFE0 Menu" }]);
  return { text: lines.join("\n"), keyboard: kbReply(kb.slice(0, 40)) };
}

async function matchesMenu(env, onlyToday) {
  return leaguesMenu(env);
}

async function teamForm(env, name) {
  const q = "%" + name + "%";
  const { results } = await env.DB.prepare("SELECT home, away, hs, as_, ts FROM played WHERE home LIKE ? OR away LIKE ? ORDER BY ts DESC LIMIT 10").bind(q, q).all();
  const rows = results || [];
  if (!rows.length) {
    await refreshData(env);
    const again = await env.DB.prepare("SELECT home, away, hs, as_, ts FROM played WHERE home LIKE ? OR away LIKE ? ORDER BY ts DESC LIMIT 10").bind(q, q).all();
    if (!(again.results || []).length) return null;
    return summarize(name, again.results);
  }
  return summarize(name, rows);
}

function summarize(name, rows) {
  let w = 0, d = 0, l = 0, gf = 0, ga = 0;
  const seq = [];
  for (const r of rows) {
    const home = String(r.home).toLowerCase().includes(name.toLowerCase());
    const mine = home ? r.hs : r.as_;
    const theirs = home ? r.as_ : r.hs;
    gf += mine; ga += theirs;
    if (mine > theirs) { w++; seq.push("V"); } else if (mine === theirs) { d++; seq.push("N"); } else { l++; seq.push("D"); }
  }
  return { n: rows.length, w, d, l, gf, ga, seq: seq.reverse().join(" ") };
}

function poisson(k, l) {
  let f = 1;
  for (let i = 2; i <= k; i++) f *= i;
  return Math.exp(-l) * Math.pow(l, k) / f;
}

function predictFromForm(h, a) {
  const LG = 1.35;
  const hAtt = Math.max(0.4, h.gf / Math.max(1, h.n));
  const hDef = Math.max(0.4, h.ga / Math.max(1, h.n));
  const aAtt = Math.max(0.4, a.gf / Math.max(1, a.n));
  const aDef = Math.max(0.4, a.ga / Math.max(1, a.n));
  let lh = (hAtt * aDef / LG) * 1.12;
  let la = (aAtt * hDef / LG) * 0.94;
  lh = Math.min(3.6, Math.max(0.3, lh));
  la = Math.min(3.6, Math.max(0.3, la));
  let p1 = 0, px = 0, p2 = 0, over = 0;
  for (let i = 0; i <= 8; i++) {
    for (let j = 0; j <= 8; j++) {
      const pr = poisson(i, lh) * poisson(j, la);
      if (i > j) p1 += pr; else if (i === j) px += pr; else p2 += pr;
      if (i + j > 2.5) over += pr;
    }
  }
  const pctv = (x) => Math.round(100 * x);
  return { p1: pctv(p1), px: pctv(px), p2: pctv(p2), over: pctv(over), lh: Math.round(lh * 10) / 10, la: Math.round(la * 10) / 10 };
}

async function buildTips(env) {
  const rows = await env.DB.prepare("SELECT id, league, home, away, ts FROM fixtures ORDER BY ts ASC LIMIT 10").all().then((r) => r.results || []);
  const stmts = [];
  for (const r of rows) {
    const pr = await analyzePair(env, r.home, r.away);
    if (!pr) continue;
    const best = [["1", pr.p1], ["X", pr.px], ["2", pr.p2]].sort((x, y) => y[1] - x[1])[0];
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO tips (id, league, home, away, ts, pick, prob, over, lh, la, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(r.id, r.league, r.home, r.away, r.ts, best[0], best[1], pr.over, pr.lh, pr.la, new Date().toISOString()));
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
  return stmts.length;
}

async function tipCard(env, chat, row) {
  const tipRow = await env.DB.prepare("SELECT tip FROM tips WHERE id = ? LIMIT 1").bind(row.id).first();
  if (tipRow && tipRow.tip) {
    const v = await verdictFor(env, row, tipRow.tip);
    const card = [
      "\uD83C\uDFAF <b>PRONOSTIC</b>",
      "",
      "\uD83C\uDFDF\uFE0F <b>" + esc(row.home) + "</b> \uD83C\uDD9A <b>" + esc(row.away) + "</b>",
      "\uD83C\uDFC6 " + esc(row.league) + "   \uD83D\uDD52 " + esc(fmt(row.ts)),
      "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
      "\u2705 <b>" + esc(tipRow.tip) + "</b>",
      v ? (v.ok ? "\uD83C\uDFC1 <b>GAGNE</b> " + esc(v.score) : "\u274C <b>PERDU</b> " + esc(v.score)) : "",
      "",
      "\u26A0\uFE0F <i>Estimation statistique, pas une certitude.</i>"
    ].join("\n");
    await send(env, chat, card, { keyboard: [[{ text: "\u25C0 Ligues" }, { text: "\uD83C\uDFE0 Menu" }]], resize_keyboard: true });
    return true;
  }
  return false;
}

async function aiChat(env, text, context) {
  if (!env.OPENROUTER_API_KEY) return null;
  const models = [
    env.OPENROUTER_MODEL,
    "openrouter/free",
    "google/gemma-4-31b-it:free",
    "nvidia/nemotron-3.5-lightning:free",
    "meta/muse-ember-1.1:free"
  ].filter(Boolean);
  const sys = "Tu es Adriano, un ami beninois passionne de football, tu parles simplement en francais comme dans une discussion WhatsApp. Reponds en 2 a 4 phrases, chaleureux, sans liste a puces. Pour une salutation ou une question banale, reponds naturellement et propose ton aide sur le foot. Appuie-toi uniquement sur les donnees fournies pour les chiffres : n'invente aucun score, aucune cote, aucune date. Ne promets jamais un gain.";
  for (const model of models) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "authorization": "Bearer " + env.OPENROUTER_API_KEY },
        body: JSON.stringify({ model, max_tokens: 260, temperature: 0.7, messages: [
          { role: "system", content: sys },
          { role: "user", content: (context ? "Donnees :\n" + context + "\n\n" : "") + text }
        ] })
      });
      const j = await r.json();
      const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (t && String(t).trim()) return String(t).trim();
    } catch (e) {}
  }
  return null;
}

async function handle(env, msg) {
  const chat_id = msg.chat && msg.chat.id;
  const text = (msg.text || "").trim();
  if (!chat_id || !text) return;
  const low = text.toLowerCase();

  const k = norm(text);

  if (k.indexOf("pronostic") === 0 || k.indexOf("pari") === 0 || k.indexOf("tip") === 0 || k.indexOf("pronos") === 0) {
    return send(env, chat_id, "\uD83C\uDFAF <b>PRONOSTICS DU JOUR</b>\n\nChoisis le marche qui t'interesse :", KB_TIPS);
  }

  if (k === "aujourdhui") { const m = await leaguesMenu(env, 0); return send(env, chat_id, m.text, m.keyboard || KB_MAIN); }
  if (k === "demain") { const m = await leaguesMenu(env, 1); return send(env, chat_id, m.text, m.keyboard || KB_MAIN); }
  if (k === "apresdemain") { const m = await leaguesMenu(env, 2); return send(env, chat_id, m.text, m.keyboard || KB_MAIN); }

  if (k === "1x2" || k === "pronostics1x2") {
    const m = await marketList(env, "1x2");
    return send(env, chat_id, m.text, m.keyboard || KB_TIPS);
  }
  if (k.indexOf("plusmoins") === 0 || k.indexOf("ou25") === 0) {
    const m = await marketList(env, "ou25");
    return send(env, chat_id, m.text, m.keyboard || KB_TIPS);
  }
  if (k.indexOf("doublechance") === 0) {
    const m = await marketList(env, "dc");
    return send(env, chat_id, m.text, m.keyboard || KB_TIPS);
  }
  if (k.indexOf("lesdeuxmarquent") === 0 || k.indexOf("btts") === 0) {
    const m = await marketList(env, "btts");
    return send(env, chat_id, m.text, m.keyboard || KB_TIPS);
  }
  if (k.indexOf("scoreexact") === 0 || k.indexOf("score") === 0 && k.length <= 12) {
    const m = await marketList(env, "score");
    return send(env, chat_id, m.text, m.keyboard || KB_TIPS);
  }

  // commandes du clavier persistant : tolerance emojis, accents, casse
  if (k === "ligues" || k === "ligue") {
    return send(env, chat_id, "\uD83D\uDCC5 <b>Quelle date ?</b>\n\nChoisis le jour, puis la ligue.", kbReply([[{ text: "\uD83D\uDCC5 Aujourd'hui" }, { text: "\uD83D\uDCC5 Demain" }], [{ text: "\uD83D\uDCC5 Apres-demain" }], [{ text: "\uD83C\uDFE0 Menu" }]]));
  }
  if (k === "matchsdujour") {
    return send(env, chat_id, "\uD83D\uDCC5 <b>Quelle date ?</b>\n\nChoisis le jour, puis la ligue.", kbReply([[{ text: "\uD83D\uDCC5 Aujourd'hui" }, { text: "\uD83D\uDCC5 Demain" }], [{ text: "\uD83D\uDCC5 Apres-demain" }], [{ text: "\uD83C\uDFE0 Menu" }]]));
  }
  if (k === "menu") {
    return send(env, chat_id, HELP, KB_MAIN);
  }
  if (k.indexOf("forme") === 0) {
    return send(env, chat_id, "Donne-moi le nom de l'equipe, par exemple : /forme Real Madrid", KB_MAIN);
  }
  if (k === "pronosticsdujour") {
    return send(env, chat_id, "\uD83C\uDFAF <b>PRONOSTICS DU JOUR</b>\n\nChoisis le marche qui t'interesse :", KB_TIPS);
  }
  if (k === "pronostics") {
    const rows = await env.DB.prepare("SELECT home, away, league, pick, prob, tip FROM tips ORDER BY ts ASC LIMIT 12").all().then((r) => r.results || []);
    if (!rows.length) return send(env, chat_id, "Je prepare mes pronostics, redemande dans quelques minutes.", KB_MAIN);
    const lines = rows.map((r) => "\u25AB\uFE0F <b>" + esc(r.home) + "</b> \uD83C\uDD9A <b>" + esc(r.away) + "</b>\n     \uD83C\uDFC6 " + esc(r.league) + "\n     \u2705 " + esc(r.tip || r.pick || ""));
    return send(env, chat_id, "\uD83C\uDFAF <b>PRONOSTICS DU JOUR</b>\n\n" + lines.join("\n\n") + "\n\n\u26A0\uFE0F <i>Des probabilites, pas des certitudes.</i>", KB_MAIN);
  }

  if (low.startsWith("/start") || low.startsWith("/aide") || low.startsWith("/help")) {
    return send(env, chat_id, HELP, KB_MAIN);
  }

  if (/^(bonjour|bonsoir|salut|hello|coucou|yo|ca va|ça va|bjr|slt)\b/.test(low)) {
    let n = 0;
    try { n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM fixtures").first()).n || 0; } catch (e) {}
    const txt = "Salut Donald,\n\nJe suis pret : j'ai " + n + " matchs a venir en base et les resultats des cinq grands championnats.\nDis-moi simplement « les matchs d'aujourd'hui » et je te sors la liste. Tu cliques sur un match et je t'explique ce que j'aurais joue.\n\nRien n'est garanti : je te donne des probabilites, pas des certitudes.";
    return send(env, chat_id, txt, { inline_keyboard: [[{ text: "Les matchs d'aujourd'hui", callback_data: "ml" }]] });
  }

  // CHOIX_LIGUE : bouton de ligue recu comme message
  const mLigue = text.match(/^(.+?)\s*\(\d+\)\s*([JDA])?$/);
  if (mLigue && !/^\d{2}:\d{2}/.test(text)) {
    const dLig = mLigue[2] === "D" ? 1 : mLigue[2] === "A" ? 2 : 0;
    const nm = text.replace(/\s*\(\d+\)\s*[JDA]?$/, "").trim();
    if (!/\u00B7/.test(nm)) {
      const rows = await allFixtures(env, dLig);
      const lg = leagueList(rows);
      const found = lg.find((x) => x.name === nm) || lg.find((x) => x.name.slice(0, 16) === nm);
      if (found) {
        const m = await hoursMenu(env, found.name, dLig);
        return send(env, chat_id, m.text, m.keyboard || MENU);
      }
    }
  }

  // CHOIX_HEURE : "Ligue * 18:00 - 19:00 (3)"
  if (/\u00B7\s*\d{2}:\d{2}/.test(text) && /\(\d+\)\s*[JDA]?$/.test(text)) {
    const dHeure = /\sD$/.test(text.trim()) ? 1 : /\sA$/.test(text.trim()) ? 2 : 0;
    const clean = text.replace(/\s*\(\d+\)\s*[JDA]?$/, "");
    const parts = clean.split(/\u00B7/);
    const lgName = (parts[0] || "").trim();
    const hourLabel = (parts[1] || "").trim();
    const m = await matchesOfHour(env, lgName, hourLabel, dHeure);
    return send(env, chat_id, m.text, m.keyboard || MENU);
  }

  if (/^(\u26BD Matchs du jour|Matchs du jour)$/.test(text.trim())) {
    const m = await leaguesMenu(env);
    return send(env, chat_id, m.text, m.keyboard || KB_MAIN);
  }
  if (/^(\uD83C\uDFAF Pronostics du jour|Pronostics du jour)$/.test(text.trim())) {
    const rows = await env.DB.prepare("SELECT home, away, league, pick, prob, tip FROM tips ORDER BY ts ASC LIMIT 12").all().then((r) => r.results || []);
    if (!rows.length) return send(env, chat_id, "Je prepare mes pronostics, redemande dans quelques minutes.", KB_MAIN);
    const lines = rows.map((r) => "\u25AB\uFE0F <b>" + esc(r.home) + "</b> \uD83C\uDD9A <b>" + esc(r.away) + "</b>\n     \uD83C\uDFC6 " + esc(r.league) + "\n     \u2705 " + esc(r.tip || r.pick || ""));
    return send(env, chat_id, "\uD83C\uDFAF <b>PRONOSTICS DU JOUR</b>\n\n" + lines.join("\n\n") + "\n\n\u26A0\uFE0F <i>Des probabilites, pas des certitudes.</i>", KB_MAIN);
  }
  if (/^(\uD83D\uDCCA Forme|Forme d'une equipe)$/.test(text.trim())) {
    return send(env, chat_id, "Dis-moi le nom de l'equipe, par exemple : /forme Real Madrid", KB_MAIN);
  }
  if (/^(\uD83C\uDFE0 Menu|Menu)$/.test(text.trim())) {
    return send(env, chat_id, HELP, KB_MAIN);
  }
  if (/^(\u25C0 Ligues|Ligues)$/.test(text.trim())) {
    const m = await leaguesMenu(env);
    return send(env, chat_id, m.text, m.keyboard || MENU);
  }

  if (low.startsWith("/matchs") || (/match/.test(low) && /(aujourd|demain|soir|cherche|trouve)/.test(low))) {
    const m = await matchesMenu(env, /aujourd|soir/.test(low));
    return send(env, chat_id, m.text, m.keyboard || MENU);
  }

  if (low.startsWith("/matchs_old")) {
    return send(env, chat_id, "Les prochains matchs :\n" + (await listMatches(env)), MENU);
  }

  // CHOIX_MATCH : "Equipe A - Equipe B"
  if (/\s-\s/.test(text) && !text.startsWith("/") && text.length < 80) {
    const pair = text.split(/\s-\s/);
    if (pair.length === 2) {
      const h = pair[0].trim(), a = pair[1].trim();
      const row = await env.DB.prepare("SELECT id, league, home, away, ts FROM fixtures WHERE home = ? AND away = ? LIMIT 1")
        .bind(h, a).first();
      if (row) {
        const done = await tipCard(env, chat_id, row);
        if (done) return;
      }
      // tolerance : noms legerement differents ou match recharge entre-temps
      const h6 = norm(h).slice(0, 6), a6 = norm(a).slice(0, 6);
      const cands = await env.DB.prepare("SELECT id, league, home, away, ts FROM fixtures WHERE ts >= strftime('%Y-%m-%dT%H:%M','now','-1 day') LIMIT 600").all().then((r) => r.results || []);
      const near = cands.find((r) => norm(r.home).indexOf(h6) === 0 && norm(r.away).indexOf(a6) === 0);
      if (near) {
        const done = await tipCard(env, chat_id, near);
        if (done) return;
      }
      // dernier recours : fiche construite depuis les pronostics
      const tc = await env.DB.prepare("SELECT id, league, home, away, ts, tip FROM tips LIMIT 1500").all().then((r) => r.results || []);
      const t = tc.find((r) => norm(r.home).indexOf(h6) === 0 && norm(r.away).indexOf(a6) === 0);
      if (t && t.tip) {
        const card = [
          "\uD83C\uDFAF <b>PRONOSTIC</b>",
          "",
          "\uD83C\uDFDF\uFE0F <b>" + esc(t.home) + "</b> \uD83C\uDD9A <b>" + esc(t.away) + "</b>",
          "\uD83C\uDFC6 " + esc(t.league || "") + (t.ts ? "   \uD83D\uDD52 " + esc(fmt(t.ts)) : ""),
          "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
          "\u2705 <b>" + esc(t.tip) + "</b>",
          "",
          "\u26A0\uFE0F <i>Estimation statistique, pas une certitude.</i>"
        ].join("\n");
        return send(env, chat_id, card, { keyboard: [[{ text: "\u25C0 Ligues" }, { text: "\uD83C\uDFE0 Menu" }]], resize_keyboard: true });
      }
    }
  }

  if (low.startsWith("/pronostics")) {
    return send(env, chat_id, "\uD83C\uDFAF <b>PRONOSTICS DU JOUR</b>\n\nChoisis le marche qui t'interesse :", KB_TIPS);
    const rows = await env.DB.prepare("SELECT home, away, league, pick, prob, over FROM tips ORDER BY ts ASC LIMIT 10").all().then((r) => r.results || []);
    if (!rows.length) return send(env, chat_id, "Je prepare mes pronostics du jour, redemande dans quelques minutes.", MENU);
    const label = { "1": "Victoire a domicile", X: "Match nul", "2": "Victoire a l exterieur" };
    const lines = rows.map((r) => {
      const pick = r.pick ? (label[r.pick] || r.pick) : (r.tip || "");
      return "\u25AB\uFE0F <b>" + esc(r.home) + "</b> \uD83C\uDD9A <b>" + esc(r.away) + "</b>\n     \uD83C\uDFC6 " + esc(r.league) + (r.prob ? " \u00B7 " + r.prob + " %" : "") + "\n     \u2705 " + esc(pick);
    });
    return send(env, chat_id, "\uD83C\uDFAF <b>MES PRONOSTICS DU JOUR</b>\n\n" + lines.join("\n\n") + "\n\n\u26A0\uFE0F <i>Des probabilites, pas des certitudes.</i>", MENU);
  }

  if (low.startsWith("/pronostic")) {
    const rest = text.replace("/pronostic", "").trim();
    const parts = rest.split(/\s+(?:-|vs|contre)\s+/i);
    if (parts.length < 2) return send(env, chat_id, "Donne-moi les deux equipes, par exemple : /pronostic Fulham - Brentford");
    const h = await teamForm(env, parts[0]);
    const a = await teamForm(env, parts[1]);
    if (!h || !a) return send(env, chat_id, "Je n'ai pas encore assez de resultats pour ces deux equipes. Essaie les noms complets.");
    const pr = predictFromForm(h, a);
    const best = [["1 (victoire " + parts[0] + ")", pr.p1], ["X (nul)", pr.px], ["2 (victoire " + parts[1] + ")", pr.p2]].sort((x, y) => y[1] - x[1])[0];
    const lines = [
      parts[0] + " - " + parts[1],
      "",
      "Mon analyse : " + best[0] + ", environ " + best[1] + "% de chances selon la forme recente.",
      "1 : " + pr.p1 + "%   X : " + pr.px + "%   2 : " + pr.p2 + "%",
      "Plus de 2,5 buts : " + pr.over + "%",
      "Buts attendus : " + pr.lh + " pour " + parts[0] + ", " + pr.la + " pour " + parts[1],
      "",
      "C'est une estimation statistique, pas une certitude. Le foot garde sa part d'imprevu."
    ];
    return send(env, chat_id, lines.join("\n"), MENU);
  }

  if (low.startsWith("/forme")) {
    const name = text.replace("/forme", "").trim();
    if (!name) return send(env, chat_id, "Dis-moi l'equipe, par exemple : /forme Real Madrid");
    const st = await teamForm(env, name);
    if (!st) return send(env, chat_id, "Je n'ai pas encore de resultats pour cette equipe. Essaie le nom complet, ou demande les matchs a venir.");
    return send(env, chat_id, name + " sur ses " + st.n + " derniers matchs : " + st.w + " victoires, " + st.d + " nuls, " + st.l + " defaites. " + st.gf + " buts marques, " + st.ga + " encaisses. Serie : " + st.seq + ".", MENU);
  }

  const ctxParts = [];
  ctxParts.push("Matchs a venir :\n" + (await listMatches(env)));
  const words = text.split(/\s+/).filter((w) => w.length > 3);
  if (words.length) {
    for (const w of words.slice(0, 2)) {
      const st = await teamForm(env, w);
      if (st) ctxParts.push(w + " : " + st.w + "V " + st.d + "N " + st.l + "D sur " + st.n + " matchs, " + st.gf + " buts marques, " + st.ga + " encaisses, serie " + st.seq + ".");
    }
  }
  const reply = await aiChat(env, text, ctxParts.join("\n"));
  if (reply) return send(env, chat_id, reply, MENU);
  return send(env, chat_id, "Je n'ai pas de matchs en tete pour l'instant. Demande-moi les matchs a venir, ou la forme d'une equipe.", MENU);
}

async function digest(env) {
  const target = env.CHANNEL_ID || env.OWNER_ID;
  if (!target) return;
  await refreshData(env);
  const rows = await upcoming(env, 6);
  const lines = ["Les matchs du jour, cote Adriano", ""];
  if (rows.length) lines.push(rows.map((r) => "- " + r.home + " - " + r.away + " (" + fmt(r.ts) + ")").join("\n"));
  else lines.push("Pas de match en base pour l'instant.");
  lines.push("");
  lines.push("Du foot, des stats, aucune certitude.");
  await send(env, target, lines.join("\n"));
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const now = new Date((event && event.scheduledTime) || Date.now());
      const h = (now.getUTCHours() + 1) % 24;
      try { await refreshData(env, null, h === 1); } catch (e) {}
      try { await buildTips(env); } catch (e) {}
      if (h === 8) { try { await digest(env); } catch (e) {} }
    })());
  },
  async fetch(request, env) {
    const u = new URL(request.url);

    if (u.pathname === "/setup") {
      const target = u.origin + "/";
      const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/setWebhook?url=" + encodeURIComponent(target));
      const j = await r.json().catch(() => ({}));
      const cmds = [
        { command: "start", description: "Demarrer" },
        { command: "matchs", description: "Les matchs a venir" },
        { command: "forme", description: "La forme d'une equipe" },
        { command: "pronostic", description: "Mon analyse d'un match" }
      ];
      try { await tg(env, "setMyCommands", { commands: cmds }); } catch (e) {}
      try { await tg(env, "setChatMenuButton", { menu_button: { type: "commands" } }); } catch (e) {}
      return new Response("setWebhook " + (j.ok ? "ok" : "echec") + " " + JSON.stringify(j.description || ""));
    }

    if (u.pathname === "/refresh") {
      const trace = [];
      try { await refreshData(env, trace); } catch (e) { trace.push("fatal: " + String(e && e.message || e)); }
      return new Response(trace.join("\n") || "refresh sans journal");
    }

    if (u.pathname === "/ia2") {
      const q = u.searchParams.get("q") || "bonjour";
      const models = ["openrouter/free", "google/gemma-4-31b-it:free", "nvidia/nemotron-3.5-lightning:free", "meta/muse-ember-1.1:free"];
      const out = [];
      for (const m of models) {
        try {
          const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", "authorization": "Bearer " + env.OPENROUTER_API_KEY },
            body: JSON.stringify({ model: m, max_tokens: 120, messages: [{ role: "user", content: q }] })
          });
          const j = await r.json().catch(() => ({}));
          const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          out.push(m + " => " + r.status + " " + (t ? String(t).slice(0, 120) : JSON.stringify(j).slice(0, 120)));
        } catch (e) { out.push(m + " => erreur " + String(e && e.message || e)); }
      }
      const viaChat = await aiChat(env, q, "");
      out.push("aiChat=" + (viaChat ? String(viaChat).slice(0, 120) : "null"));
      return new Response(out.join("\n"));
    }

    if (u.pathname === "/ia") {
      const q = u.searchParams.get("q") || "bonjour";
      const has = !!env.OPENROUTER_API_KEY;
      let out = "cle=" + (has ? "presente" : "absente");
      if (has) {
        try {
          const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", "authorization": "Bearer " + env.OPENROUTER_API_KEY },
            body: JSON.stringify({ model: env.OPENROUTER_MODEL || "openrouter/free", max_tokens: 80, messages: [{ role: "user", content: q }] })
          });
          const j = await r.json();
          const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          out += " http=" + r.status + " reponse=" + (t ? String(t).slice(0, 160) : JSON.stringify(j).slice(0, 200));
        } catch (e) { out += " erreur=" + String(e && e.message || e); }
      }
      return new Response(out);
    }

    if (u.pathname === "/tips") {
      let n = 0, err = "";
      try { n = await buildTips(env); } catch (e) { err = String(e && e.message || e); }
      const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM tips").first();
      return new Response("pronostics generes=" + n + " total=" + c.n + (err ? " erreur=" + err : ""));
    }

    if (u.pathname === "/cleanup") {
      const del = await env.DB.prepare("DELETE FROM fixtures WHERE id NOT LIKE '%|%'").run();
      const rest = await env.DB.prepare("SELECT COUNT(*) AS n FROM fixtures").first();
      const pl = await env.DB.prepare("SELECT COUNT(*) AS n FROM played").first();
      return new Response("supprimes=" + ((del.meta && del.meta.changes) || 0) + " fixtures=" + rest.n + " played=" + pl.n);
    }

    if (u.pathname === "/dbcheck") {
      try {
        const f = await env.DB.prepare("SELECT COUNT(*) AS n FROM fixtures").first();
        const p = await env.DB.prepare("SELECT COUNT(*) AS n FROM played").first();
        return new Response("fixtures=" + (f ? f.n : "?") + " played=" + (p ? p.n : "?"));
      } catch (e) {
        return new Response("db erreur: " + String(e && e.message || e));
      }
    }

    if (u.pathname === "/status") {
      const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getWebhookInfo");
      return new Response(await r.text(), { headers: { "content-type": "application/json" } });
    }

    if (request.method !== "POST") return new Response("ok");

    let update;
    try { update = await request.json(); } catch (e) { return new Response("bad json", { status: 400 }); }

    if (update.callback_query) {
      const cq = update.callback_query;
      try { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id }); } catch (e) {}
      if (cq.message && cq.message.chat) {
        const chat = cq.message.chat.id;
        const data = cq.data || "";
        if (data === "LG" || data === "ml") {
          try { const m = await leaguesMenu(env); await send(env, chat, m.text, m.keyboard || MENU); } catch (e) {}
          return new Response("ok");
        }
        if (data.indexOf("L:") === 0) {
          try { const m = await hoursMenu(env, parseInt(data.slice(2), 10)); await send(env, chat, m.text, m.keyboard || MENU); } catch (e) {}
          return new Response("ok");
        }
        if (data.indexOf("H:") === 0) {
          const pr = data.slice(2).split(":");
          try { const m = await matchesOfHour(env, parseInt(pr[0], 10), parseInt(pr[1], 10)); await send(env, chat, m.text, m.keyboard || MENU); } catch (e) {}
          return new Response("ok");
        }
        if (data.indexOf("H2:") === 0) {
          try { const m = await hoursMenu(env, parseInt(data.slice(3), 10)); await send(env, chat, m.text, m.keyboard || MENU); } catch (e) {}
          return new Response("ok");
        }
        if (data === "ml") {
          try {
            const m = await matchesMenu(env, false);
            await send(env, chat, m.text, m.keyboard || MENU);
          } catch (e) {}
          return new Response("ok");
        }
        if (data.indexOf("p:") === 0) {
          try {
            const row = await env.DB.prepare("SELECT home, away, league, ts FROM fixtures WHERE id = ?").bind(data.slice(2)).first();
            if (!row) { await send(env, chat, "Je n'ai plus ce match en base, redemande la liste."); return new Response("ok"); }
            const tipRow = await env.DB.prepare("SELECT tip, src FROM tips WHERE id = ? LIMIT 1").bind(data.slice(2)).first();
            if (tipRow && tipRow.tip) {
              const card = [
                "\uD83C\uDFAF <b>PRONOSTIC</b>",
                "",
                "\uD83C\uDFDF\uFE0F <b>" + esc(row.home) + "</b> \uD83C\uDD9A <b>" + esc(row.away) + "</b>",
                "\uD83C\uDFC6 " + esc(row.league) + "   \uD83D\uDD52 " + esc(fmt(row.ts)),
                "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
                "\u2705 <b>" + esc(tipRow.tip) + "</b>",
                "",
                "\u26A0\uFE0F <i>Estimation statistique, pas une certitude.</i>"
              ].join("\n");
              await send(env, chat, card, MENU);
              return new Response("ok");
            }
            const pr = await analyzePair(env, row.home, row.away);
            if (!pr) {
              await send(env, chat, "Je n'ai pas encore assez de resultats pour ces deux equipes, donc je ne veux pas inventer.");
              return new Response("ok");
            }
            const best = [["1 (" + row.home + ")", pr.p1], ["X (nul)", pr.px], ["2 (" + row.away + ")", pr.p2]].sort((x, y) => y[1] - x[1])[0];
            const txt = [
              "\uD83C\uDFAF <b>MON ANALYSE</b>",
              "",
              "\uD83C\uDFDF\uFE0F <b>" + esc(row.home) + "</b> \uD83C\uDD9A <b>" + esc(row.away) + "</b>",
              "\uD83C\uDFC6 " + esc(row.league) + "   \uD83D\uDD52 " + esc(fmt(row.ts)),
              "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
              "\u2705 <b>" + esc(best[0]) + "</b> \u00B7 " + best[1] + " %",
              "",
              "1 " + bar(pr.p1) + " " + pr.p1 + " %",
              "X " + bar(pr.px) + " " + pr.px + " %",
              "2 " + bar(pr.p2) + " " + pr.p2 + " %",
              "",
              "\u26BD Plus de 2,5 buts : <b>" + pr.over + " %</b>",
              "\uD83D\uDCCA Buts attendus : " + pr.lh + " - " + pr.la,
              "",
              "\u26A0\uFE0F <i>Estimation statistique, pas une certitude.</i>"
            ].join("\n");
            await send(env, chat, txt, MENU);
          } catch (e) {}
          return new Response("ok");
        }
        try { await handle(env, { chat: { id: chat }, text: data || "/start" }); } catch (e) {}
      }
      return new Response("ok");
    }

    const msg = update.message || update.edited_message;
    if (msg) {
      try { await handle(env, msg); } catch (e) {
        try { await send(env, msg.chat.id, "Souci technique : " + String((e && e.message) || e)); } catch (x) {}
      }
    }
    return new Response("ok");
  }
};
