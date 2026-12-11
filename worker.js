// Boss Adriano - Cloudflare Worker
// Telegram webhook + analyse statistique + D1

const HELP = [
  "Salut, c'est Adriano.",
  "",
  "Je suis là pour t'aider à y voir clair sur le foot : les matchs du jour, les tendances des derniers resultats, et mon avis sur ce que j'aurais joue.",
  "",
  "Dis-moi simplement ce que tu veux, en francais normal : \"les matchs de ce soir\", \"je viens d'avoir 2-1, 0-0, 1-2\", ou \"ton avis sur le Real\".",
  "",
  "Et une chose que je repete toujours : je lis des statistiques du passe, je ne devine pas l'avenir. Sur les virtuels, chaque match reste un tirage independant."
].join("\n");

async function tg(env, method, payload) {
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return r.json().catch(() => ({}));
}

const MENU = {
  inline_keyboard: [
    [{ text: "Stats", callback_data: "/stats" }, { text: "Ce que j'aurais joue", callback_data: "/avis" }],
    [{ text: "Matchs reels", callback_data: "/matchs" }, { text: "Bilan 7 jours", callback_data: "/bilan" }],
    [{ text: "Aide", callback_data: "/aide" }]
  ]
};

function send(env, chat_id, text, markup) {
  const payload = { chat_id, text, disable_web_page_preview: true };
  if (markup) payload.reply_markup = markup;
  return tg(env, "sendMessage", payload);
}

function parseScore(t) {
  const raw = String(t).replace(":", "-").replace(/\s+/g, "-");
  const parts = raw.split("-").filter(Boolean);
  if (parts.length !== 2) return null;
  const a = Number(parts[0]), b = Number(parts[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
  if (a < 0 || b < 0 || a > 20 || b > 20) return null;
  return [a, b];
}

const pct = (n, t) => (t <= 0 ? 0 : Math.round((100 * n) / t));

function analyse(rows) {
  const n = rows.length;
  if (!n) return null;
  let h = 0, d = 0, a = 0, goals = 0, o15 = 0, o25 = 0, btts = 0;
  const scores = {};
  for (const r of rows) {
    if (r.home > r.away) h++; else if (r.home === r.away) d++; else a++;
    goals += r.home + r.away;
    if (r.home + r.away > 1) o15++;
    if (r.home + r.away > 2) o25++;
    if (r.home > 0 && r.away > 0) btts++;
    const k = r.home + "-" + r.away;
    scores[k] = (scores[k] || 0) + 1;
  }
  const top = Object.entries(scores).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 3);
  const streak = (pred) => {
    let c = 0;
    for (let i = rows.length - 1; i >= 0; i--) { if (pred(rows[i])) c++; else break; }
    return c;
  };
  return {
    n,
    home: pct(h, n), draw: pct(d, n), away: pct(a, n),
    avg: Math.round((10 * goals) / n) / 10,
    over15: pct(o15, n), over25: pct(o25, n), btts: pct(btts, n),
    top,
    s1: streak((r) => r.home > r.away),
    sx: streak((r) => r.home === r.away),
    s2: streak((r) => r.home < r.away),
    sO: streak((r) => r.home + r.away > 2),
    sU: streak((r) => r.home + r.away <= 2)
  };
}

function block(st, label) {
  return [
    label + " sur les " + st.n + " derniers matchs",
    "1 (domicile) : " + st.home + "%   X (nul) : " + st.draw + "%   2 (exterieur) : " + st.away + "%",
    "Buts par match : " + st.avg,
    "Plus de 1,5 but : " + st.over15 + "%   Plus de 2,5 but : " + st.over25 + "%",
    "Les deux marquent : " + st.btts + "%",
    st.top.length ? "Scores les plus frequents : " + st.top.map((x) => x[0] + " (" + x[1] + " fois)").join(", ") : ""
  ].filter(Boolean).join("\n");
}

async function getRows(env, limit) {
  const { results } = await env.DB.prepare(
    "SELECT home, away FROM results ORDER BY id DESC LIMIT ?"
  ).bind(limit).all();
  return (results || []).reverse();
}

async function addResults(env, scores) {
  const stmt = env.DB.prepare("INSERT INTO results (home, away, created_at) VALUES (?, ?, ?)");
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch(scores.map(([a, b]) => stmt.bind(a, b, now)));
}

async function aiChat(env, text) {
  if (!env.OPENROUTER_API_KEY) return null;
  const model = env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free";
  const body = {
    model,
    max_tokens: 220,
    temperature: 0.8,
    messages: [
      { role: "system", content: "Tu es Adriano, un ami beninois qui connait bien le football et qui parle simplement, en francais, comme dans une discussion WhatsApp. Reponds en 2 a 4 phrases, chaleureux mais sans exagerer, jamais de listes a puces ni de titres. Tu peux parler des matchs reels, des equipes, des tendances. Tu ne pretends jamais connaitre le resultat d'un match virtuel ni promettre un gain : si on te demande de predire un virtuel, tu rappelles calmement que c'est un tirage aleatoire et tu proposes plutot de regarder les statistiques des derniers resultats. N'invente aucun chiffre, aucune cote et aucun resultat : si tu ne sais pas, dis-le." },
      { role: "user", content: text }
    ]
  };
  try {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": "Bearer " + env.OPENROUTER_API_KEY },
      body: JSON.stringify(body)
    });
    const d = await r.json();
    const t = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    return t ? String(t).trim() : null;
  } catch (e) { return null; }
}

async function aiComment(env, st, best, goals) {
  if (!env.OPENROUTER_API_KEY) return null;
  const model = env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free";
  const prompt = "Donnees: " + st.n + " derniers matchs virtuels FIFA. Domicile " + st.home + "%, nul " + st.draw + "%, exterieur " + st.away + "%. Plus de 2,5 buts " + st.over25 + "%, les deux marquent " + st.btts + "%, moyenne " + st.avg + " buts. Tendance: " + best[0] + " a " + best[1] + "%, buts: " + goals[0] + ". Serie en cours: 1 -> " + st.s1 + ", X -> " + st.sx + ", 2 -> " + st.s2 + ".";
  const body = {
    model,
    max_tokens: 160,
    temperature: 0.6,
    messages: [
      { role: "system", content: "Tu es Boss Adriano, assistant francais de statistiques football. Reponds en 3 phrases maximum, ton direct et sobre, sans emoji. Rappelle que les tirages virtuels sont independants et qu'aucune issue n'est certaine. N'invente aucun chiffre." },
      { role: "user", content: prompt }
    ]
  };
  try {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": "Bearer " + env.OPENROUTER_API_KEY },
      body: JSON.stringify(body)
    });
    const d = await r.json();
    const t = d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    return t ? String(t).trim() : null;
  } catch (e) {
    return null;
  }
}

async function fixtures(env) {
  const leagues = [
    [4328, "Premier League"],
    [4335, "Liga"],
    [4332, "Serie A"],
    [4331, "Bundesliga"],
    [4334, "Ligue 1"]
  ];
  const out = [];
  for (const [id, name] of leagues) {
    try {
      const r = await fetch("https://www.thesportsdb.com/api/v1/json/123/eventsnextleague.php?id=" + id);
      const d = await r.json();
      const evs = (d.events || []).slice(0, 3);
      for (const e of evs) {
        out.push("- " + name + " : " + e.strHomeTeam + " - " + e.strAwayTeam + " (" + (e.dateEvent || "") + " " + (e.strTime || "") + ")");
      }
    } catch (e) {}
  }
  return out.length ? out.join("\n") : "Aucun match trouve pour l'instant.";
}

async function handle(env, msg) {
  const chat_id = msg.chat && msg.chat.id;
  const text = (msg.text || "").trim();
  if (!chat_id || !text) return;
  const low = text.toLowerCase();

  if (low.startsWith("/start") || low.startsWith("/aide") || low.startsWith("/help")) {
    return send(env, chat_id, HELP, MENU);
  }

  if (low.startsWith("/matchs")) {
    return send(env, chat_id, "Prochains matchs reels :\n" + (await fixtures(env)) + "\n\nPour les virtuels, envoie la serie de scores puis /avis.");
  }

  if (low.startsWith("/resultat")) {
    const sc = parseScore(text.slice(9).trim());
    if (!sc) return send(env, chat_id, "Envoie le score ainsi : /resultat 2-1");
    await addResults(env, [sc]);
    const rows = await getRows(env, 500);
    return send(env, chat_id, "Enregistre : " + sc[0] + "-" + sc[1] + ". Total : " + rows.length + " matchs.");
  }

  if (low.startsWith("/serie")) {
    const tokens = text.slice(6).replace(/,/g, " ").split(/\s+/).filter(Boolean);
    const scores = tokens.map(parseScore).filter(Boolean);
    if (!scores.length) return send(env, chat_id, "Aucun score valide. Exemple : /serie 2-1 0-0 1-2");
    await addResults(env, scores);
    const rows = await getRows(env, 500);
    return send(env, chat_id, scores.length + " scores enregistres. Total : " + rows.length + " matchs.");
  }

  if (low.startsWith("/annuler")) {
    await env.DB.prepare("DELETE FROM results WHERE id = (SELECT MAX(id) FROM results)").run();
    const rows = await getRows(env, 500);
    return send(env, chat_id, "Dernier resultat retire. Total : " + rows.length + " matchs.");
  }

  if (low.startsWith("/stats") || low.startsWith("/avis") || low.startsWith("/prochain")) {
    let window = 30;
    const parts = text.split(/\s+/);
    if (parts[1] && /^\d+$/.test(parts[1])) window = Math.min(200, Math.max(5, Number(parts[1])));
    const rows = await getRows(env, 500);
    if (!rows.length) return send(env, chat_id, "Aucun resultat pour l'instant. Enregistre un score : /resultat 2-1");
    const st = analyse(rows.slice(-window));
    if (!st) return send(env, chat_id, "Pas assez de resultats.");

    if (low.startsWith("/stats")) return send(env, chat_id, block(st, "Tendances"));

    const best = [["1", st.home], ["X", st.draw], ["2", st.away]].sort((x, y) => y[1] - x[1])[0];
    const goals = [["Plus de 1,5 but", st.over15], ["Moins de 1,5 but", 100 - st.over15],
                   ["Plus de 2,5 but", st.over25], ["Moins de 2,5 but", 100 - st.over25]].sort((x, y) => y[1] - x[1])[0];
    const lines = [block(st, "Base statistique"), ""];
    lines.push("Ce que j'aurais joue : " + best[0]);
    lines.push("Tendance buts : " + goals[0]);
    if (st.top.length) lines.push("Score le plus frequent : " + st.top[0][0]);
    lines.push("Series en cours : 1 -> " + st.s1 + ", X -> " + st.sx + ", 2 -> " + st.s2 + ", +2,5 -> " + st.sO + ", -2,5 -> " + st.sU);
    lines.push("");
    const avis = await aiComment(env, st, best, goals);
    if (avis) { lines.push(""); lines.push(avis); }
    lines.push("Fiabilite : " + best[1] + "% de cas favorables sur les " + st.n + " derniers matchs.");
    lines.push("Ce n'est pas sur : chaque match virtuel reste un tirage independant.");
    return send(env, chat_id, lines.join("\n"));
  }

  const tokens = text.replace(/,/g, " ").split(/\s+/).filter(Boolean);
  const allScores = tokens.length >= 2 ? tokens.map(parseScore) : null;
  if (allScores && allScores.every(Boolean)) {
    await addResults(env, allScores);
    const rows = await getRows(env, 500);
    return send(env, chat_id, allScores.length + " scores enregistres. Total : " + rows.length + " matchs.");
  }

  const reply = await aiChat(env, text);
  if (reply) return send(env, chat_id, reply, MENU);
  return send(env, chat_id, "Je n'ai pas compris. Dis-moi par exemple : les matchs de ce soir, ou colle-moi une serie de scores comme 2-1 0-0 1-2.", MENU);
}

async function dailyDigest(env) {
  const target = env.CHANNEL_ID || env.OWNER_ID;
  if (!target) return;
  const rows = await getRows(env, 500);
  const lines = ["Point du jour - Boss Adriano", ""];
  if (rows.length) {
    const st = analyse(rows.slice(-30));
    if (st) {
      const best = [["1", st.home], ["X", st.draw], ["2", st.away]].sort((x, y) => y[1] - x[1])[0];
      lines.push("Sur les " + st.n + " derniers matchs enregistres :");
      lines.push("1 : " + st.home + "%   X : " + st.draw + "%   2 : " + st.away + "%");
      lines.push("Plus de 2,5 buts : " + st.over25 + "%   Les deux marquent : " + st.btts + "%");
      lines.push("Tendance majoritaire : " + best[0] + " (" + best[1] + "%)");
    }
  } else {
    lines.push("Aucun score enregistre pour l'instant. Envoie une serie : /serie 2-1 0-0 1-2");
  }
  lines.push("");
  lines.push("Statistiques du passe, pas des predictions.");
  await send(env, target, lines.join("\n"));
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dailyDigest(env));
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/setup") {
      const target = u.origin + "/";
      const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/setWebhook?url=" + encodeURIComponent(target));
      const j = await r.json().catch(() => ({}));
      const cmds = [
        { command: "start", description: "Demarrer et voir le menu" },
        { command: "matchs", description: "Les matchs reels a venir" },
        { command: "stats", description: "Tendances des derniers resultats" },
        { command: "avis", description: "Ce que j'aurais joue" },
        { command: "bilan", description: "Bilan des 7 derniers jours" },
        { command: "serie", description: "Enregistrer plusieurs scores" },
        { command: "resultat", description: "Enregistrer le dernier score" },
        { command: "annuler", description: "Retirer le dernier score" }
      ];
      try { await tg(env, "setMyCommands", { commands: cmds }); } catch (e) {}
      try { await tg(env, "setChatMenuButton", { menu_button: { type: "commands" } }); } catch (e) {}
      return new Response("setWebhook " + (j.ok ? "ok" : "echec") + " -> " + target + " " + JSON.stringify(j.description || ""), { headers: { "content-type": "text/plain" } });
    }
    if (u.pathname === "/dbcheck") {
      try {
        const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM results").first();
        return new Response("db ok, lignes=" + (r ? r.n : "?"), { headers: { "content-type": "text/plain" } });
      } catch (e) {
        return new Response("db erreur: " + String(e && e.message || e), { headers: { "content-type": "text/plain" } });
      }
    }
    if (u.pathname === "/status") {
      const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getWebhookInfo");
      return new Response(await r.text(), { headers: { "content-type": "application/json" } });
    }

    const url = new URL(request.url);
    if (request.method === "GET") return new Response("ok", { status: 200 });

    if (request.method !== "POST") return new Response("method", { status: 405 });

    let update;
    try { update = await request.json(); } catch (e) { return new Response("bad json", { status: 400 }); }

    if (update.callback_query) {
      const cq = update.callback_query;
      try { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id }); } catch (e) {}
      if (cq.message && cq.message.chat) {
        try { await handle(env, { chat: { id: cq.message.chat.id }, text: cq.data || "/start" }); } catch (e) {}
      }
      return new Response("ok", { status: 200 });
    }

    const msg = update.message || update.edited_message;
    if (msg) {
      try { await handle(env, msg); } catch (e) {
        try { await send(env, msg.chat.id, "Souci technique : " + String((e && e.message) || e)); } catch (x) {}
      }
    }
    return new Response("ok", { status: 200 });
  }
};
