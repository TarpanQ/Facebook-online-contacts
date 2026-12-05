// ==UserScript==
// @name         Facebook Online Contacts
// @namespace    https://github.com/TarpanQ/Facebook-online-contacts
// @version      0.3.0
// @description  Modifie à la volée la page facebook.com : masque les pubs de la colonne de droite et y réinjecte un panneau "Contacts" avec le statut en ligne.
// @match        https://www.facebook.com/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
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
    debug: false,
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
  const presenceStats = { sockets: 0, frames: 0, updates: 0 };
  let presenceRerender = null;

  function recordPresence(list) {
    if (!Array.isArray(list)) return;
    const now = Date.now();
    for (const e of list) {
      if (!e || e.u == null) continue;
      const uid = String(e.u);
      const prev = presence.get(uid) || {};
      const lastActive = e.l ? e.l * 1000 : prev.lastActive || null;
      presence.set(uid, { active: e.p === 2, lastActive, seenAt: now });
      presenceStats.updates++;
    }
    if (!presenceRerender) {
      presenceRerender = setTimeout(() => { presenceRerender = null; renderPanel(true); }, 500);
    }
  }

  function handlePresencePayload(text) {
    try {
      const msg = JSON.parse(text);
      recordPresence(msg.list);
    } catch (err) { log('Présence illisible', err); }
  }

  const utf8 = new TextDecoder();

  // Décode une trame MQTT PUBLISH (le WebSocket peut en regrouper plusieurs).
  function parseMqttFrames(buf) {
    const bytes = new Uint8Array(buf);
    let i = 0;
    while (i < bytes.length) {
      const header = bytes[i++];
      let len = 0, mult = 1, b;
      do { b = bytes[i++]; len += (b & 0x7f) * mult; mult *= 128; } while (b & 0x80 && i < bytes.length);
      const end = i + len;
      if (end > bytes.length) return;
      if ((header >> 4) === 3) { // PUBLISH
        const qos = (header >> 1) & 3;
        const tlen = (bytes[i] << 8) | bytes[i + 1];
        const topic = utf8.decode(bytes.subarray(i + 2, i + 2 + tlen));
        let p = i + 2 + tlen + (qos ? 2 : 0);
        if (topic === '/orca_presence' || topic === '/presence') {
          presenceStats.frames++;
          const payload = bytes.subarray(p, end);
          if (payload[0] === 0x7b /* { */) {
            handlePresencePayload(utf8.decode(payload));
          } else if (payload[0] === 0x78 && typeof DecompressionStream === 'function') {
            // charge utile compressée (zlib)
            new Response(new Blob([payload]).stream().pipeThrough(new DecompressionStream('deflate')))
              .text().then(handlePresencePayload).catch((err) => log('zlib', err));
          }
        }
      }
      i = end;
    }
  }

  function onSocketMessage(ev) {
    const d = ev.data;
    if (d instanceof ArrayBuffer) parseMqttFrames(d);
    else if (d instanceof Blob) d.arrayBuffer().then(parseMqttFrames).catch(() => {});
  }

  (function hookWebSocket() {
    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const Native = W.WebSocket;
    if (!Native || Native.__focHooked) return;
    const Hooked = function (url, protocols) {
      const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
      if (/edge-chat|chat-e2ee|\/chat\?/.test(String(url))) {
        presenceStats.sockets++;
        ws.addEventListener('message', onSocketMessage);
        log('WebSocket Messenger intercepté', url);
      }
      return ws;
    };
    Hooked.prototype = Native.prototype;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Hooked[k] = Native[k];
    Hooked.__focHooked = true;
    W.WebSocket = Hooked;
  })();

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

  // Les messages de présence utilisent l'identifiant numérique : on le résout
  // à partir de la page de profil (requête same-origin avec les cookies).
  const resolving = new Set();
  async function resolveUid(contact) {
    if (/^\d+$/.test(contact.id)) return contact.id;
    const res = await fetch(`https://www.facebook.com/${encodeURIComponent(contact.id)}`, { credentials: 'include' });
    const html = await res.text();
    const m = html.match(/fb:\/\/profile\/(\d+)/) ||
              html.match(/"profile_owner":\{"id":"(\d+)"/) ||
              html.match(/"userVanity":"[^"]*","userID":"(\d+)"/);
    return m ? m[1] : null;
  }

  function ensureUids() {
    const list = loadContacts();
    for (const c of list) {
      if (c.uid || resolving.has(c.id)) continue;
      resolving.add(c.id);
      resolveUid(c).then((uid) => {
        if (!uid) { log('ID numérique introuvable pour', c.id); return; }
        const fresh = loadContacts();
        const target = fresh.find((x) => x.id === c.id);
        if (target) { target.uid = uid; saveContacts(fresh); renderPanel(true); }
      }).catch((err) => log('Résolution', c.id, err));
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
    const contacts = loadContacts()
      .map((c) => ({ ...c, status: statusOf(c) }))
      .sort((a, b) => rank[a.status.kind] - rank[b.status.kind] || a.name.localeCompare(b.name));
    panel.innerHTML = `
      <div class="foc-header">
        <span>Contacts</span>
        <button class="foc-add" title="Ajouter un contact">+</button>
      </div>
      ${contacts.length ? '' : '<div class="foc-empty">Aucun contact. Cliquez sur + pour en ajouter.</div>'}
    `;
    panel.querySelector('.foc-add').addEventListener('click', promptAddContact);

    for (const c of contacts) {
      const a = document.createElement('a');
      a.className = 'foc-item';
      a.href = `https://www.facebook.com/messages/t/${encodeURIComponent(c.id)}`;
      a.title = `Écrire à ${c.name}`;

      const img = document.createElement('img');
      img.className = 'foc-avatar';
      img.loading = 'lazy';
      img.src = `https://graph.facebook.com/${encodeURIComponent(c.id)}/picture?type=square`;
      img.onerror = () => { img.removeAttribute('src'); };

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
        renderPanel(true);
      });

      a.append(pic, text, rm);
      panel.append(a);
    }
  }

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
  GM_registerMenuCommand('Vider la liste des contacts', () => {
    if (confirm('Supprimer tous les contacts enregistrés ?')) { saveContacts([]); renderPanel(true); }
  });

  GM_registerMenuCommand('Diagnostic statut en ligne', () => {
    const lines = loadContacts().map((c) => {
      const st = statusOf(c);
      return `${c.name} (uid ${c.uid || '?'}) : ${st.label || 'aucune donnée'}`;
    });
    alert(`Connexions Messenger interceptées : ${presenceStats.sockets}\n` +
      `Trames de présence : ${presenceStats.frames}, mises à jour : ${presenceStats.updates}\n` +
      `Utilisateurs connus : ${presence.size}\n\n${lines.join('\n') || 'Aucun contact.'}`);
  });

  function start() {
    observer.observe(document.body, { childList: true, subtree: true });
    apply();
    setInterval(() => renderPanel(true), 60000); // rafraîchit les "il y a X min"
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
