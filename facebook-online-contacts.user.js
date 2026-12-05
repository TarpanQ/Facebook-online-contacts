// ==UserScript==
// @name         Facebook Online Contacts
// @namespace    https://github.com/TarpanQ/Facebook-online-contacts
// @version      0.5.0
// @description  Modifie à la volée la page facebook.com : masque les pubs de la colonne de droite et y réinjecte un panneau "Contacts" (vos amis, mis à jour chaque jour) avec le statut en ligne.
// @match        https://www.facebook.com/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        GM_info
// @grant        GM_openInTab
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------
  const CONFIG = {
    hideSponsored: true,      // masquer le bloc "Sponsorisé" de la colonne de droite
    showContactsPanel: true,  // injecter le panneau Contacts
    debug: GM_getValue('foc_debug', false), // journal [FOC] dans la console (menu Tampermonkey)
  };

  // Libellés possibles du bloc pub selon la langue de l'interface.
  const SPONSORED_LABELS = ['Sponsorisé', 'Sponsored', 'Gesponsert', 'Patrocinado', 'Sponsorizzato'];

  // Libellés du bloc anniversaires.
  const BIRTHDAY_LABELS = ['Anniversaires', 'Birthdays', 'Geburtstage', 'Cumpleaños', 'Compleanni', 'Aniversários'];

  const PANEL_ID = 'foc-contacts-panel';
  const STORE_KEY = 'foc_contacts';

  const log = (...a) => CONFIG.debug && console.log('[FOC]', ...a);

  // ---------------------------------------------------------------------------
  // Statut en ligne : écoute des messages de présence envoyés par Facebook
  // ---------------------------------------------------------------------------
  // Facebook n'expose pas d'API publique de présence. Le client web reçoit en
  // revanche les mises à jour via sa connexion WebSocket MQTT (topic
  // "/orca_presence", charge utile JSON : {"list":[{"u":<id>,"p":2,"l":<ts>}]},
  // p = 2 signifiant « actif »). On intercepte ces messages, installés le plus
  // tôt possible (@run-at document-start) pour ne pas rater la liste initiale.
  const RECENT_MINUTES = 15;            // "actif récemment" en dessous de ce seuil
  const presence = new Map();           // uid -> { active: bool, lastActive: ms|null, seenAt: ms }
  const presenceStats = {
    hookedAt: new Date().toISOString(),
    sockets: [],                        // voir hookWebSocket
    topics: new Map(),                  // "chemin topic" -> { count, sample }
    frames: 0, updates: 0,
    formats: { json: 0, zlib: 0, unknown: 0 },
    unknownSample: '',
    snippets: [],                       // extraits autour des mots-clés de présence
    errors: [],
  };
  let presenceRerender = null;

  const noteError = (where, err) => {
    const msg = `${where} : ${err && err.message ? err.message : err}`;
    if (presenceStats.errors.length < 10) presenceStats.errors.push(msg);
    log(msg);
  };

  const hex = (bytes, n = 24) => Array.from(bytes.subarray(0, n), (b) => b.toString(16).padStart(2, '0')).join(' ');
  const latin1 = new TextDecoder('latin1');
  // Ne garde que le texte lisible d'une trame binaire (les octets non imprimables deviennent "·").
  const printable = (bytes, max = 200) =>
    latin1.decode(bytes.subarray(0, max * 2)).replace(/[^\x20-\x7e]+/g, '·').slice(0, max);

  // Mots-clés qui trahissent des données de présence, quel que soit le format.
  const PRESENCE_WORDS = /presence|last_?active|active_?status|is_?active|active_?now|online_?status|availability/i;
  const SOCKET_LABEL = (s) => s.path.replace(/^\/ws\//, '');

  function scanKeywords(sock, text, origin) {
    const re = new RegExp(PRESENCE_WORDS.source, 'gi');
    let m, n = 0;
    while ((m = re.exec(text)) && n < 3) {
      n++;
      sock.hits++;
      if (presenceStats.snippets.length < 25) {
        const from = Math.max(0, m.index - 120);
        presenceStats.snippets.push(`[${SOCKET_LABEL(sock)}${origin}] …${text.slice(from, m.index + 180).replace(/[^\x20-\x7e]+/g, '·')}…`);
      }
    }
  }

  // Les entrées de présence ont connu plusieurs formats : on accepte les clés
  // courtes (u/p/l) et longues (userId/presence/lastActive…).
  function recordPresence(list) {
    if (!Array.isArray(list)) return;
    const now = Date.now();
    for (const e of list) {
      if (!e) continue;
      const rawId = e.u ?? e.userId ?? e.user_id ?? e.uid ?? e.id;
      if (rawId == null) continue;
      const uid = String(rawId);
      const p = e.presenceStatus ?? e.p ?? e.presence ?? e.status;
      const l = e.lastActiveTimeSeconds ?? e.l ?? e.lat ?? e.lastActive ?? e.last_active_time;
      const prev = presence.get(uid) || {};
      // 0 ou -1 = heure inconnue (statut masqué) : on ne garde qu'un horodatage plausible.
      const n = Number(l);
      const lastActive = n > 1e9 ? (n < 1e12 ? n * 1000 : n) : prev.lastActive || null;
      const active = p === 2 || p === '2' || p === true || p === 'active' || p === 'ACTIVE';
      presence.set(uid, { active, lastActive, seenAt: now });
      presenceStats.updates++;
    }
    if (!presenceRerender) {
      presenceRerender = setTimeout(() => { presenceRerender = null; renderPanel(true); }, 500);
    }
  }

  function handlePresencePayload(text) {
    try {
      const msg = JSON.parse(text);
      recordPresence(msg.list || msg.presence || msg.users || (Array.isArray(msg) ? msg : null));
    } catch (err) { noteError('Présence illisible', err); }
  }

  const utf8 = new TextDecoder();
  const PRESENCE_TOPICS = /presence/i;  // /orca_presence, /presence, …

  const inflate = (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).text();

  function decodePayload(payload) {
    if (payload[0] === 0x7b /* { */ || payload[0] === 0x5b /* [ */) {
      presenceStats.formats.json++;
      handlePresencePayload(utf8.decode(payload));
    } else if (payload[0] === 0x78 && typeof DecompressionStream === 'function') {
      presenceStats.formats.zlib++;
      inflate(payload).then(handlePresencePayload).catch((err) => noteError('zlib', err));
    } else {
      presenceStats.formats.unknown++;
      if (!presenceStats.unknownSample) presenceStats.unknownSample = hex(payload);
    }
  }

  const isTopic = (s) => s.length > 0 && s.length < 200 && /^[\x21-\x7e]+$/.test(s);

  // Décode les paquets MQTT d'une connexion. Un paquet peut être coupé sur
  // plusieurs messages WebSocket : le reste est gardé pour le message suivant.
  function parseMqtt(sock, chunk) {
    let bytes = chunk;
    if (sock.buf) { bytes = new Uint8Array(sock.buf.length + chunk.length); bytes.set(sock.buf); bytes.set(chunk, sock.buf.length); }
    sock.buf = null;
    let i = 0;
    while (i < bytes.length) {
      const start = i;
      const header = bytes[i++];
      const type = header >> 4;
      if (type < 1 || type > 14) { sock.mqtt = false; return; }
      let len = 0, mult = 1, b, ok = false;
      for (let k = 0; k < 4 && i < bytes.length; k++) {
        b = bytes[i++]; len += (b & 0x7f) * mult; mult *= 128;
        if (!(b & 0x80)) { ok = true; break; }
      }
      if (!ok || i + len > bytes.length) {
        if (bytes.length - start > 4 * 1024 * 1024) { sock.mqtt = false; return; }
        sock.buf = bytes.slice(start);         // paquet incomplet : on attend la suite
        return;
      }
      const end = i + len;
      sock.packets++;
      if (type === 3) { // PUBLISH
        const qos = (header >> 1) & 3;
        const tlen = (bytes[i] << 8) | bytes[i + 1];
        const topic = utf8.decode(bytes.subarray(i + 2, i + 2 + tlen));
        if (!isTopic(topic)) { sock.mqtt = false; return; }
        sock.mqtt = true;
        const payload = bytes.subarray(i + 2 + tlen + (qos ? 2 : 0), end);
        const key = `${SOCKET_LABEL(sock)} ${topic}`;
        const t = presenceStats.topics.get(key) || { count: 0, sample: printable(payload, 60) };
        t.count++;
        presenceStats.topics.set(key, t);
        if (PRESENCE_TOPICS.test(topic)) {
          presenceStats.frames++;
          decodePayload(payload);
        } else if (payload[0] === 0x78 && sock.inflated < 100 && typeof DecompressionStream === 'function') {
          // Charge utile compressée d'un autre topic : on y cherche aussi les mots-clés.
          sock.inflated++;
          inflate(payload).then((txt) => scanKeywords(sock, txt, ` ${topic} zlib`)).catch(() => {});
        }
      }
      i = end;
    }
  }

  // Format actuel (gateway.facebook.com/ws/streamcontroller) : un en-tête binaire
  // suivi d'un objet JSON {"publishId":…,"presenceUpdates":[{"userId":"…",
  // "presenceStatus":2,"lastActiveTimeSeconds":…}]}. presenceStatus 2 = actif.
  // Un objet coupé sur plusieurs messages est complété avec le suivant.
  function jsonEnd(text, start) {
    let depth = 0, inStr = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; }
      else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return i + 1;
    }
    return -1;
  }

  function parsePresenceUpdates(sock, bytes) {
    const text = (sock.pending || '') + utf8.decode(bytes);
    sock.pending = '';
    let from = 0;
    for (;;) {
      const start = text.indexOf('{"', from);
      if (start < 0) return;
      const end = jsonEnd(text, start);
      if (end < 0) {                         // objet incomplet : on attend la suite
        if (text.length - start < 256 * 1024) sock.pending = text.slice(start);
        return;
      }
      const chunk = text.slice(start, end);
      if (chunk.includes('"presenceUpdates"')) {
        try {
          const msg = JSON.parse(chunk);
          presenceStats.frames++;
          presenceStats.formats.json++;
          recordPresence(msg.presenceUpdates);
        } catch (err) { noteError('presenceUpdates', err); }
      }
      from = end;
    }
  }

  // Photo et nom des contacts : la synchronisation Messenger (lightspeed) envoie
  // des lignes [5,"deleteThenInsertContact"|"verifyContactRowExists",[19,"<id>"],
  // [19,"…"],"<url photo>",…,"<nom>",…] dans du JSON encodé en chaîne. Le nom est
  // la première chaîne après la photo qui n'est ni une URL ni un chemin
  // (deleteThenInsertContact intercale des liens de secours et des horodatages).
  const lsContacts = new Map();         // uid -> { pic, name }
  let lsApply = null;
  const unescapeLs = (x) => x
    .replace(/\\+u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\+\//g, '/').replace(/\\+"/g, '"');
  const LS_CONTACT = /(?:deleteThenInsertContact|verifyContactRowExists)\\+",\[19,\\+"(\d+)\\+"\],\[19,\\+"\d+\\+"\],\\+"(https:(?:(?!\\+").)+)\\+"/g;
  const LS_STRING = /\\+"((?:(?!\\+").)*)\\+"/g;
  const isUrlish = (x) => /^(?:https?:|\\*\/)/.test(x);

  function lsNameAfter(text, from) {
    const row = text.slice(from, from + 4000);
    const stop = row.search(/\]\],\[1,\[5,|\[5,\\+"/);   // fin de la ligne
    const scope = stop > 0 ? row.slice(0, stop) : row;
    LS_STRING.lastIndex = 0;
    let m;
    while ((m = LS_STRING.exec(scope))) {
      if (m[1] && !isUrlish(m[1]) && !/^-?\d+$/.test(m[1])) return unescapeLs(m[1]);
    }
    return '';
  }

  function scanLsContacts(bytes) {
    const text = utf8.decode(bytes);
    if (!text.includes('ContactRowExists') && !text.includes('InsertContact')) return;
    let m, found = 0;
    LS_CONTACT.lastIndex = 0;
    while ((m = LS_CONTACT.exec(text))) {
      lsContacts.set(m[1], { pic: unescapeLs(m[2]), name: lsNameAfter(text, LS_CONTACT.lastIndex) });
      found++;
    }
    if (found && !lsApply) lsApply = setTimeout(() => { lsApply = null; applyLsContacts(); }, 1000);
  }

  // Complète les contacts enregistrés : photo à jour, et vrai nom si le nom
  // affiché n'est que l'identifiant du profil.
  function applyLsContacts() {
    const list = loadContacts();
    let changed = false;
    for (const c of list) {
      const info = c.uid && lsContacts.get(c.uid);
      if (!info) continue;
      if (info.pic && c.pic !== info.pic) { c.pic = info.pic; changed = true; }
      // v0.4.1 a pu enregistrer un lien à la place du nom : on le répare.
      const badName = c.name === c.id || isUrlish(c.name) || c.name.includes('media_fallback');
      if (info.name && badName && c.name !== info.name) { c.name = info.name; changed = true; }
    }
    if (changed) { saveContacts(list); renderPanel(true); }
  }

  function onBinary(sock, bytes) {
    sock.binary++;
    sock.bytes += bytes.length;
    if (sock.pending || !/lightspeed/.test(sock.path)) parsePresenceUpdates(sock, bytes);
    const lightspeed = /lightspeed/.test(sock.path);
    // Échantillons bruts des connexions autres que la messagerie (où passent les messages privés).
    if (!lightspeed && sock.samples.length < 8) {
      sock.samples.push(`#${sock.binary} ${bytes.length} o | ${hex(bytes, 16)} | ${printable(bytes, 160)}`);
    }
    scanKeywords(sock, latin1.decode(bytes), '');
    if (lightspeed) { try { scanLsContacts(bytes); } catch (err) { noteError('Contacts', err); } }
    if (sock.mqtt !== false) parseMqtt(sock, bytes);
  }

  // ev.data peut venir d'un autre contexte JS que celui du script (bac à sable
  // Tampermonkey) : on évite instanceof, qui échoue d'un contexte à l'autre.
  const kindOf = (x) => Object.prototype.toString.call(x).slice(8, -1);

  function onSocketMessage(sock, ev) {
    const d = ev.data;
    try {
      const k = kindOf(d);
      if (k === 'ArrayBuffer') onBinary(sock, new Uint8Array(d));
      else if (k === 'Blob') d.arrayBuffer().then((ab) => onBinary(sock, new Uint8Array(ab))).catch((err) => noteError('Blob', err));
      else {
        sock.text++;
        const s = String(d);
        if (sock.samples.length < 8) sock.samples.push(`texte : ${s.slice(0, 160)}`);
        scanKeywords(sock, s, ' texte');
      }
    } catch (err) { noteError('Trame', err); }
  }

  (function hookWebSocket() {
    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const Native = W.WebSocket;
    if (!Native || Native.__focHooked) return;
    const Hooked = function (url, protocols) {
      const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
      try {
        const u = new URL(String(url), location.href);
        const sock = {
          host: u.host, path: u.pathname, openedAt: Date.now(),
          binary: 0, text: 0, bytes: 0, packets: 0, hits: 0, inflated: 0,
          mqtt: null, buf: null, pending: '', samples: [],
        };
        presenceStats.sockets.push(sock);
        // On écoute toutes les connexions : les trames MQTT sont décodées, les autres seulement échantillonnées.
        ws.addEventListener('message', (ev) => onSocketMessage(sock, ev));
        log('WebSocket intercepté', u.host + u.pathname);
      } catch (err) { noteError('Hook', err); }
      return ws;
    };
    Hooked.prototype = Native.prototype;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Hooked[k] = Native[k];
    Hooked.__focHooked = true;
    W.WebSocket = Hooked;
  })();

  function presenceReport() {
    const cut = (s, n = 300) => (s.length > n ? s.slice(0, n) + '…' : s);
    const mqttLabel = (s) => (s.mqtt === true ? 'MQTT' : s.mqtt === false ? 'pas MQTT' : 'MQTT ?');
    const sockets = presenceStats.sockets.map((s) =>
      `  ${s.host}${s.path} : ${mqttLabel(s)}, binaire ${s.binary} (${Math.round(s.bytes / 1024)} Ko, ${s.packets} paquets), texte ${s.text}, mots-clés ${s.hits}`);
    const topics = [...presenceStats.topics.entries()]
      .sort((a, b) => b[1].count - a[1].count).slice(0, 60)
      .map(([name, t]) => cut(`  ${name} × ${t.count}  [${t.sample}]`, 200));
    const samples = presenceStats.sockets.filter((s) => s.samples.length)
      .flatMap((s) => [`  ${s.path} :`, ...s.samples.map((x) => cut(`    ${x}`))]);
    const contacts = loadContacts().map((c) => {
      const st = statusOf(c);
      return `  ${c.name} (uid ${c.uid || '?'}) : ${st.label || 'aucune donnée'}`;
    });
    return [
      `Facebook Online Contacts ${typeof GM_info !== 'undefined' ? GM_info.script.version : ''}`,
      `Navigateur : ${navigator.userAgent}`,
      `Page : ${location.pathname}`,
      `Hook installé : ${presenceStats.hookedAt}, maintenant : ${new Date().toISOString()}`,
      `WebSocket interceptés : ${presenceStats.sockets.length}`, ...sockets,
      `Topics MQTT : ${presenceStats.topics.size}`, ...topics,
      `Trames de présence : ${presenceStats.frames} (JSON ${presenceStats.formats.json}, zlib ${presenceStats.formats.zlib}, inconnu ${presenceStats.formats.unknown})`,
      presenceStats.unknownSample ? `Exemple format inconnu : ${presenceStats.unknownSample}` : '',
      `Mises à jour de présence : ${presenceStats.updates}, utilisateurs connus : ${presence.size}, dont en ligne : ${[...presence.values()].filter((s) => s.active).length}`,
      `Extraits avec mots-clés de présence : ${presenceStats.snippets.length}`, ...presenceStats.snippets.map((x) => cut(`  ${x}`, 320)),
      `Échantillons bruts (hors messagerie) :`, ...(samples.length ? samples : ['  aucun']),
      presenceStats.errors.length ? `Erreurs :\n  ${presenceStats.errors.join('\n  ')}` : 'Erreurs : aucune',
      `Contacts :`, ...(contacts.length ? contacts : ['  aucun']),
    ].filter(Boolean).join('\n');
  }

  function statusOf(contact) {
    const st = contact.uid && presence.get(contact.uid);
    if (!st) return { kind: 'unknown', label: '' };
    if (st.active) return { kind: 'online', label: 'En ligne' };
    if (st.lastActive) {
      const min = Math.max(1, Math.round((Date.now() - st.lastActive) / 60000));
      const label = min < 60 ? `Actif il y a ${min} min`
        : min < 1440 ? `Actif il y a ${Math.round(min / 60)} h`
        : `Actif il y a ${Math.round(min / 1440)} j`;
      return { kind: min <= RECENT_MINUTES ? 'recent' : 'offline', label };
    }
    return { kind: 'offline', label: 'Hors ligne' };
  }

  // ---------------------------------------------------------------------------
  // Synchronisation de « Mes amis »
  // ---------------------------------------------------------------------------
  // Facebook n'offre pas d'API pour la liste d'amis. On ouvre la page
  // facebook.com/friends/list dans un onglet en arrière-plan ; le script, qui
  // tourne aussi dans cet onglet, y observe les requêtes GraphQL que la page
  // fait elle-même pour charger la liste, puis rejoue la requête de pagination
  // (même doc_id, curseur suivant) jusqu'au bout. Les liens « profile_id » de la
  // page servent de secours. Le résultat est stocké (GM_setValue) et l'onglet se ferme.
  const FRIENDS_URL = 'https://www.facebook.com/friends/list';
  const SYNC_REQ_KEY = 'foc_sync_request';     // horodatage de la demande
  const SYNC_RESULT_KEY = 'foc_sync_result';   // { at, ok, friends:[…], report }
  const SYNC_EVERY_MS = 24 * 3600 * 1000;
  const SYNC_TIMEOUT_MS = 90 * 1000;
  const W_ = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const isSyncTab = window.top === window &&
    location.pathname.startsWith('/friends') &&
    Date.now() - GM_getValue(SYNC_REQ_KEY, 0) < SYNC_TIMEOUT_MS;

  // Parcourt un objet JSON et renvoie les « connexions » Relay (edges + page_info).
  function findConnections(root) {
    const out = [];
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 200000) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (Array.isArray(o.edges) && o.page_info) out.push(o);
      for (const k in o) { const v = o[k]; if (v && typeof v === 'object') stack.push(v); }
    }
    return out;
  }

  const picOf = (u) => (u.profile_picture || u.profilePicture || u.profile_pic || u.image || u.photo || {}).uri || null;

  // Un « ami » : objet avec un identifiant numérique et un nom.
  function userOf(edge) {
    const cands = [edge && edge.node, edge && edge.node && edge.node.node, edge && edge.node && edge.node.user,
      edge && edge.node && edge.node.profile, edge];
    for (const n of cands) {
      if (n && /^\d{5,}$/.test(String(n.id || '')) && typeof n.name === 'string' && n.name) {
        return { uid: String(n.id), name: n.name, pic: picOf(n) || (edge.node && picOf(edge.node)) };
      }
    }
    // Certaines listes donnent title.text + url + image sans id direct.
    const n = edge && edge.node;
    if (n && n.title && n.title.text && n.url) {
      const m = String(n.url).match(/profile\.php\?id=(\d+)|[?&]id=(\d+)/);
      const id = (n.node && n.node.id) || (m && (m[1] || m[2]));
      if (id && /^\d{5,}$/.test(String(id))) return { uid: String(id), name: n.title.text, pic: picOf(n) };
    }
    return null;
  }

  const parseGraphqlText = (text) => String(text).replace(/^for \(;;\);/, '').split('\n')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

  function runFriendsSync() {
    const report = { started: new Date().toISOString(), requests: [], pages: 0, dom: 0, errors: [] };
    const byQuery = new Map();               // nom de la requête -> Map(uid -> ami)
    const domFriends = new Map();            // liens « profile_id » de la page
    let best = null;                         // { body, conn, friendly, users }
    let done = false;
    const addTo = (friendly, u) => {
      if (!byQuery.has(friendly)) byQuery.set(friendly, new Map());
      const m = byQuery.get(friendly);
      if (u && !m.has(u.uid)) m.set(u.uid, u);
    };
    // Préfère la requête de la liste d'amis, écarte suggestions et invitations.
    const score = (e) => e.users + (e.body ? 500 : 0) +
      (/friends?_?list|all_?friends|friends_?all/i.test(e.friendly) ? 2000 : /friend/i.test(e.friendly) ? 1000 : 0) -
      (/pymk|suggest|request|mutual|birthday/i.test(e.friendly) ? 5000 : 0) +
      (/pagination|refetch/i.test(e.friendly) ? 300 : 0) - (failed.has(e.friendly) ? 10000 : 0);
    const failed = new Set();                // requêtes dont le rejeu n'a rien donné
    const collected = () => {
      const out = new Map(domFriends);
      if (best) for (const [k, v] of byQuery.get(best.friendly) || []) out.set(k, v);
      if (best && best.friendly !== 'html' && /friend/i.test(best.friendly)) {
        for (const [k, v] of byQuery.get('html') || []) out.set(k, v);
      }
      return out;
    };

    function consider(body, json, friendly) {
      for (const conn of findConnections(json)) {
        const users = conn.edges.map(userOf).filter(Boolean);
        if (!users.length) continue;
        users.forEach((u) => addTo(friendly, u));
        const entry = { body, conn, friendly, users: users.length };
        const req = report.requests.find((r) => r.friendly === friendly);
        if (req) req.users += users.length; else report.requests.push({ friendly, users: users.length });
        if (!best || score(entry) >= score(best)) best = entry;
      }
    }

    // 1. Requêtes GraphQL faites par la page (fetch et XMLHttpRequest).
    const bodyToString = (b) => {
      if (!b) return '';
      if (typeof b === 'string') return b;
      try { return new URLSearchParams(b).toString(); } catch { return ''; }
    };
    const onGraphql = (body, text) => {
      try {
        const params = new URLSearchParams(body);
        const friendly = params.get('fb_api_req_friendly_name') || '?';
        for (const json of parseGraphqlText(text)) consider(body, json, friendly);
      } catch (err) { report.errors.push(`graphql : ${err.message}`); }
    };
    const origFetch = W_.fetch;
    W_.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = String((input && input.url) || input);
        if (/\/api\/graphql/.test(url)) {
          const body = bodyToString(init && init.body);
          p.then((r) => r.clone().text()).then((t) => onGraphql(body, t)).catch(() => {});
        }
      } catch { /* ignore */ }
      return p;
    };
    const XHR = W_.XMLHttpRequest.prototype;
    const origOpen = XHR.open, origSend = XHR.send;
    XHR.open = function (m, url) { this.__focUrl = String(url); return origOpen.apply(this, arguments); };
    XHR.send = function (body) {
      if (/\/api\/graphql/.test(this.__focUrl || '')) {
        const b = bodyToString(body);
        this.addEventListener('load', () => { try { onGraphql(b, this.responseText); } catch { /* ignore */ } });
      }
      return origSend.apply(this, arguments);
    };

    // 2. Données préchargées dans le HTML, et liens « profile_id » de la page.
    function scanPage() {
      for (const s of document.querySelectorAll('script[type="application/json"]')) {
        if (!s.textContent.includes('page_info')) continue;
        try { consider(null, JSON.parse(s.textContent), 'html'); } catch { /* ignore */ }
      }
      for (const a of document.querySelectorAll('a[href*="profile_id="]')) {
        const m = a.href.match(/profile_id=(\d+)/);
        const name = (a.innerText || a.getAttribute('aria-label') || '').split('\n').map((x) => x.trim()).filter(Boolean)[0];
        if (!m || !name || domFriends.has(m[1])) continue;
        const img = a.querySelector('image, img');
        const pic = img ? img.getAttribute('xlink:href') || img.getAttribute('href') || img.src : null;
        domFriends.set(m[1], { uid: m[1], name, pic });
        report.dom++;
      }
    }

    // 3. Rejoue la requête de pagination jusqu'à la fin de la liste.
    async function paginate() {
      const W = W_;
      while (best && best.body && !failed.has(best.friendly) && best.conn.page_info.has_next_page && report.pages < 100) {
        const params = new URLSearchParams(best.body);
        let vars;
        try { vars = JSON.parse(params.get('variables') || '{}'); } catch { return; }
        const cursor = best.conn.page_info.end_cursor;
        if (!cursor) return;
        let set = false;
        for (const k of ['cursor', 'after']) if (k in vars) { vars[k] = cursor; set = true; }
        if (!set) vars.cursor = cursor;
        for (const k of ['count', 'first']) if (k in vars) vars[k] = Math.max(vars[k], 50);
        params.set('variables', JSON.stringify(vars));
        const res = await W.fetch('/api/graphql/', {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        const text = await res.text();
        const prev = best;
        let next = null;
        for (const json of parseGraphqlText(text)) {
          for (const conn of findConnections(json)) {
            const users = conn.edges.map(userOf).filter(Boolean);
            if (users.length) { users.forEach((u) => addTo(prev.friendly, u)); next = conn; }
          }
        }
        report.pages++;
        if (!next || next.page_info.end_cursor === cursor) { failed.add(prev.friendly); break; }
        best = { ...prev, conn: next };
      }
    }

    // Fait défiler la page pour déclencher le chargement (et capturer la pagination).
    function nudge() {
      window.scrollTo(0, document.body.scrollHeight);
      for (const el of document.querySelectorAll('div')) {
        if (el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
          el.scrollTop = el.scrollHeight;
        }
      }
    }

    async function finish(ok) {
      if (done) return;
      done = true;
      scanPage();
      report.ended = new Date().toISOString();
      report.best = best ? { friendly: best.friendly, replayable: !!best.body, hasNext: !!best.conn.page_info.has_next_page } : null;
      const friends = collected();
      report.count = friends.size;
      report.queries = [...byQuery.entries()].map(([k, m]) => `${k}:${m.size}`);
      GM_setValue(SYNC_RESULT_KEY, JSON.stringify({ at: Date.now(), ok: ok && friends.size > 0, friends: [...friends.values()], report }));
      GM_setValue(SYNC_REQ_KEY, 0);
      setTimeout(() => window.close(), 500);
    }

    async function loop() {
      const t0 = Date.now();
      let stable = 0, last = -1;
      while (Date.now() - t0 < SYNC_TIMEOUT_MS - 10000) {
        await new Promise((r) => setTimeout(r, 2000));
        scanPage();
        if (best && best.body) {
          try { await paginate(); } catch (err) { report.errors.push(`pagination : ${err.message}`); }
          if (!best.conn.page_info.has_next_page && !failed.has(best.friendly)) return finish(true);
        }
        nudge();
        const n = collected().size;
        stable = n === last ? stable + 1 : 0;
        last = n;
        if (stable >= 6 && n) return finish(true);   // plus rien de nouveau depuis 12 s
      }
      finish(collected().size > 0);
    }

    const go = () => loop().catch((err) => { report.errors.push(err.message); finish(false); });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
    else go();
  }

  // Côté page normale : lancer la synchro et intégrer son résultat.
  function requestFriendsSync(manual) {
    const pending = Date.now() - GM_getValue(SYNC_REQ_KEY, 0) < SYNC_TIMEOUT_MS;
    if (pending) return;
    GM_setValue(SYNC_REQ_KEY, Date.now());
    friendsSyncState = 'running';
    renderPanel(true);
    syncTab = GM_openInTab(FRIENDS_URL, { active: false, insert: true, setParent: true });
    // Si l'onglet ne répond pas, on abandonne proprement.
    setTimeout(() => {
      if (friendsSyncState === 'running') { friendsSyncState = 'failed'; GM_setValue(SYNC_REQ_KEY, 0); closeSyncTab(); renderPanel(true); }
    }, SYNC_TIMEOUT_MS + 5000);
    log('Synchro des amis lancée', manual ? '(manuelle)' : '(quotidienne)');
  }

  let syncTab = null;
  const closeSyncTab = () => { try { if (syncTab && !syncTab.closed) syncTab.close(); } catch { /* ignore */ } syncTab = null; };
  let friendsSyncState = 'idle';               // idle | running | failed | done
  const HIDDEN_KEY = 'foc_hidden';             // amis retirés à la main (non réimportés)

  function applySyncResult(raw) {
    let res;
    try { res = JSON.parse(raw); } catch { return; }
    closeSyncTab();
    if (!res || !res.ok) { friendsSyncState = 'failed'; renderPanel(true); return; }
    const hidden = new Set(JSON.parse(GM_getValue(HIDDEN_KEY, '[]')));
    const list = loadContacts();
    const byUid = new Map(list.filter((c) => c.uid).map((c) => [c.uid, c]));
    const kept = list.filter((c) => c.src !== 'friends');           // contacts ajoutés à la main
    for (const f of res.friends) {
      if (hidden.has(f.uid)) continue;
      const manual = byUid.get(f.uid);
      if (manual && manual.src !== 'friends') { if (!manual.pic && f.pic) manual.pic = f.pic; continue; }
      kept.push({ id: f.uid, uid: f.uid, name: f.name, pic: f.pic || (manual && manual.pic) || undefined, src: 'friends' });
    }
    kept.sort((a, b) => a.name.localeCompare(b.name));
    saveContacts(kept);
    GM_setValue('foc_friends_synced_at', res.at);
    friendsSyncState = 'done';
    renderPanel(true);
  }

  function friendsSyncLabel() {
    const at = GM_getValue('foc_friends_synced_at', 0);
    if (friendsSyncState === 'running') return 'Mise à jour des amis…';
    if (friendsSyncState === 'failed') return 'Échec de la mise à jour des amis (voir le diagnostic)';
    return at ? `Amis mis à jour le ${new Date(at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}` : '';
  }

  function syncReport() {
    let res;
    try { res = JSON.parse(GM_getValue(SYNC_RESULT_KEY, 'null')); } catch { res = null; }
    if (!res) return 'Synchro des amis : jamais lancée';
    return `Synchro des amis : ${new Date(res.at).toISOString()}, ${res.ok ? 'réussie' : 'échouée'}, ${res.friends.length} amis\n` +
      `  ${JSON.stringify(res.report)}`;
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------
  GM_addStyle(`
    #${PANEL_ID} {
      margin: 8px 8px 16px;
      padding: 8px 0;
      border-radius: 8px;
      font-family: inherit;
      color: var(--primary-text, #050505);
    }
    #${PANEL_ID} .foc-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 8px 8px; font-weight: 600; font-size: 17px;
      color: var(--secondary-text, #65676b);
    }
    #${PANEL_ID} .foc-add {
      cursor: pointer; border: none; background: transparent;
      font-size: 20px; line-height: 1; color: var(--secondary-text, #65676b);
      border-radius: 50%; width: 32px; height: 32px;
    }
    #${PANEL_ID} .foc-actions { display: flex; gap: 4px; }
    #${PANEL_ID} .foc-sync {
      cursor: pointer; border: none; background: transparent;
      font-size: 18px; line-height: 1; color: var(--secondary-text, #65676b);
      border-radius: 50%; width: 32px; height: 32px;
    }
    #${PANEL_ID} .foc-sync:hover { background: var(--hover-overlay, rgba(0,0,0,.05)); }
    #${PANEL_ID} .foc-spin { animation: foc-spin 1s linear infinite; }
    @keyframes foc-spin { to { transform: rotate(360deg); } }
    #${PANEL_ID} .foc-sync-info { padding: 0 8px 4px; font-size: 12px; color: var(--secondary-text, #65676b); }
    #${PANEL_ID} .foc-sync-info:empty { display: none; }
    #${PANEL_ID} .foc-more {
      display: block; width: 100%; margin-top: 4px; padding: 8px; border: none; border-radius: 8px;
      background: transparent; cursor: pointer; text-align: left; font-size: 13px;
      color: var(--secondary-text, #65676b);
    }
    #${PANEL_ID} .foc-more:hover,
    #${PANEL_ID} .foc-add:hover,
    #${PANEL_ID} .foc-item:hover { background: var(--hover-overlay, rgba(0,0,0,.05)); }
    #${PANEL_ID} .foc-item {
      display: flex; align-items: center; gap: 12px;
      padding: 8px; border-radius: 8px; text-decoration: none; color: inherit;
    }
    #${PANEL_ID} .foc-avatar {
      width: 36px; height: 36px; border-radius: 50%; object-fit: cover;
      background: var(--comment-background, #e4e6eb); flex: none;
    }
    #${PANEL_ID} .foc-pic { position: relative; flex: none; width: 36px; height: 36px; }
    #${PANEL_ID} .foc-dot {
      position: absolute; right: -1px; bottom: -1px; width: 10px; height: 10px;
      border-radius: 50%; border: 2px solid var(--card-background, #fff);
    }
    #${PANEL_ID} .foc-dot.online { background: #31a24c; }
    #${PANEL_ID} .foc-dot.recent { background: #f7b928; }
    #${PANEL_ID} .foc-dot.offline, #${PANEL_ID} .foc-dot.unknown { display: none; }
    #${PANEL_ID} .foc-text { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    #${PANEL_ID} .foc-name { font-size: 15px; font-weight: 500; }
    #${PANEL_ID} .foc-status { font-size: 12px; color: var(--secondary-text, #65676b); }
    #${PANEL_ID} .foc-status:empty { display: none; }
    #${PANEL_ID} .foc-remove {
      visibility: hidden; cursor: pointer; border: none; background: transparent;
      color: var(--secondary-text, #65676b); font-size: 14px;
    }
    #${PANEL_ID} .foc-item:hover .foc-remove { visibility: visible; }
    #${PANEL_ID} .foc-empty { padding: 4px 8px; font-size: 13px; color: var(--secondary-text, #65676b); }
  `);

  // ---------------------------------------------------------------------------
  // Stockage des contacts (liste gérée par l'utilisateur)
  // ---------------------------------------------------------------------------
  const loadContacts = () => {
    try { return JSON.parse(GM_getValue(STORE_KEY, '[]')); } catch { return []; }
  };
  const saveContacts = (list) => GM_setValue(STORE_KEY, JSON.stringify(list));

  function promptAddContact() {
    const input = prompt(
      'Lien du profil Facebook (ex. https://www.facebook.com/zuck ou ...profile.php?id=4) :'
    );
    if (!input) return;
    const id = parseProfileId(input.trim());
    if (!id) { alert('Lien de profil non reconnu.'); return; }
    const name = prompt('Nom à afficher :', id) || id;
    const list = loadContacts().filter((c) => c.id !== id);
    list.push(/^\d+$/.test(id) ? { id, name, uid: id } : { id, name });
    list.sort((a, b) => a.name.localeCompare(b.name));
    saveContacts(list);
    renderPanel(true);
  }

  // Page de profil (requête same-origin avec les cookies) : identifiant
  // numérique et photo, pour les contacts absents de la synchro Messenger.
  async function fetchProfileInfo(contact) {
    const url = /^\d+$/.test(contact.id)
      ? `https://www.facebook.com/profile.php?id=${contact.id}`
      : `https://www.facebook.com/${encodeURIComponent(contact.id)}`;
    const html = await (await fetch(url, { credentials: 'include' })).text();
    const id = /^\d+$/.test(contact.id) ? contact.id : (
      html.match(/fb:\/\/profile\/(\d+)/) ||
      html.match(/"profile_owner":\{"id":"(\d+)"/) ||
      html.match(/"userVanity":"[^"]*","userID":"(\d+)"/) || [])[1];
    const pm = html.match(/"profilePicLarge":\{"uri":"([^"]+)"/) ||
               html.match(/"profilePicNormal":\{"uri":"([^"]+)"/) ||
               html.match(/"profilePic\d+":\{"uri":"([^"]+)"/) ||
               html.match(/"profile_picture":\{"uri":"([^"]+)"/) ||
               html.match(/<meta property="og:image" content="([^"]+)"/);
    const pic = pm ? unescapeLs(pm[1]).replace(/&amp;/g, '&') : null;
    return { uid: id || null, pic };
  }

  const resolving = new Set();
  function ensureUids() {
    const list = loadContacts();
    for (const c of list) {
      if ((c.uid && c.pic) || resolving.has(c.id)) continue;
      if (c.uid && lsContacts.has(c.uid)) continue;
      resolving.add(c.id);
      fetchProfileInfo(c).then(({ uid, pic }) => {
        if (!uid) log('ID numérique introuvable pour', c.id);
        const fresh = loadContacts();
        const target = fresh.find((x) => x.id === c.id);
        if (!target) return;
        let changed = false;
        if (uid && !target.uid) { target.uid = uid; changed = true; }
        if (pic && !target.pic) { target.pic = pic; changed = true; }
        if (changed) { saveContacts(fresh); applyLsContacts(); renderPanel(true); }
      }).catch((err) => log('Profil', c.id, err));
    }
  }

  function parseProfileId(str) {
    try {
      const url = new URL(str, location.origin);
      const qid = url.searchParams.get('id');
      if (qid) return qid;
      const slug = url.pathname.split('/').filter(Boolean)[0];
      if (slug && slug !== 'profile.php') return slug;
    } catch { /* pas une URL : on accepte un identifiant brut */ }
    return /^[\w.]+$/.test(str) ? str : null;
  }

  // ---------------------------------------------------------------------------
  // Modifications de la page
  // ---------------------------------------------------------------------------
  const getRightRail = () => document.querySelector('div[role="complementary"]');

  // Cherche le titre d'une section de la colonne (hors de notre panneau).
  function findHeading(rail, labels) {
    for (const el of rail.querySelectorAll('h2, h3, h4, span')) {
      if (el.closest(`#${PANEL_ID}`)) continue;
      if (labels.includes(el.textContent.trim())) return el;
    }
    return null;
  }

  // Remonte d'un titre jusqu'au bloc de sa section : on suit les ancêtres à
  // enfant unique, puis on monte d'un cran (le titre et le contenu sont frères).
  function sectionOf(heading, rail) {
    let block = heading;
    while (block.parentElement && block.parentElement !== rail &&
           block.parentElement.children.length === 1) {
      block = block.parentElement;
    }
    if (block.parentElement && block.parentElement !== rail &&
        !block.parentElement.querySelector(`#${PANEL_ID}`)) {
      block = block.parentElement;
    }
    return block;
  }

  const commonAncestor = (a, b) => { let x = a; while (x && !x.contains(b)) x = x.parentElement; return x; };
  const childOf = (el, ancestor) => { while (el.parentElement !== ancestor) el = el.parentElement; return el; };

  // Ordre voulu dans la colonne : Anniversaires, Contacts, Sponsorisé.
  function arrangeRail(rail) {
    const spH = findHeading(rail, SPONSORED_LABELS);
    const bdH = findHeading(rail, BIRTHDAY_LABELS);
    let sp = null, bd = null;
    if (spH && bdH) {
      // Les deux sections existent : elles sont enfants de leur ancêtre commun.
      const container = commonAncestor(spH, bdH);
      sp = childOf(spH, container);
      bd = childOf(bdH, container);
      // Si Sponsorisé est avant Anniversaires, on remonte Anniversaires.
      if (bd.compareDocumentPosition(sp) & Node.DOCUMENT_POSITION_PRECEDING) {
        container.insertBefore(bd, sp);
        log('Anniversaires remonté au-dessus de Sponsorisé');
      }
    } else if (spH) {
      sp = sectionOf(spH, rail);
    } else if (bdH) {
      bd = sectionOf(bdH, rail);
    }

    if (CONFIG.hideSponsored && sp && sp.style.display !== 'none') {
      sp.style.display = 'none';
      log('Bloc sponsorisé masqué', sp);
    }

    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (bd) {
      if (bd.nextElementSibling !== panel) bd.after(panel);
    } else if (sp) {
      if (sp.previousElementSibling !== panel) sp.before(panel);
    }
  }

  function renderPanel(force = false) {
    const rail = getRightRail();
    if (!rail) return;
    let panel = document.getElementById(PANEL_ID);
    if (panel && !force) return;

    if (!panel) {
      panel = document.createElement('div');
      panel.id = PANEL_ID;
      // Le contenu défilant de la colonne : premier descendant qui a des enfants multiples.
      const host = rail.querySelector('div[data-visualcompletion="ignore-dynamic"]') || rail.firstElementChild || rail;
      host.prepend(panel);
    }

    ensureUids();
    const rank = { online: 0, recent: 1, offline: 2, unknown: 3 };
    const all = loadContacts()
      .map((c) => ({ ...c, status: statusOf(c) }))
      .sort((a, b) => rank[a.status.kind] - rank[b.status.kind] || a.name.localeCompare(b.name));
    // Avec toute la liste d'amis, on n'affiche d'office que les personnes actives.
    const active = all.filter((c) => c.status.kind === 'online' || c.status.kind === 'recent');
    const rest = all.length - active.length;
    const contacts = showAllContacts || all.length <= 15 ? all : active;
    const syncing = friendsSyncState === 'running';
    panel.innerHTML = `
      <div class="foc-header">
        <span>Contacts</span>
        <span class="foc-actions">
          <button class="foc-sync${syncing ? ' foc-spin' : ''}" title="Mettre à jour la liste d'amis">⟳</button>
          <button class="foc-add" title="Ajouter un contact">+</button>
        </span>
      </div>
      <div class="foc-sync-info"></div>
      ${all.length ? '' : '<div class="foc-empty">Aucun contact. Cliquez sur ⟳ pour importer vos amis, ou sur + pour en ajouter un.</div>'}
      ${all.length && !contacts.length ? '<div class="foc-empty">Personne n\'est en ligne pour le moment.</div>' : ''}
    `;
    panel.querySelector('.foc-sync-info').textContent = friendsSyncLabel();
    panel.querySelector('.foc-add').addEventListener('click', promptAddContact);
    panel.querySelector('.foc-sync').addEventListener('click', () => requestFriendsSync(true));

    for (const c of contacts) {
      const a = document.createElement('a');
      a.className = 'foc-item';
      a.href = `https://www.facebook.com/messages/t/${encodeURIComponent(c.id)}`;
      a.title = `Écrire à ${c.name}`;

      const img = document.createElement('img');
      img.className = 'foc-avatar';
      img.loading = 'lazy';
      const picUrl = (c.uid && lsContacts.get(c.uid)?.pic) || c.pic;
      if (picUrl) img.src = picUrl;
      img.alt = '';
      img.onerror = () => {
        img.removeAttribute('src');
        // Lien expiré : on l'oublie pour en récupérer un nouveau.
        const fresh = loadContacts();
        const t = fresh.find((x) => x.id === c.id);
        if (t && t.pic === picUrl) { delete t.pic; saveContacts(fresh); resolving.delete(c.id); }
      };

      const pic = document.createElement('span');
      pic.className = 'foc-pic';
      const dot = document.createElement('span');
      dot.className = `foc-dot ${c.status.kind}`;
      pic.append(img, dot);

      const text = document.createElement('span');
      text.className = 'foc-text';
      const name = document.createElement('span');
      name.className = 'foc-name';
      name.textContent = c.name;
      const status = document.createElement('span');
      status.className = 'foc-status';
      status.textContent = c.status.label;
      text.append(name, status);

      const rm = document.createElement('button');
      rm.className = 'foc-remove';
      rm.textContent = '✕';
      rm.title = 'Retirer';
      rm.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        saveContacts(loadContacts().filter((x) => x.id !== c.id));
        if (c.src === 'friends') {   // ne pas le réimporter à la prochaine synchro
          const hidden = new Set(JSON.parse(GM_getValue(HIDDEN_KEY, '[]')));
          hidden.add(c.uid);
          GM_setValue(HIDDEN_KEY, JSON.stringify([...hidden]));
        }
        renderPanel(true);
      });

      a.append(pic, text, rm);
      panel.append(a);
    }

    if (all.length > 15 && rest > 0) {
      const more = document.createElement('button');
      more.className = 'foc-more';
      more.textContent = showAllContacts ? 'Afficher seulement les personnes actives' : `Afficher les ${rest} autres`;
      more.addEventListener('click', () => { showAllContacts = !showAllContacts; renderPanel(true); });
      panel.append(more);
    }
  }
  let showAllContacts = false;

  function apply() {
    const rail = getRightRail();
    if (!rail) return;
    if (CONFIG.showContactsPanel) renderPanel();
    arrangeRail(rail);
  }

  // ---------------------------------------------------------------------------
  // Facebook est une SPA : on réapplique à chaque mutation (avec anti-rebond)
  // ---------------------------------------------------------------------------
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; apply(); });
  });

  GM_registerMenuCommand('Ajouter un contact', promptAddContact);
  GM_registerMenuCommand('Mettre à jour la liste d\'amis', () => requestFriendsSync(true));
  GM_registerMenuCommand('Vider la liste des contacts', () => {
    if (confirm('Supprimer tous les contacts enregistrés ?')) { saveContacts([]); renderPanel(true); }
  });

  GM_registerMenuCommand(`Mode debug : ${CONFIG.debug ? 'désactiver' : 'activer'}`, () => {
    GM_setValue('foc_debug', !CONFIG.debug);
    alert(`Mode debug ${CONFIG.debug ? 'désactivé' : 'activé'}. Rechargez la page.`);
  });
  GM_registerMenuCommand('Diagnostic statut en ligne (copier)', () => {
    const report = presenceReport() + '\n' + syncReport();
    console.log('[FOC]\n' + report);
    try { GM_setClipboard(report, 'text'); } catch { /* presse-papiers indisponible */ }
    alert(report + '\n\n(Rapport copié dans le presse-papiers et affiché dans la console.)');
  });

  function start() {
    observer.observe(document.body, { childList: true, subtree: true });
    apply();
    setInterval(() => renderPanel(true), 60000); // rafraîchit les "il y a X min"
    // Résultat de la synchro des amis (écrit par l'onglet de synchro).
    GM_addValueChangeListener(SYNC_RESULT_KEY, (key, oldVal, newVal) => applySyncResult(newVal));
    // Mise à jour quotidienne de la liste d'amis.
    const checkDaily = () => {
      if (Date.now() - GM_getValue('foc_friends_synced_at', 0) > SYNC_EVERY_MS &&
          Date.now() - GM_getValue('foc_sync_last_try', 0) > 3600 * 1000) {
        GM_setValue('foc_sync_last_try', Date.now());
        requestFriendsSync(false);
      }
    };
    setTimeout(checkDaily, 15000);
    setInterval(checkDaily, 3600 * 1000);
  }
  if (isSyncTab) runFriendsSync();             // onglet de synchro : pas de panneau
  else if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
