// Boss Adriano - Worker Cloudflare, matchs reels uniquement
const CSV_LEAGUES = [
  ["E0", "Premier League"], ["E1", "Championship"],
  ["SP1", "Liga"], ["SP2", "Liga 2"],
  ["I1", "Serie A"], ["I2", "Serie B"],
  ["D1", "Bundesliga"], ["D2", "Bundesliga 2"],
  ["F1", "Ligue 1"], ["F2", "Ligue 2"],
  ["N1", "Eredivisie"], ["P1", "Primeira Liga"]
];

const LEAGUES = [
  [4328, "Premier League"],
  [4335, "Liga"],
  [4332, "Serie A"],
  [4331, "Bundesliga"],
  [4334, "Ligue 1"]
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

function send(env, chat_id, text, markup) {
  const p = { chat_id, text, disable_web_page_preview: true };
  if (markup) p.reply_markup = markup;
  return tg(env, "sendMessage", p);
}

async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS fixtures (id TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, ts TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS played (id TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, hs INTEGER, as_ INTEGER, ts TEXT)")
  ]);
}

async function fetchJson(url) {
  try {
    const r = await fetch(url, { headers: { "accept": "application/json" } });
    const t = await r.text();
    if (r.status === 200 && t.trim().startsWith("{")) {
      const j = JSON.parse(t);
      if (j && j.events) return j;
    }
  } catch (e) {}
  try {
    const r2 = await fetch("https://r.jina.ai/" + url);
    const t2 = await r2.text();
    const start = t2.indexOf("{");
    if (start >= 0) {
      const j2 = JSON.parse(t2.slice(start));
      if (j2 && j2.events) return j2;
    }
  } catch (e) {}
  return { events: [] };
}

async function refreshData(env, log) {
  const trace = log || [];
  try { await ensureSchema(env); } catch (e) { trace.push("schema: " + String(e && e.message || e)); }

  for (const [code, name] of CSV_LEAGUES) {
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
      const label = (CSV_LEAGUES.find((x) => x[0] === c[0]) || [c[0], c[0]])[1];
      const id = "F|" + c[0] + "|" + ts + "|" + c[3] + "|" + c[4];
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO fixtures (id, league, home, away, ts) VALUES (?, ?, ?, ?, ?)")
        .bind(id, label, c[3] || "", c[4] || "", ts));
    }
    for (let i = 0; i < stmts.length; i += 60) {
      await env.DB.batch(stmts.slice(i, i + 60));
    }
    trace.push("calendrier csv " + rf.status + " matchs=" + stmts.length);
  } catch (e) { trace.push("calendrier erreur: " + String(e && e.message || e)); }

  return trace;
}

async function upcoming(env, limit) {
  const { results } = await env.DB.prepare("SELECT league, home, away, ts FROM fixtures ORDER BY ts ASC LIMIT ?").bind(limit).all();
  return results || [];
}

function fmt(ts) {
  const d = new Date(ts.endsWith("Z") ? ts : ts + "Z");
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

async function matchesMenu(env, onlyToday) {
  let rows = await env.DB.prepare("SELECT id, league, home, away, ts FROM fixtures ORDER BY ts ASC LIMIT 200").all().then((r) => r.results || []);
  if (!rows.length) { await refreshData(env); rows = await env.DB.prepare("SELECT id, league, home, away, ts FROM fixtures ORDER BY ts ASC LIMIT 40").all().then((r) => r.results || []); }
  if (onlyToday) {
    const d = new Date();
    const key = d.toISOString().slice(0, 10);
    const today = rows.filter((r) => String(r.ts).slice(0, 10) === key);
    if (today.length) rows = today;
  }
  if (!rows.length) return { text: "Je n'ai pas encore de matchs en base. Redemande dans un instant.", keyboard: null };
  const lines = rows.slice(0, 8).map((r) => "- " + r.home + " - " + r.away + " (" + r.league + ", " + fmt(r.ts) + ")");
  const buttons = rows.slice(0, 8).map((r) => [{ text: r.home + " - " + r.away, callback_data: "p:" + r.id }]);
  return {
    text: "Voici les matchs que j'ai :\n" + lines.join("\n") + "\n\nChoisis-en un et je te donne mon analyse.",
    keyboard: { inline_keyboard: buttons }
  };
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

async function aiChat(env, text, context) {
  if (!env.OPENROUTER_API_KEY) return null;
  const models = [
    env.OPENROUTER_MODEL,
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemma-3-27b-it:free",
    "mistralai/mistral-small-3.2-24b-instruct:free",
    "deepseek/deepseek-chat-v3-0324:free"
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

  if (low.startsWith("/start") || low.startsWith("/aide") || low.startsWith("/help")) {
    return send(env, chat_id, HELP, MENU);
  }

  if (low.startsWith("/matchs") || (/match/.test(low) && /(aujourd|demain|soir|cherche|trouve)/.test(low))) {
    const m = await matchesMenu(env, /aujourd|soir/.test(low));
    return send(env, chat_id, m.text, m.keyboard || MENU);
  }

  if (low.startsWith("/matchs_old")) {
    return send(env, chat_id, "Les prochains matchs :\n" + (await listMatches(env)), MENU);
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
      try { await refreshData(env); } catch (e) {}
      if (!event || !event.cron || event.cron.indexOf("0 8") === 0) {
        try { await digest(env); } catch (e) {}
      }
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

    if (u.pathname === "/selftest") {
      const out = [];
      try {
        const a = await fetch("https://www.thesportsdb.com/api/v1/json/123/eventsnextleague.php?id=4328");
        const ta = await a.text();
        out.push("direct " + a.status + " len=" + ta.length + " debut=" + ta.slice(0, 60).replace(/\n/g, " "));
      } catch (e) { out.push("direct erreur " + String(e && e.message || e)); }
      try {
        const j = await fetchJson("https://www.thesportsdb.com/api/v1/json/123/eventsnextleague.php?id=4328");
        out.push("fetchJson events=" + ((j.events || []).length));
      } catch (e) { out.push("fetchJson erreur " + String(e && e.message || e)); }
      return new Response(out.join("\n"));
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
        if (data.indexOf("p:") === 0) {
          try {
            const row = await env.DB.prepare("SELECT home, away, league, ts FROM fixtures WHERE id = ?").bind(data.slice(2)).first();
            if (!row) { await send(env, chat, "Je n'ai plus ce match en base, redemande la liste."); return new Response("ok"); }
            const pr = await analyzePair(env, row.home, row.away);
            if (!pr) {
              await send(env, chat, "Je n'ai pas encore assez de resultats pour ces deux equipes, donc je ne veux pas inventer.");
              return new Response("ok");
            }
            const best = [["1 (" + row.home + ")", pr.p1], ["X (nul)", pr.px], ["2 (" + row.away + ")", pr.p2]].sort((x, y) => y[1] - x[1])[0];
            const txt = row.home + " - " + row.away + " (" + row.league + ", " + fmt(row.ts) + ")\n\nMon analyse : " + best[0] + ", environ " + best[1] + "% selon la forme.\n1 : " + pr.p1 + "%   X : " + pr.px + "%   2 : " + pr.p2 + "%\nPlus de 2,5 buts : " + pr.over + "%\nButs attendus : " + pr.lh + " - " + pr.la + "\n\nEstimation statistique, pas une certitude.";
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
