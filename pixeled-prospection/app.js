(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
  const eur = (n) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(n);
  const pad = (n) => String(n).padStart(2, '0');
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const isoOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const fmtDate = (v) => (ISO.test(v || '') ? `${v.slice(8)}/${v.slice(5, 7)}/${v.slice(0, 4)}` : v || '');
  const toDate = (v) => (ISO.test(v || '') ? new Date(v + 'T00:00:00Z') : v || null);

  /* ---------- stockage local chiffré (IndexedDB + AES-GCM) ---------- */
  let dbp;
  const idb = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('pixeled-prospection', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const idbGet = async (k) => { const d = await idb(); return new Promise((res, rej) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
  const idbSet = async (k, v) => { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); };
  const idbDel = async (k) => { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); };

  const enc = new TextEncoder(), dec = new TextDecoder();
  const EMPTY = () => ({ rows: [], other: [], file: '', at: 0 });
  let db = EMPTY();
  let key = null; // clé de chiffrement : seulement en mémoire, jamais enregistrée

  async function deriveKey(pw, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj, function (k, v) { const o = this[k]; return o instanceof Date ? { $d: o.getTime() } : v; })));
    return { iv, data };
  }
  async function unseal(p) {
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: p.iv }, key, p.data);
    return JSON.parse(dec.decode(buf), (k, v) => (v && typeof v === 'object' && '$d' in v ? new Date(v.$d) : v));
  }

  let saveTimer;
  const persist = async () => { if (key) await idbSet('db', await seal(db)); };
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persist().catch(() => toast('Enregistrement impossible sur ce téléphone.')), 300);
  };
  const flush = () => { clearTimeout(saveTimer); return persist().catch(() => {}); };

  /* ---------- compte : e-mail + mot de passe ---------- */
  const AWAY_MS = 10 * 60e3; // verrouillage après 10 min hors de l'appli
  let awayAt = 0, hasAcct = false, fails = 0;
  const setMsg = (t) => { $('#lock-msg').textContent = t; };

  async function showLock() {
    key = null;
    db = EMPTY();
    closeSheet();
    $('#app').hidden = true;
    $('#list').innerHTML = '';
    let acct = null;
    try { acct = await idbGet('acct'); } catch { /* ignore */ }
    hasAcct = !!acct;
    $('#lock').hidden = false;
    $('#lock-title').textContent = hasAcct ? 'Connexion' : 'Créer mon accès';
    $('#lock-intro').textContent = hasAcct
      ? 'Saisissez votre e-mail et votre mot de passe.'
      : "Choisissez votre e-mail et un mot de passe (8 caractères minimum). Il n'existe aucun moyen de le retrouver : notez-le.";
    $('#lock-pw2-wrap').hidden = hasAcct;
    $('#btn-forgot').hidden = !hasAcct;
    $('#lock-pw').autocomplete = hasAcct ? 'current-password' : 'new-password';
    $('#btn-lock').textContent = hasAcct ? 'Ouvrir' : 'Créer mon accès';
    if (hasAcct) $('#lock-email').value = acct.email;
    $('#lock-pw').value = ''; $('#lock-pw2').value = '';
    setMsg('');
    (hasAcct ? $('#lock-pw') : $('#lock-email')).focus();
  }

  async function submitLock(ev) {
    ev.preventDefault();
    const email = $('#lock-email').value.trim().toLowerCase();
    const pw = $('#lock-pw').value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setMsg('Saisissez une adresse e-mail valide.');
    $('#btn-lock').disabled = true;
    setMsg(hasAcct ? 'Vérification…' : 'Création…');
    try {
      if (!hasAcct) {
        if (pw.length < 8) throw new Error('Le mot de passe doit faire au moins 8 caractères.');
        if (pw !== $('#lock-pw2').value) throw new Error('Les deux mots de passe sont différents.');
        const salt = crypto.getRandomValues(new Uint8Array(16));
        key = await deriveKey(pw, salt);
        db = EMPTY();
        await idbSet('acct', { email, salt, check: await seal({ ok: 1 }) });
        await persist();
      } else {
        if (fails) await new Promise((r) => setTimeout(r, Math.min(fails, 5) * 1000));
        const acct = await idbGet('acct');
        let ok = acct && acct.email === email;
        if (ok) {
          key = await deriveKey(pw, acct.salt);
          try { await unseal(acct.check); } catch { ok = false; }
        }
        if (!ok) { key = null; fails++; throw new Error('E-mail ou mot de passe incorrect.'); }
        fails = 0;
        const saved = await idbGet('db');
        db = saved ? await unseal(saved) : EMPTY();
      }
      $('#lock').hidden = true;
      $('#lock-pw').value = ''; $('#lock-pw2').value = '';
      awayAt = 0;
      await showApp();
    } catch (e) {
      setMsg(e.message || 'Une erreur est survenue.');
    } finally {
      $('#btn-lock').disabled = false;
    }
  }

  function forgot() {
    ask(
      'Mot de passe oublié ?',
      "Le mot de passe ne peut pas être retrouvé. Il faut effacer les données de cet appareil (clients et suivis), créer un nouvel accès, puis réimporter votre fichier Excel.",
      [
        ['Tout effacer et recommencer', 'primary', async () => { await idbDel('acct'); await idbDel('db'); await showLock(); toast('Données effacées.'); }],
        ['Annuler', 'link', null],
      ]
    );
  }

  document.addEventListener('visibilitychange', () => {
    if ($('#app').hidden) return;
    if (document.visibilityState === 'hidden') { awayAt = Date.now(); flush(); }
    else if (awayAt && Date.now() - awayAt > AWAY_MS) showLock();
    else awayAt = 0;
  });

  /* ---------- import ---------- */
  const HEAD = {
    prospect: 'p', devis: 'd', date: 'dt', adresse: 'a', categories: 'c', categorie: 'c', contact: 'ct',
    'appel effectue': 'ap', 'date appel': 'apd', 'visite effectuee': 'vi', 'date visite': 'vid', 'client interesse par': 'in', 'sans reponse': 'nr', 'date relance': 'rel', 'a relancer le': 'rel', 'a relancer': 'rel', 'rendez-vous': 'rdv', 'rendez vous': 'rdv', etat: 'et',
  };
  const yes = (v) => v === true || /^(oui|x|1|vrai|true)$/i.test(String(v ?? '').trim());
  const txt = (v) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());
  const dateIso = (v) => (v instanceof Date && !isNaN(v) ? isoOf(v) : typeof v === 'string' && v.trim() ? v.trim() : '');

  const NRL = { tel: 'Téléphone', mail: 'E-mail', both: 'Téléphone et e-mail' };
  const nrCode = (v) => { const t = norm(v); const a = /tel/.test(t), b = /mail/.test(t); return a && b ? 'both' : a ? 'tel' : b ? 'mail' : ''; };
  const ETL = { vert: 'Dossier validé', orange: 'À relancer', rouge: 'Clôturé' };
  const ETX = { vert: 'Vert - dossier validé', orange: 'Orange - à relancer', rouge: 'Rouge - clôturé' };
  const etCode = (v) => { const t = norm(v); return /vert/.test(t) ? 'vert' : /orange/.test(t) ? 'orange' : /rouge/.test(t) ? 'rouge' : ''; };
  const dotHtml = (e) => (e ? `<span class="dot dot-${e}" role="img" aria-label="${ETL[e]}"></span> ` : '');
  const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  function parseWorkbook(wbk) {
    let main = wbk.sheets.find((s) => norm(s.name) === 'liste' && s.rows.length);
    if (!main) main = wbk.sheets.find((s) => s.rows[0] && s.rows[0].some((c) => norm(c) === 'prospect'));
    if (!main) throw new Error("Aucun onglet avec une colonne « Prospect » n'a été trouvé.");
    const col = {};
    (main.rows[0] || []).forEach((h, i) => { const k = HEAD[norm(h)]; if (k && col[k] === undefined) col[k] = i; });
    if (col.p === undefined) throw new Error("La colonne « Prospect » est introuvable.");
    const get = (r, k) => (col[k] === undefined ? null : r[col[k]]);
    const seen = {};
    const rows = [];
    for (let i = 1; i < main.rows.length; i++) {
      const r = main.rows[i];
      const prospect = txt(get(r, 'p'));
      if (!prospect) continue;
      const adresse = txt(get(r, 'a'));
      let key = norm(prospect) + '|' + norm(adresse);
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] > 1) key += '#' + seen[key];
      const dv = get(r, 'd');
      const devis = typeof dv === 'number' ? dv : parseFloat(String(dv ?? '').replace(',', '.')) || 0;
      const ap = yes(get(r, 'ap')), vi = yes(get(r, 'vi'));
      rows.push({
        k: key, prospect, devis, date: dateIso(get(r, 'dt')), adresse,
        cat: txt(get(r, 'c')), contact: txt(get(r, 'ct')),
        appel: ap, appelDate: ap ? dateIso(get(r, 'apd')) : '',
        visite: vi, visiteDate: vi ? dateIso(get(r, 'vid')) : '',
        interet: txt(get(r, 'in')), nr: nrCode(get(r, 'nr')), relance: dateIso(get(r, 'rel')),
        rdv: dateIso(get(r, 'rdv')), etat: etCode(get(r, 'et')),
      });
    }
    const other = wbk.sheets.filter((s) => s !== main).map((s) => ({ name: s.name, rows: s.rows }));
    return { rows, other };
  }

  function applyImport(parsed, mode, fileName) {
    if (mode === 'merge') {
      const old = new Map(db.rows.map((r) => [r.k, r]));
      let added = 0, updated = 0;
      const out = parsed.rows.map((n) => {
        const o = old.get(n.k);
        if (!o) { added++; return n; }
        updated++;
        return {
          ...n,
          appel: o.appel || n.appel, appelDate: o.appel ? o.appelDate : n.appelDate,
          visite: o.visite || n.visite, visiteDate: o.visite ? o.visiteDate : n.visiteDate,
          interet: o.interet || n.interet, nr: o.nr || n.nr, relance: o.relance || n.relance,
          rdv: o.rdv || n.rdv, etat: o.etat || n.etat,
        };
      });
      db.rows = out;
      toast(`${added} nouveau(x), ${updated} mis à jour. Vos suivis sont conservés.`);
    } else {
      db.rows = parsed.rows;
      toast(`${parsed.rows.length} clients importés.`);
    }
    db.other = parsed.other.length ? parsed.other : db.other;
    db.file = fileName; db.at = Date.now();
    prep();
    save();
    buildCats();
    resetPaging();
    render();
  }

  async function onFile(file) {
    if (!file) return;
    try {
      const parsed = parseWorkbook(await XLSXLite.read(await file.arrayBuffer()));
      if (!parsed.rows.length) throw new Error('Aucune ligne de client trouvée dans ce fichier.');
      if (!db.rows.length) return applyImport(parsed, 'replace', file.name);
      const withFollow = db.rows.filter((r) => r.appel || r.visite || r.interet || r.nr || r.relance || r.rdv || r.etat).length;
      const keys = new Set(db.rows.map((r) => r.k));
      const fresh = parsed.rows.filter((r) => !keys.has(r.k)).length;
      ask(
        'Importer ce fichier ?',
        `${parsed.rows.length} lignes lues, dont ${fresh} nouvelle(s). Vous avez déjà ${db.rows.length} clients (${withFollow} avec un suivi).`,
        [
          ['Fusionner et garder mes suivis', 'primary', () => applyImport(parsed, 'merge', file.name)],
          ['Tout remplacer', '', () => applyImport(parsed, 'replace', file.name)],
          ['Annuler', 'link', null],
        ]
      );
    } catch (e) {
      toast(e.message || 'Fichier illisible.');
    }
  }
  function ask(title, text, buttons) {
    $('#md-title').textContent = title;
    $('#md-text').textContent = text;
    const box = $('#md-btns');
    box.innerHTML = '';
    buttons.forEach(([label, cls, fn]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn ' + cls; b.textContent = label;
      b.onclick = () => { $('#modal').hidden = true; if (fn) fn(); };
      box.appendChild(b);
    });
    $('#modal').hidden = false;
  }

  /* ---------- export ---------- */
  const HEADER = ['Prospect', 'DEVIS', 'Date', 'Adresse', 'Catégories', 'Contact', 'Appel effectué', 'Date appel', 'Visite effectuée', 'Date visite', 'Client intéressé par', 'Sans réponse', 'À relancer le', 'Rendez-vous', 'État'];
  async function exportXlsx(rows, label) {
    if (!rows.length) return toast('Rien à exporter.');
    try {
      const data = [HEADER, ...rows.map((r) => [
        r.prospect, r.devis || 0, toDate(r.date), r.adresse, r.cat, r.contact,
        r.appel ? 'Oui' : '', r.appel ? toDate(r.appelDate) : '', r.visite ? 'Oui' : '', r.visite ? toDate(r.visiteDate) : '', r.interet,
        r.nr ? NRL[r.nr] : '', r.relance ? toDate(r.relance) : '', r.rdv ? toDate(r.rdv) : '', r.etat ? ETX[r.etat] : '',
      ])];
      const sheets = [{ name: 'LISTE', rows: data, header: true, widths: [34, 12, 12, 46, 26, 32, 14, 12, 14, 12, 44, 20, 13, 13, 24], money: [1] }];
      if (label === 'tout') db.other.forEach((s) => sheets.push({ name: s.name, rows: s.rows, header: true, money: [3] }));
      const blob = await XLSXLite.write(sheets);
      const name = `LISTE_suivi_${todayISO().replace(/-/g, '')}${label === 'tout' ? '' : '_filtre'}.xlsx`;
      const file = new File([blob], name, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      toast(`Fichier « ${name} » prêt.`);
    } catch (e) {
      toast("L'export a échoué : " + (e.message || 'erreur'));
    }
  }

  /* ---------- liste, filtres ---------- */
  const F = { devis: false, appel: false, visite: false, interet: false };
  const ETATS = new Set();
  let PAGE = 60, shown = PAGE, filtered = [];
  const resetPaging = () => { shown = PAGE; };
  const prep = () => db.rows.forEach((r, i) => { r.etat = r.etat || ''; r.rdv = r.rdv || ''; r.relance = r.relance || ''; r.nr = r.nr || ''; r.id = i; r._n = norm(r.prospect); r._s = norm([r.prospect, r.adresse, r.cat, r.contact, r.interet].join(' ')); });
  const catOf = (r) => r.cat || '';

  function buildCats() {
    const m = new Map();
    db.rows.forEach((r) => m.set(catOf(r), (m.get(catOf(r)) || 0) + 1));
    const cur = $('#cat').value || '*';
    const list = [...m.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0], 'fr')));
    $('#cat').innerHTML = `<option value="*">Toutes catégories</option>` +
      list.map(([c, n]) => `<option value="${c === '' ? '~' : esc(c)}">${esc(c || 'Sans catégorie')} (${n})</option>`).join('');
    $('#cat').value = cur === '~' ? (m.has('') ? '~' : '*') : m.has(cur) ? cur : '*';
  }

  const monthOf = (d) => (ISO.test(d || '') ? d.slice(0, 7) : '');
  const monthLabel = (m) => { const t = new Date(+m.slice(0, 4), +m.slice(5) - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }); return t.charAt(0).toUpperCase() + t.slice(1); };
  let monthsKey = '';
  function buildMonths() {
    const set = new Set([todayISO().slice(0, 7)]);
    db.rows.forEach((r) => { if (monthOf(r.rdv)) set.add(monthOf(r.rdv)); if (monthOf(r.relance)) set.add(monthOf(r.relance)); });
    const list = [...set].sort();
    const k = list.join(',');
    if (k === monthsKey) return;
    monthsKey = k;
    const cur = $('#mois').value || '*';
    $('#mois').innerHTML = '<option value="*">Tous les mois</option>' + list.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
    $('#mois').value = set.has(cur) ? cur : '*';
  }

  function applyFilters() {
    const q = norm($('#q').value);
    const cat = $('#cat').value;
    const vue = $('#vue').value, mois = $('#mois').value;
    const okM = (d) => !!d && (mois === '*' || monthOf(d) === mois);
    const out = db.rows.filter((r) =>
      (cat === '*' || catOf(r) === (cat === '~' ? '' : cat)) &&
      (!F.devis || r.devis > 0) && (!F.appel || r.appel) && (!F.visite || r.visite) && (!F.interet || r.interet) && (!ETATS.size || ETATS.has(r.etat)) &&
      (vue === 'rdv' ? okM(r.rdv) : vue === 'rel' ? okM(r.relance) : mois === '*' || okM(r.rdv) || okM(r.relance)) &&
      (!q || q.split(' ').every((w) => r._s.includes(w)))
    );
    const s = $('#sort').value;
    if (vue === 'rdv') out.sort((a, b) => a.rdv.localeCompare(b.rdv) || a._n.localeCompare(b._n));
    else if (vue === 'rel') out.sort((a, b) => a.relance.localeCompare(b.relance) || a._n.localeCompare(b._n));
    else if (s === 'devis') out.sort((a, b) => b.devis - a.devis || a._n.localeCompare(b._n));
    else if (s === 'date') out.sort((a, b) => (b.date || '').localeCompare(a.date || '') || a._n.localeCompare(b._n));
    else out.sort((a, b) => a._n.localeCompare(b._n));
    return out;
  }

  function card(r) {
    const tags = [];
    if (r.appel) tags.push(`<span class="tag">Appelé${r.appelDate ? ' le ' + fmtDate(r.appelDate) : ''}</span>`);
    if (r.visite) tags.push(`<span class="tag">Visité${r.visiteDate ? ' le ' + fmtDate(r.visiteDate) : ''}</span>`);
    if (r.rdv) tags.push(`<span class="tag rdv">RDV le ${fmtDate(r.rdv)}</span>`);
    if (r.relance) tags.push(`<span class="tag rel${r.relance <= todayISO() ? ' late' : ''}">Relance le ${fmtDate(r.relance)}</span>`);
    else if (r.nr) tags.push('<span class="tag rel">Sans réponse</span>');
    if (r.interet) tags.push(`<span class="tag int">Intéressé : ${esc(r.interet)}</span>`);
    return `<button class="card" type="button" data-id="${r.id}">
      <div class="card-top"><div><div class="name">${dotHtml(r.etat)}${esc(r.prospect)}</div><div class="cat">${esc(r.cat || 'Sans catégorie')}</div></div>${r.devis > 0 ? `<span class="badge">${eur(r.devis)}</span>` : ''}</div>
      ${r.adresse ? `<div class="addr">${esc(r.adresse)}</div>` : ''}${tags.length ? `<div class="tags">${tags.join('')}</div>` : ''}</button>`;
  }

  function render() {
    buildMonths();
    filtered = applyFilters();
    const total = db.rows.length, n = filtered.length, vue = $('#vue').value, mois = $('#mois').value;
    $('#empty').hidden = total > 0;
    const when = mois !== '*' ? ' en ' + monthLabel(mois).toLowerCase() : '';
    $('#count').textContent = !total ? '' : vue === 'rdv' ? `${n} rendez-vous${when}` : vue === 'rel' ? `${n} relance${n > 1 ? 's' : ''}${when}` : `${n} résultat${n > 1 ? 's' : ''}${when} sur ${total}`;
    $('#list').innerHTML = filtered.slice(0, shown).map(card).join('') || (total ? '<p class="muted none">Aucun client ne correspond à ces filtres.</p>' : '');
    const rest = filtered.length - shown;
    $('#btn-more').hidden = rest <= 0;
    if (rest > 0) $('#btn-more').textContent = `Afficher ${Math.min(PAGE, rest)} de plus (${rest} restants)`;
  }

  /* ---------- fiche client ---------- */
  let cur = null, rec = null;
  const PHONE = /(?:\+|00)?\d[\d .-]{7,}\d/g;
  function contactBits(c) {
    const mails = c.match(/[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+/g) || [];
    let rest = c;
    mails.forEach((m) => { rest = rest.replace(m, ' '); });
    const phones = (rest.match(PHONE) || []).map((p) => p.trim());
    phones.forEach((p) => { rest = rest.replace(p, ' '); });
    return { mails, phones, name: rest.replace(/\s+/g, ' ').trim() };
  }
  const MIC = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2z"/></svg>';

  function openSheet(id) {
    cur = db.rows[id];
    if (!cur) return;
    const r = cur, cb = contactBits(r.contact);
    const map = r.adresse ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(r.prospect + ' ' + r.adresse)}` : '';
    const headDot = () => { $('#sh-title').innerHTML = dotHtml(r.etat) + esc(r.prospect); };
    headDot();
    $('#sh-body').innerHTML = `
      <div class="etat" role="group" aria-label="État du client">
        ${Object.entries(ETL).map(([k, v]) => `<button type="button" class="et" data-et="${k}" aria-pressed="${r.etat === k}"><span class="dot big dot-${k}"></span><span>${v}</span></button>`).join('')}
      </div>
      <div class="info">
        <div class="cat muted">${esc(r.cat || 'Sans catégorie')}</div>
        ${r.adresse ? `<div>${esc(r.adresse)}</div>` : ''}
        ${cb.name ? `<div><span class="k">Contact</span><br>${esc(cb.name)}</div>` : ''}
        <div class="links">${cb.phones.map((p) => `<a href="tel:${esc(p.replace(/[^\d+]/g, ''))}">${esc(p)}</a>`).join('')}${cb.mails.map((m) => `<a href="mailto:${esc(m)}">${esc(m)}</a>`).join('')}${map ? `<a href="${esc(map)}" target="_blank" rel="noopener">Itinéraire</a>` : ''}</div>
        ${r.devis > 0 ? `<div class="devis-line"><span class="badge">${eur(r.devis)}</span><span class="muted">Devis${r.date ? ' du ' + esc(fmtDate(r.date)) : ''}</span></div>` : '<div class="muted">Pas de devis</div>'}
      </div>
      <div class="follow">
        <h3>Suivi</h3>
        <div class="check"><label for="f-appel">Appel effectué</label><input type="checkbox" id="f-appel" ${r.appel ? 'checked' : ''}>
          <input type="date" id="f-appeld" value="${esc(ISO.test(r.appelDate) ? r.appelDate : '')}" ${r.appel ? '' : 'hidden'} aria-label="Date de l'appel"></div>
        <div class="check"><label for="f-visite">Visite effectuée</label><input type="checkbox" id="f-visite" ${r.visite ? 'checked' : ''}>
          <input type="date" id="f-visited" value="${esc(ISO.test(r.visiteDate) ? r.visiteDate : '')}" ${r.visite ? '' : 'hidden'} aria-label="Date de la visite"></div>
        <div class="field"><label for="f-nr">Pas de réponse (téléphone ou e-mail)</label>
          <select id="f-nr"><option value="">Le client a répondu / pas encore contacté</option>${Object.entries(NRL).map(([k, v]) => `<option value="${k}" ${r.nr === k ? 'selected' : ''}>Sans réponse : ${v}</option>`).join('')}</select></div>
        <div class="field"><label for="f-rel">À relancer le <span class="muted">(touchez pour choisir la date)</span></label>
          <div class="dline"><input type="date" id="f-rel" value="${esc(ISO.test(r.relance) ? r.relance : '')}"><button class="btn link sm" type="button" data-clear="rel">Effacer</button></div>
          <div class="quick"><button type="button" class="chip" data-add="1">Demain</button><button type="button" class="chip" data-add="3">Dans 3 jours</button><button type="button" class="chip" data-add="7">Dans 1 semaine</button></div>
          <p class="hint" id="f-relhint"></p></div>
        <div class="field"><label for="f-rdv">Rendez-vous le <span class="muted">(touchez pour choisir la date)</span></label>
          <div class="dline"><input type="date" id="f-rdv" value="${esc(ISO.test(r.rdv) ? r.rdv : '')}"><button class="btn link sm" type="button" data-clear="rdv">Effacer</button></div></div>
        <div class="field"><label for="f-int">Client intéressé par</label>
          <div class="tx"><textarea id="f-int" rows="3" placeholder="Ex. : télévision connectée pour 40 chambres">${esc(r.interet)}</textarea>
          <button class="mic" id="f-mic" type="button" aria-label="Dicter">${MIC}</button></div>
          <p class="hint" id="f-hint">Touchez le micro et parlez. La date s'inscrit quand vous cochez la case.</p></div>
      </div>`;
    $('#sheet').hidden = false;
    document.body.style.overflow = 'hidden';
    const touch = () => { save(); refreshCard(r); };
    const toggle = (box, dateEl, flag, dateKey) => {
      $(box).onchange = (e) => {
        r[flag] = e.target.checked;
        r[dateKey] = r[flag] ? todayISO() : '';
        $(dateEl).value = r[dateKey];
        $(dateEl).hidden = !r[flag];
        touch();
      };
      $(dateEl).onchange = (e) => { r[dateKey] = e.target.value; touch(); };
    };
    toggle('#f-appel', '#f-appeld', 'appel', 'appelDate');
    toggle('#f-visite', '#f-visited', 'visite', 'visiteDate');
    if ($('#f-appel').checked && !$('#f-appeld').value) { r.appelDate = todayISO(); $('#f-appeld').value = r.appelDate; }
    const setRel = (v) => { r.relance = v; $('#f-rel').value = v; $('#f-relhint').textContent = v ? `Relance prévue le ${fmtDate(v)}.` : ''; touch(); };
    setRel(r.relance); // affiche l'indication ; aucune donnée modifiée
    $('#f-rel').onchange = (e) => setRel(e.target.value);
    $('#f-rdv').onchange = (e) => { r.rdv = e.target.value; touch(); };
    document.querySelectorAll('#sh-body [data-add]').forEach((b) => { b.onclick = () => setRel(addDays(+b.dataset.add)); });
    document.querySelectorAll('#sh-body [data-clear]').forEach((b) => {
      b.onclick = () => { if (b.dataset.clear === 'rel') setRel(''); else { r.rdv = ''; $('#f-rdv').value = ''; touch(); } };
    });
    $('#f-nr').onchange = (e) => {
      r.nr = e.target.value;
      if (r.nr && !r.relance) { setRel(addDays(3)); $('#f-relhint').textContent = `Pas de réponse : relance proposée le ${fmtDate(r.relance)}. Changez la date si besoin.`; }
      else touch();
    };
    document.querySelectorAll('#sh-body .et').forEach((b) => {
      b.onclick = () => {
        r.etat = r.etat === b.dataset.et ? '' : b.dataset.et;
        document.querySelectorAll('#sh-body .et').forEach((x) => x.setAttribute('aria-pressed', String(r.etat === x.dataset.et)));
        headDot(); touch();
      };
    });
    document.querySelectorAll('#sh-body input[type="date"]').forEach((i) => i.addEventListener('click', () => { try { if (i.showPicker) i.showPicker(); } catch { /* ignore */ } }));
    $('#f-int').oninput = (e) => { r.interet = e.target.value; r._s = norm([r.prospect, r.adresse, r.cat, r.contact, r.interet].join(' ')); touch(); };
    $('#f-mic').onclick = dictate;
  }
  function refreshCard(r) {
    const el = $(`.card[data-id="${r.id}"]`);
    if (el) el.outerHTML = card(r);
  }
  function closeSheet() {
    if (rec) { try { rec.stop(); } catch { /* ignore */ } rec = null; }
    if ($('#sheet').hidden) return;
    $('#sheet').hidden = true;
    document.body.style.overflow = '';
    flush();
    if (!$('#app').hidden) render();
  }

  function dictate() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const btn = $('#f-mic'), ta = $('#f-int');
    if (rec) { rec.stop(); return; }
    if (!SR) { $('#f-hint').textContent = "La dictée n'est pas disponible ici. Utilisez le micro du clavier de votre téléphone."; ta.focus(); return; }
    const r0 = new SR();
    rec = r0;
    r0.lang = 'fr-FR'; r0.interimResults = true; r0.continuous = false; r0.maxAlternatives = 1;
    let base = ta.value.trim();
    btn.classList.add('on');
    $('#f-hint').textContent = 'Je vous écoute… touchez le micro pour arrêter.';
    r0.onresult = (e) => {
      let fin = '', tmp = '';
      for (let i = 0; i < e.results.length; i++) (e.results[i].isFinal ? (fin += e.results[i][0].transcript) : (tmp += e.results[i][0].transcript));
      ta.value = [base, fin + tmp].filter(Boolean).join(' ').replace(/\s+/g, ' ');
      if (fin) base = ta.value;
      ta.dispatchEvent(new Event('input'));
    };
    r0.onerror = (e) => {
      $('#f-hint').textContent = e.error === 'not-allowed' ? "Autorisez le micro pour cette appli dans les réglages du téléphone." : 'Dictée interrompue. Réessayez.';
    };
    r0.onend = () => {
      if (rec === r0) rec = null;
      const b = $('#f-mic'); if (b) b.classList.remove('on');
      const h = $('#f-hint'); if (h && /écoute/.test(h.textContent)) h.textContent = 'Dictée terminée. Vous pouvez corriger le texte.';
    };
    try { r0.start(); } catch { rec = null; btn.classList.remove('on'); }
  }

  /* ---------- divers ---------- */
  let toastT;
  function toast(t) {
    const el = $('#toast');
    el.textContent = t; el.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove('show'), 3800);
  }
  const pickFile = () => { $('#menu').hidden = true; $('#file').value = ''; $('#file').click(); };

  async function showApp() {
    $('#app').hidden = false;
    prep();
    buildCats();
    resetPaging();
    render();
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* ignore */ }
  }

  /* ---------- démarrage ---------- */
  function bind() {
    $('#lock-form').onsubmit = submitLock;
    $('#btn-forgot').onclick = forgot;
    $('#q').oninput = () => { resetPaging(); render(); };
    $('#cat').onchange = $('#sort').onchange = $('#vue').onchange = $('#mois').onchange = () => { resetPaging(); render(); };
    $('#btn-filters').onclick = () => { const o = $('#fpanel').hidden; $('#fpanel').hidden = !o; $('#btn-filters').setAttribute('aria-expanded', String(o)); };
    document.querySelectorAll('.chips .chip').forEach((c) => {
      c.onclick = () => {
        if (c.dataset.e) { ETATS.has(c.dataset.e) ? ETATS.delete(c.dataset.e) : ETATS.add(c.dataset.e); c.setAttribute('aria-pressed', String(ETATS.has(c.dataset.e))); }
        else { const k = c.dataset.f; F[k] = !F[k]; c.setAttribute('aria-pressed', String(F[k])); }
        resetPaging(); render();
      };
    });
    $('#btn-more').onclick = () => { shown += PAGE; render(); };
    $('#list').onclick = (e) => { const c = e.target.closest('.card'); if (c) openSheet(+c.dataset.id); };
    $('#btn-menu').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
    document.addEventListener('click', (e) => { if (!e.target.closest('#menu') && !e.target.closest('#btn-menu')) $('#menu').hidden = true; });
    $('#menu').onclick = (e) => {
      const a = e.target.closest('button')?.dataset.a;
      if (!a) return;
      $('#menu').hidden = true;
      if (a === 'import') pickFile();
      else if (a === 'export-all') exportXlsx(db.rows.slice().sort((x, y) => x.id - y.id), 'tout');
      else if (a === 'export-filter') exportXlsx(filtered, 'filtre');
      else if (a === 'lock') flush().then(showLock);
    };
    $('#btn-import-empty').onclick = pickFile;
    $('#file').onchange = (e) => onFile(e.target.files[0]);
    document.querySelectorAll('[data-close]').forEach((el) => { el.onclick = closeSheet; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
  }

  async function start() {
    bind();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    await showLock();
  }
  start();
})();
