// ==UserScript==
// @name         Facebook Online Contacts
// @namespace    https://github.com/TarpanQ/Facebook-online-contacts
// @version      0.1.0
// @description  Modifie à la volée la page facebook.com : masque les pubs de la colonne de droite et y réinjecte un panneau "Contacts".
// @match        https://www.facebook.com/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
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

  const PANEL_ID = 'foc-contacts-panel';
  const STORE_KEY = 'foc_contacts';

  const log = (...a) => CONFIG.debug && console.log('[FOC]', ...a);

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
    #${PANEL_ID} .foc-name { flex: 1; font-size: 15px; font-weight: 500; }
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
    list.push({ id, name });
    list.sort((a, b) => a.name.localeCompare(b.name));
    saveContacts(list);
    renderPanel(true);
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

  function hideSponsored(rail) {
    // Les titres de section de la colonne de droite sont des <h3>/<span>.
    // On remonte du titre "Sponsorisé" jusqu'au bloc enfant direct de la colonne.
    rail.querySelectorAll('h3, span').forEach((el) => {
      if (!SPONSORED_LABELS.includes(el.textContent.trim())) return;
      let block = el;
      while (block.parentElement && block.parentElement !== rail &&
             block.parentElement.children.length === 1) {
        block = block.parentElement;
      }
      // Le titre et les pubs sont frères : on masque leur conteneur de section.
      if (block.parentElement && block.parentElement !== rail &&
          !block.parentElement.querySelector(`#${PANEL_ID}`)) {
        block = block.parentElement;
      }
      if (block.style.display !== 'none') {
        block.style.display = 'none';
        log('Bloc sponsorisé masqué', block);
      }
    });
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

    const contacts = loadContacts();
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

      const name = document.createElement('span');
      name.className = 'foc-name';
      name.textContent = c.name;

      const rm = document.createElement('button');
      rm.className = 'foc-remove';
      rm.textContent = '✕';
      rm.title = 'Retirer';
      rm.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        saveContacts(loadContacts().filter((x) => x.id !== c.id));
        renderPanel(true);
      });

      a.append(img, name, rm);
      panel.append(a);
    }
  }

  function apply() {
    const rail = getRightRail();
    if (!rail) return;
    if (CONFIG.hideSponsored) hideSponsored(rail);
    if (CONFIG.showContactsPanel) renderPanel();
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
  observer.observe(document.body, { childList: true, subtree: true });

  GM_registerMenuCommand('Ajouter un contact', promptAddContact);
  GM_registerMenuCommand('Vider la liste des contacts', () => {
    if (confirm('Supprimer tous les contacts enregistrés ?')) { saveContacts([]); renderPanel(true); }
  });

  apply();
})();
