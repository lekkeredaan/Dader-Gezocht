/* ══════════════════════════════════════════════════════════════
   DADER GEZOCHT — spelserver (Vercel-functie)
   Alle acties van spelers lopen hierlangs: POST /api/game  { action, ... }

   De telefoons lezen de openbare stand (games/<code>) rechtstreeks uit
   Firebase. Alles wat geheim is (dader, kaarten, getuigenkennis, stemmen)
   staat in de kluis en komt alleen via deze functie naar buiten, en dan
   alleen het deel dat voor die ene speler bedoeld is.
   ══════════════════════════════════════════════════════════════ */

const crypto = require('crypto');
const db = require('../lib/db');
const ai = require('../lib/ai');
const { fallbackCase } = require('../lib/fallback-case');

const MIN_PLAYERS = 4, MAX_PLAYERS = 10;
// Access codes: sold and managed on ravotters.nl (the master code lives there too, as ADMIN_CODE)
const CODE_API = process.env.DG_CODE_API || 'https://www.ravotters.nl/api/codes/verify';
const GAME_SLUG = 'dader-gezocht';
const STUCK_MS = 6 * 60 * 1000;   // generating for longer than this: interrupted, may start again
const MAX_AI_CASES_PER_DAY = Number(process.env.DG_MAX_AI_CASES_PER_DAY || 150);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

class Oops extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const need = (cond, msg, status) => { if (!cond) throw new Oops(msg, status); };

const cleanName = s => String(s ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
const cleanCode = s => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
const validToken = t => typeof t === 'string' && /^[a-f0-9]{32,64}$/.test(t);
const today = () => new Date().toISOString().slice(0, 10);

function genCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return c;
}
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// Spel + kluis + wie er vraagt
async function load(body, { member = true } = {}) {
  const code = cleanCode(body.code);
  need(code.length === 6, 'Die dossiercode klopt niet.');
  need(validToken(body.token), 'Sessie ongeldig. Herlaad de pagina.');
  const pid = db.pidOf(body.token);
  const [game, vault] = await Promise.all([db.get(`games/${code}`), db.get(db.vaultPath(code))]);
  need(game && vault, 'Dit dossier bestaat niet (meer).', 404);
  if (member) need(game.players?.[pid], 'Je doet niet mee aan deze zaak.', 403);
  return { code, pid, game, vault, isHost: vault.hostPid === pid };
}

const publicCase = k => ({
  title: k.title, intro: k.intro, ai: k.source === 'ai',
  chars: k.characters.map(c => ({ name: c.name, role: c.role, blurb: c.blurb, portrait: c.portrait || null })),
  witnesses: k.witnesses.map(w => ({ name: w.name, role: w.role, blurb: w.blurb, portrait: w.portrait || null })),
});

function cardFor(vault, pid) {
  const idx = vault.assign?.[pid];
  if (idx === undefined || !vault.case) return null;
  const c = vault.case.characters[idx];
  const culprit = idx === vault.case.culpritIndex;
  return culprit
    ? { idx, name: c.name, role: c.role, culprit: true, truth: vault.case.culpritTruth, cover: vault.case.coverStory }
    : { idx, name: c.name, role: c.role, culprit: false, secret: c.secret, knows: c.knows || [] };
}

// Is the access code valid? Checks with ravotters.nl. The 72 hours start at first use.
// Who is asking (IP + Vercel's location estimate)? Passed on to ravotters.nl so its
// guess-lock and master-code alert look at the player, not at this server.
function clientInfo(req) {
  const h = (req && req.headers) || {};
  const dec = (v) => { try { return v ? decodeURIComponent(v) : null; } catch (e) { return v || null; } };
  const lat = parseFloat(h['x-vercel-ip-latitude']), lon = parseFloat(h['x-vercel-ip-longitude']);
  return {
    ip: String(h['x-forwarded-for'] || '').split(',')[0].trim() || null,
    geo: Number.isFinite(lat) && Number.isFinite(lon)
      ? { lat, lon, city: dec(h['x-vercel-ip-city']), region: dec(h['x-vercel-ip-country-region']), country: h['x-vercel-ip-country'] || null }
      : null,
  };
}

// Grens per IP: LIMIT_PER_WINDOW controles per kwartier (teller in de kluis, sleutel = hash van het IP).
// Zonder IP (lokaal testen) geen grens.
const LIMIT_PER_WINDOW = Number(process.env.DG_LIMIT_PER_KWARTIER || 12);
async function ipLimit(client) {
  if (!client?.ip) return;
  const win = Math.floor(Date.now() / 900000);
  const key = crypto.createHash('sha256').update('ip:' + client.ip).digest('hex').slice(0, 16);
  const n = await db.swap(`${db.indexPath()}/limit/${win}/${key}`, v => (Number(v) || 0) < LIMIT_PER_WINDOW ? (Number(v) || 0) + 1 : undefined);
  if (n === undefined) {
    console.warn('toegangscode: te veel pogingen', JSON.stringify({ ip: key, win }));
    need(false, 'Te veel pogingen vanaf dit adres. Wacht een kwartier en probeer het dan opnieuw.', 429);
  }
  // oude kwartieren opruimen (één keer per nieuw kwartier is genoeg; fouten negeren)
  if (n === 1) db.del(`${db.indexPath()}/limit/${win - 2}`).catch(() => {});
}

async function checkAccess(raw, client) {
  const access = String(raw ?? '').trim().toUpperCase().slice(0, 40);
  need(access, 'Vul je toegangscode in.');
  await ipLimit(client);
  if (db.MEMORY && !process.env.DG_CODE_API) {          // local testing without ravotters.nl
    need(access === 'TEST-0000', 'Deze toegangscode bestaat niet. Controleer de code uit je mail.', 403);
    return { expiresAt: new Date(Date.now() + 72 * 3600e3).toISOString() };
  }
  let j = null;
  try {
    const r = await fetch(CODE_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.RELAY_SECRET ? { 'x-ravotters-relay': process.env.RELAY_SECRET } : {}) },
      body: JSON.stringify({ code: access, gameSlug: GAME_SLUG, ip: client?.ip || undefined, geo: client?.geo || undefined }),
      signal: AbortSignal.timeout(10000),
    });
    j = await r.json();
  } catch (e) { j = null; }
  need(j && typeof j.valid === 'boolean', 'De toegangscode kon niet gecontroleerd worden. Probeer het zo opnieuw.', 503);
  if (!j.valid) {
    // log zonder de ingevulde code zelf: alleen reden en een hash van het IP
    console.warn('toegangscode fout', JSON.stringify({ reden: j.reason || 'onbekend', ip: client?.ip ? crypto.createHash('sha256').update('ip:' + client.ip).digest('hex').slice(0, 8) : null, land: client?.geo?.country || null }));
    need(j.reason !== 'too_many_attempts', 'Te veel foute pogingen. Wacht tien minuten en probeer het dan opnieuw.', 429);
    need(false, j.reason === 'expired'
      ? 'Deze toegangscode is verlopen. Een code werkt 72 uur vanaf het eerste gebruik.'
      : 'Deze toegangscode bestaat niet. Controleer de code uit je mail.', 403);
  }
  return { expiresAt: j.expiresAt || null };
}

// ── Acties ────────────────────────────────────────────────────────
const actions = {
  async checkCode(body, client) { return checkAccess(body.access, client); },

  async create(body, client) {
    need(validToken(body.token), 'Sessie ongeldig. Herlaad de pagina.');
    const name = cleanName(body.name);
    need(name, 'Vul een naam in.');
    const access = await checkAccess(body.access, client);
    const mode = body.mode === 'stad' ? 'stad' : 'tafel';
    const questions = Math.min(3, Math.max(1, Math.round(Number(body.questions) || 2)));
    let rounds = Math.min(5, Math.max(3, Math.round(Number(body.rounds) || 5)));
    let locations = null;
    if (mode === 'stad') {
      const locs = Array.isArray(body.locations) ? body.locations : [];
      need(locs.length >= 3 && locs.length <= 5, 'Zet 3 tot 5 plekken op de kaart.');
      locations = locs.map(l => ({ lat: Number(l.lat), lng: Number(l.lng) }));
      need(locations.every(l => Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180 && (l.lat || l.lng)), 'Een van de plekken klopt niet.');
      rounds = locations.length;
    }
    const pid = db.pidOf(body.token);
    let code = '';
    for (let i = 0; i < 8; i++) {
      code = genCode();
      if (!(await db.get(`games/${code}/createdAt`))) break;
      code = '';
    }
    need(code, 'Kon geen dossiercode maken. Probeer het opnieuw.', 500);
    const now = Date.now();
    const game = {
      createdAt: now, status: 'lobby', mode, config: { rounds, questions }, hostId: pid, round: 0,
      nr: String(Math.floor(1000 + Math.random() * 9000)),
      players: { [pid]: { name, at: now } },
    };
    if (locations) game.locations = locations;
    await db.put(db.vaultPath(code), { createdAt: now, hostPid: pid, accessExpiresAt: access.expiresAt, theme: String(body.theme ?? '').replace(/["<>\n\r]/g, ' ').trim().slice(0, 60) });
    await db.put(`games/${code}`, game);
    await db.patch(db.indexPath(), { [`codes/${code}`]: now }).catch(() => {});
    return { code, pid };
  },

  async join(body) {
    const { code, pid, game } = await load(body, { member: false });
    if (game.players?.[pid]) return { code, pid };   // was er al: gewoon terug naar binnen
    need(game.status === 'lobby', 'Deze zaak is al begonnen.');
    const name = cleanName(body.name);
    need(name, 'Vul een naam in.');
    const others = Object.values(game.players || {});
    need(others.length < MAX_PLAYERS, `Deze zaak zit vol (${MAX_PLAYERS} spelers).`);
    need(!others.some(p => p.name.toLowerCase() === name.toLowerCase()), 'Die naam is al bezet. Kies een andere.');
    await db.put(`games/${code}/players/${pid}`, { name, at: Date.now() });
    return { code, pid };
  },

  async leave(body) {
    const { code, pid, game, isHost } = await load(body);
    need(game.status === 'lobby', 'De zaak loopt al.');
    need(!isHost, 'De host kan de lobby niet verlaten.');
    await db.del(`games/${code}/players/${pid}`);
    return {};
  },

  async start(body) {
    const { code, game, vault, isHost } = await load(body);
    need(isHost, 'Alleen de host kan de zaak openen.', 403);
    // zonder starttijd (net omgezet door een ander verzoek) telt het niet als vastgelopen
    const stuck = game.status === 'generating' && !!Number(game.genAt) && Date.now() - Number(game.genAt) > STUCK_MS;
    need(game.status === 'lobby' || stuck, game.status === 'generating' ? 'Het dossier wordt al samengesteld.' : 'De zaak is al geopend.');
    const pids = Object.keys(game.players || {});
    need(pids.length >= MIN_PLAYERS, `Je hebt minstens ${MIN_PLAYERS} spelers nodig.`);
    need(pids.length <= MAX_PLAYERS, `Maximaal ${MAX_PLAYERS} spelers.`);
    // Twee keer tegelijk openen: maar één verzoek mag de status omzetten (anders twee AI-zaken)
    const won = await db.swap(`games/${code}/status`, s => (s === 'lobby' || (s === 'generating' && stuck)) ? 'generating' : undefined);
    need(won, 'Het dossier wordt al samengesteld.');
    await db.patch(`games/${code}`, { genAt: Date.now() });

    const rounds = game.config.rounds;
    let kase = null, why = '';
    try {
      if (!ai.hasAI()) why = 'geen sleutel';
      else {
        const used = await db.swap(`${db.indexPath()}/daily/${today()}`, v => (Number(v) || 0) < MAX_AI_CASES_PER_DAY ? (Number(v) || 0) + 1 : undefined);
        if (used === undefined) why = 'daglimiet';
        else {
          kase = await ai.generateCase({ n: pids.length, rounds, theme: vault.theme, mode: game.mode });
        }
      }
    } catch (e) { why = e.message; console.error('zaak genereren mislukt:', e.message); }
    if (!kase) kase = fallbackCase(pids.length, rounds);

    try {
      const order = shuffle(kase.characters.map((_, i) => i));
      const assign = {};
      shuffle(pids).forEach((pid, i) => { assign[pid] = order[i]; });
      const table = game.mode === 'tafel';
      const now = Date.now();
      await db.patch(db.vaultPath(code), { case: kase, assign, startedAt: now, fallbackReason: why || null });
      await db.patch(`games/${code}`, {
        status: 'playing', startedAt: now, case: publicCase(kase), assign,
        round: table ? 1 : 0,
        evidence: table ? { 0: { ...kase.evidence[0], at: now } } : null,
      });
    } catch (e) {
      await db.patch(`games/${code}`, { status: 'lobby' }).catch(() => {});
      throw e;
    }
    return { ai: kase.source === 'ai' };
  },

  // Alles wat alleen voor deze speler is: zijn kaart, zijn verhoren, zijn vragen
  async state(body) {
    const { pid, game, vault, isHost } = await load(body);
    const round = game.round || 0;
    return {
      pid, isHost,
      card: cardFor(vault, pid),
      chats: vault.chats?.[pid] || {},
      asked: Number(vault.asked?.[pid]?.[`r${round}`]) || 0,
      voted: vault.votes?.[pid] || null,
    };
  },

  // Tafelmodus: volgende ronde, volgend bewijsstuk
  async next(body) {
    const { code, game, vault, isHost } = await load(body);
    need(isHost, 'Alleen de host kan naar de volgende ronde.', 403);
    need(game.status === 'playing' && game.mode === 'tafel', 'Dat kan nu niet.');
    const round = game.round || 1;
    need(round < game.config.rounds, 'Dit was de laatste ronde.');
    await db.patch(`games/${code}`, { round: round + 1, [`evidence/${round}`]: { ...vault.case.evidence[round], at: Date.now() } });
    return { round: round + 1 };
  },

  // Stadsmodus: een speler staat op een plek (of de host geeft het bewijs toch vrij)
  async unlock(body) {
    const { code, pid, game, vault } = await load(body);
    need(game.status === 'playing' && game.mode === 'stad', 'Dat kan nu niet.');
    const idx = Math.round(Number(body.idx));
    need(idx >= 0 && idx < game.config.rounds, 'Die plek bestaat niet.');
    if (game.evidence?.[idx]) return { already: true };
    const found = Object.keys(game.evidence || {}).length;
    await db.patch(`games/${code}`, {
      round: found + 1,
      [`evidence/${idx}`]: { ...vault.case.evidence[idx], at: Date.now(), by: game.players[pid].name },
    });
    return { round: found + 1 };
  },

  async accuse(body) {
    const { code, game, isHost } = await load(body);
    need(isHost, 'Alleen de host kan de beschuldigingsronde starten.', 403);
    need(game.status === 'playing', 'Dat kan nu niet.');
    if (game.mode === 'tafel') need((game.round || 0) >= game.config.rounds, 'Speel eerst alle rondes.');
    await db.patch(`games/${code}`, { status: 'accusing' });
    return {};
  },

  async vote(body) {
    const { code, pid, game } = await load(body);
    need(game.status === 'accusing', 'De beschuldigingsronde is niet open.');
    const target = String(body.target || '');
    need(game.players?.[target], 'Kies een verdachte.');
    need(target !== pid, 'Je kunt jezelf niet beschuldigen.');
    await db.put(`${db.vaultPath(code)}/votes/${pid}`, target);
    await db.put(`games/${code}/voted/${pid}`, true);
    return {};
  },

  async reveal(body) {
    const { code, game, vault, isHost } = await load(body);
    need(isHost, 'Alleen de host kan de onthulling starten.', 403);
    need(game.status === 'accusing', 'Dat kan nu niet.');
    const kase = vault.case, assign = vault.assign || {}, votes = vault.votes || {};
    const culpritPid = Object.keys(assign).find(p => assign[p] === kase.culpritIndex);
    const detectives = Object.keys(game.players).filter(p => p !== culpritPid);
    const correct = {};
    for (const p of Object.keys(game.players)) correct[p] = votes[p] === culpritPid;
    const right = detectives.filter(p => correct[p]).length;
    const needed = Math.floor(detectives.length / 2) + 1;   // meer dan de helft
    await db.patch(`games/${code}`, {
      status: 'revealed', endedAt: Date.now(),
      reveal: {
        culpritPid, culpritIdx: kase.culpritIndex, votes, correct, right, needed,
        detectives: detectives.length, caught: right >= needed,
        solution: kase.solution,
        secrets: kase.characters.map((c, i) => i === kase.culpritIndex ? kase.culpritTruth : c.secret),
      },
    });
    return {};
  },

  async ask(body) {
    const { code, pid, game, vault } = await load(body);
    need(game.status === 'playing', 'Verhoren kan alleen tijdens het onderzoek.');
    const wid = Math.round(Number(body.wid));
    const witness = vault.case?.witnesses?.[wid];
    need(witness, 'Die getuige bestaat niet.');
    const question = String(body.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    need(question.length >= 2, 'Typ eerst een vraag.');
    const round = game.round || 0, key = `r${round}`;
    const history = Object.values(vault.chats?.[pid]?.[`w${wid}`] || {});
    // Eerst afschrijven, dan pas antwoorden: dubbel tikken levert geen gratis vraag op
    // Tegelijk verstuurde vragen tellen elk mee: per vraag één AI-aanroep, nooit meer dan de limiet
    const asked = await db.swap(`${db.vaultPath(code)}/asked/${pid}/${key}`, v => (Number(v) || 0) < game.config.questions ? (Number(v) || 0) + 1 : undefined);
    need(asked !== undefined, 'Je vragen voor deze ronde zijn op.');
    let answer = '';
    try {
      if (ai.hasAI()) answer = await ai.witnessAnswer(vault.case, witness, history, question);
    } catch (e) { console.error('getuige mislukt:', e.message); }
    if (!answer) answer = ai.scriptedAnswer(witness, history, question);
    // uniek per ronde + vraagnummer (max 5 rondes, 3 vragen), zodat vragen die tegelijk binnenkomen elkaar niet overschrijven
    await db.put(`${db.vaultPath(code)}/chats/${pid}/w${wid}/m${round}${asked}`, { q: question, a: answer, r: round });
    return { answer, left: game.config.questions - asked };
  },
};

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Alleen POST' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const fn = body && Object.prototype.hasOwnProperty.call(actions, body.action) ? actions[body.action] : null;
  if (!fn) return res.status(400).json({ ok: false, error: 'Onbekende actie' });
  try {
    const out = await fn(body, clientInfo(req));
    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    if (e instanceof Oops) return res.status(e.status).json({ ok: false, error: e.message });
    console.error(`actie ${body.action} mislukt:`, e.message);
    return res.status(500).json({ ok: false, error: 'Er ging iets mis op de server. Probeer het opnieuw.' });
  }
}

module.exports = handler;
module.exports.actions = actions;
