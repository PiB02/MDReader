// Parité avec la 1.2.0 : reprend, sur la vraie fenêtre de la version 2, les scénarios de
// test/test.js (Electron) qui se jouent par l'écran. Voir pour le classement de tous
// les contrôles de la 1.2.0 (ce qui est repris ici, ce qui l'est ailleurs).
// Usage : node test/pilote-parite.mjs <mdreader.exe écran, construit avec --features pilotage>
// MDREADER_REELS=<fichiers séparés par ;> ajoute l'aller-retour sur des copies de vrais documents.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) throw new Error('exécutable à contrôler introuvable');
const here = path.dirname(fileURLToPath(import.meta.url));
const settings = path.join(process.env.APPDATA, 'fr.pb.mdreader.dev');
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-parite-')));
const journal = path.join(dir, 'sorties.log');
const port = 9500 + (process.pid % 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  vert  ${name}`); } else {
    failures.push(name);
    console.log(`  ROUGE ${name}${detail === undefined ? '' : ' : ' + JSON.stringify(detail).slice(0, 300)}`);
  }
}
async function until(test, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const value = await test();
    if (value) return value;
  }
  return null;
}
const ps = (args) => spawnSync('pwsh', ['-NoProfile', ...args], { encoding: 'utf8' }).stdout.trim();
const alive = (child) => child.exitCode === null && child.signalCode === null;
const dialog = (title, chosen, delay) => new Promise((resolve) => {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'dialogue.ps1'), '-Titre', title];
  if (typeof chosen === 'number') args.push('-Bouton', String(chosen));
  else if (chosen) args.push('-Chemin', chosen);
  if (delay !== undefined) args.push('-Delai', String(delay));
  const child = spawn('pwsh', args);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => resolve({ code, out: out.trim() }));
});

const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'profil'), MDREADER_JOURNAL: journal };
let socket; let sequence = 0; const waiting = new Map(); let app; const consoleErrors = [];
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('sans réponse : ' + method)); }, 20000);
    waiting.set(id, ({ result, error }) => { clearTimeout(timer); if (error) reject(new Error(error.message)); else resolve(result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function js(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails).slice(0, 400));
  return result.result.value;
}
async function key(k, modifiers = 0) {
  const single = k.length === 1;
  const code = single ? 'Key' + k.toUpperCase() : k;
  const vk = single ? k.toUpperCase().charCodeAt(0) : { Return: 13, Escape: 27 }[k];
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k === 'Return' ? 'Enter' : k, code: k === 'Return' ? 'Enter' : code, windowsVirtualKeyCode: vk, modifiers, text: single && !(modifiers & 2) ? k : k === 'Return' ? '\r' : undefined });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k === 'Return' ? 'Enter' : k, code: k === 'Return' ? 'Enter' : code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(150);
}
async function start() {
  app = spawn(exe, [], { env, cwd: dir, stdio: 'ignore' });
  const page = await until(async () => {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      return targets.find((t) => t.type === 'page' && t.url.startsWith('https://tauri.localhost'));
    } catch { return null; }
  }, 30000);
  if (!page) throw new Error('la page ne répond pas');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (m) => {
    const reply = JSON.parse(m.data);
    if (reply.method === 'Runtime.exceptionThrown') consoleErrors.push(JSON.stringify(reply.params.exceptionDetails).slice(0, 200));
    // Seuls avis attendus : le cadre et la politique de page refusent ce que le document piégé tente.
    const expected = /Blocked script execution in 'about:srcdoc'|Executing inline event handler violates|Refused to (load|frame|connect|apply|execute)|violates the following Content Security Policy|Not allowed to load local resource/;
    const trapImage = /mdimg\.localhost\/[0-9a-f]+\/x>/;
    if (reply.method === 'Log.entryAdded' && reply.params.entry.level === 'error' && !expected.test(reply.params.entry.text) && !trapImage.test(reply.params.entry.text + '<' + (reply.params.entry.url || '') + '>')) consoleErrors.push(reply.params.entry.text.slice(0, 120) + ' <' + (reply.params.entry.url || '').slice(0, 100) + '>');
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  };
  await send('Runtime.enable'); await send('Log.enable');
  await until(() => js(`typeof tabs !== 'undefined' && typeof mdapi !== 'undefined'`));
  await js(`window.alerts = []; window.alert = (m) => window.alerts.push(m); true`);
}
const stop = async () => {
  socket?.close();
  if (app && alive(app)) { spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F']); await until(() => !alive(app), 5000); }
};

const file = (name) => path.join(dir, name);
const write = (name, content) => { fs.writeFileSync(file(name), content); return file(name); };
const bytes = (p) => fs.readFileSync(p);
const same = (p, content) => bytes(p).equals(Buffer.from(content));
const ready = (p) => until(() => js(`(() => { const t = tabs.find((t) => samePath(t.filePath, ${JSON.stringify(p)})); return !!t && !!t.viewer && t.rendered !== null; })()`), 20000);
// Ouvre comme un double-clic : second lancement, transmis au premier programme.
async function open(p) {
  spawn(exe, [p], { env, cwd: dir, stdio: 'ignore' });
  const ok = await ready(p);
  if (ok) await js(`activateTab(tabs.find((t) => samePath(t.filePath, ${JSON.stringify(p)})).id); true`);
  return ok;
}
const save = () => js(`saveTab(activeTab())`);
const mode = (m) => js(`setMode(activeTab(), '${m}'); true`);
const type = (value) => js(`{ const t = activeTab(); t.source.value = ${JSON.stringify(value)}; t.source.dispatchEvent(new Event('input')); } true`);
const value = () => js(`activeTab().source.value`);
const state = () => js(`(({ readOnly, missing, stale, mode, filePath }) => ({ readOnly, missing, stale, mode, filePath, dirty: isDirty(activeTab()), notice: activeTab().noticeEl.textContent }))(activeTab())`);
const closeAll = () => js(`(async () => { for (const t of [...tabs]) { t.base = t.source.value; t.missing = false; await closeTab(t.id); } return true; })()`);
// Question posée dans la page : rend son titre, puis répond par le libellé du bouton.
const modalTitle = () => until(() => js(`modalOpen() ? modalBox.querySelector('h2').textContent : null`), 8000);
const answer = (label) => js(`[...modalBox.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)}).click(); true`);

async function main() {
  if (ps(['-Command', '@(Get-Process mdreader -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*cargo-target*" }).Count']) !== '0') throw new Error('un mdreader tourne déjà');
  fs.rmSync(settings, { recursive: true, force: true });
  await start();

  console.log('1. Aller-retour sans modification');
  const doc = ['---', 'name: essai', 'tags: [a, b]', '---', '', '# Été', '', 'Voir [[ma_fiche]] et snake_case, 2 * 3.',
    'Ligne collée à la précédente.', '', '<!-- commentaire -->', '', '- un', '- [ ] case', '',
    '[web](https://exemple.test/a) [autre](autre%20doc.md)', ''];
  const formats = { 'lf.md': doc.join('\n'), 'crlf.md': doc.join('\r\n'), 'bom.md': '﻿' + doc.join('\r\n'), 'mixte.md': 'a\r\nb\nc\r\n' };
  for (const [name, content] of Object.entries(formats)) {
    const p = write(name, content);
    const old = new Date('2020-01-01');
    fs.utimesSync(p, old, old);
    check(`${name} : ouvert`, await open(p));
    check(`${name} : s'ouvre en lecture`, (await state()).mode === 'read');
    await save();
    await mode('edit'); await save(); await mode('read'); await save();
    check(`${name} : intact après Ctrl+S sans modification`, same(p, content) && fs.statSync(p).mtimeMs === old.getTime());
    check(`${name} : pas marqué modifié`, !(await state()).dirty);
    const copy = file('copie-' + name);
    const dlg = dialog('Enregistrer le document', copy);
    await js(`saveTab(activeTab(), true)`);
    await dlg;
    check(`${name} : Enregistrer sous identique à l'octet près`, fs.existsSync(copy) && same(copy, content));
  }
  await closeAll();

  console.log('2. Modification : seule la ligne touchée change');
  for (const name of ['lf.md', 'crlf.md', 'bom.md']) {
    const p = file(name);
    await open(p); await mode('edit');
    await type((await value()).replace('# Été', '# Été indien'));
    check(`${name} : marqué modifié`, (await state()).dirty);
    check(`${name} : enregistrement`, await save());
    check(`${name} : seule la ligne touchée change`, same(p, formats[name].replace('# Été', '# Été indien')), bytes(p).toString().slice(0, 80));
  }
  await open(file('mixte.md')); await mode('edit');
  check('fins de ligne mélangées : avis affiché', (await state()).notice.includes('mélangées'));
  await closeAll();

  console.log('3. Rendu de lecture');
  await open(write('rendu.md', formats['lf.md']));
  const html = await js(`({ front: activeTab().frontEl.textContent, text: activeTab().viewerEl.innerText })`);
  check('en-tête affiché à part, ligne par ligne', html.front === 'name: essai\ntags: [a, b]', html.front);
  check('retour à la ligne simple conservé', /snake_case, 2 \* 3\.\s*\n\s*Ligne collée/.test(html.text), html.text);
  await open(write('filet.md', '---\n\nTexte entre deux filets\n\n---\nfin\n'));
  check('un filet en tête de document n\'est pas pris pour un en-tête', (await js(`activeTab().viewerEl.innerText`)).includes('Texte entre deux filets'));

  console.log('4. Liens et cases à cocher');
  write('autre doc.md', '# Autre\n');
  await open(file('rendu.md'));
  const here0 = await js('location.href');
  let pending = js(`[...activeTab().doc.querySelectorAll('a')].find((a) => a.textContent === 'web').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); true`);
  await dialog('Ouvrir ce lien ?', 1);
  await pending;
  const sorties = () => (fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').trim().split('\n') : []);
  check('lien web : confirmé, transmis à Windows', await until(() => sorties()[0] === 'https://exemple.test/a'), sorties());
  await js(`[...activeTab().doc.querySelectorAll('a')].find((a) => a.textContent === 'autre').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); true`);
  check('lien vers un autre .md ouvert en onglet', await until(() => js(`activeTab().filePath === ${JSON.stringify(file('autre doc.md'))}`)), await state());
  check('la fenêtre n\'a pas navigué', (await js('location.href')) === here0);
  await js(`location.href = 'https://exemple.test/'; true`).catch(() => {});
  await sleep(500);
  check('navigation bloquée', (await js('location.href')) === here0);
  await open(file('rendu.md'));
  const box = await js(`(() => { const t = activeTab(); const li = t.doc.querySelector('.task-list-item'); if (!li) return null; li.scrollIntoView(); const r = li.getBoundingClientRect(); const f = t.frame.getBoundingClientRect(); return { x: Math.round(f.left + r.left + 6), y: Math.round(f.top + r.top + r.height / 2) }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await sleep(300);
  await sleep(700);
  check('case cochée par un clic, texte mis à jour', (await js(`!!activeTab().viewerEl.querySelector('.task-list-item.checked')`)) && (await value()).includes('[x] case'), await value());
  await closeAll();

  console.log('5. Fichier modifié ailleurs pendant la modification');
  const conflict = async (label, name, then) => {
    const p = write(name, 'v1\n');
    await open(p); await mode('edit'); await type('à moi\n');
    fs.writeFileSync(p, 'à eux\n');
    const saving = save();
    const title = await modalTitle();
    const side = then ? dialog('Enregistrer le document', then) : null;
    await answer(label);
    return { p, title, result: await saving, side: await side };
  };
  let c = await conflict('Annuler', 'c1.md');
  check('conflit : la question est posée', c.title === 'Le fichier a changé', c.title);
  check('conflit Annuler : disque et saisie intacts', !c.result && same(c.p, 'à eux\n') && (await value()) === 'à moi\n');
  await sleep(2600);
  check('conflit : avis affiché', (await state()).stale);
  c = await conflict('Recharger la version du disque', 'c2.md');
  check('conflit Recharger', !c.result && same(c.p, 'à eux\n') && (await value()) === 'à eux\n' && !(await state()).dirty);
  c = await conflict('Écraser', 'c3.md');
  check('conflit Écraser', c.result && same(c.p, 'à moi\n'));
  c = await conflict('Enregistrer sous...', 'c4.md', file('c4-bis.md'));
  check('conflit Enregistrer sous', c.result && same(c.p, 'à eux\n') && same(file('c4-bis.md'), 'à moi\n'));
  await closeAll();

  console.log('6. Veille du disque');
  const v = write('veille.md', 'un\n');
  await open(v);
  fs.writeFileSync(v, 'deux\n');
  await sleep(2600);
  check('onglet non modifié rechargé', (await value()) === 'deux\n' && (await js(`activeTab().viewerEl.innerText.trim()`)) === 'deux' && !(await state()).dirty);
  fs.rmSync(v);
  await sleep(2600);
  check('disparition signalée', (await state()).missing && (await state()).dirty);
  fs.writeFileSync(v, 'trois\n');
  await sleep(2600);
  check('retour du fichier : tout rentre dans l\'ordre', !(await state()).missing && !(await state()).dirty && (await value()) === 'trois\n');
  fs.rmSync(v);
  await sleep(2600);
  let saving = save();
  await modalTitle();
  await answer('Recréer le fichier');
  check('recréation d\'un fichier disparu', (await saving) && same(v, 'trois\n'));
  await closeAll();

  console.log('7. Fichier non UTF-8');
  const ansi = Buffer.from([0xC9, 0x74, 0xE9, 0x0A]);
  const a = write('ansi.md', ansi);
  await open(a);
  await mode('edit');
  await js(`saveTab(activeTab(), true)`);
  check('non UTF-8 : lecture seule, rien n\'est écrit', (await state()).readOnly && (await state()).mode === 'read' && same(a, ansi) && !fs.existsSync(file('ansi-copie.md')));
  await closeAll();

  console.log('8. Frappe pendant l\'écriture, double enregistrement');
  const f = write('frappe.md', 'x\n');
  await open(f); await mode('edit'); await type('y\n');
  const during = await js(`(async () => { const t = activeTab(); const p = saveTab(t); await Promise.resolve(); await Promise.resolve(); t.source.value = 'z\\n'; return { saved: await p, dirty: isDirty(t) }; })()`);
  check('frappe pendant l\'écriture : reste modifié', !during.saved && during.dirty, during);
  await type('w\n');
  await js(`(async () => { const t = activeTab(); await Promise.all([saveTab(t), saveTab(t)]); return true; })()`);
  check('double Ctrl+S sans faux conflit', !(await js('modalOpen()')) && same(f, 'w\n'), [await js('modalOpen() ? modalBox.textContent : null'), bytes(f).toString()]);

  console.log('9. Nouveau document et image collée');
  await js(`newDocument(); true`);
  check('nouveau document modifiable directement', await until(async () => (await state()).mode === 'read' && await js('!!activeTab().model')));
  const target = file('neuf doc (1).md');
  const dlg = dialog('Enregistrer le document', target);
  check('nouveau document vide enregistrable', await save());
  await dlg;
  await js(`(async () => { const t = activeTab(); const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0)); await insertImage(t, new Blob([png], { type: 'image/png' })); setMode(t, 'read'); await new Promise(r => setTimeout(r, 900)); return true; })()`);
  const img = await until(() => js(`(() => { const i = activeTab().viewerEl.querySelector('img'); return i && i.naturalWidth ? { text: activeTab().source.value, width: i.naturalWidth } : null; })()`));
  check('image collée enregistrée et affichée', img?.width === 1, img);
  await closeAll();

  console.log('10. Fermeture : « Ne pas enregistrer » puis « Annuler » ne perd rien');
  const q1 = write('q1.md', '1\n'); const q2 = write('q2.md', '2\n');
  await open(q1); await mode('edit'); await type('1 modifié\n');
  await open(q2); await mode('edit'); await type('2 modifié\n');
  ps(['-File', path.join(here, 'fenetre.ps1'), '-Processus', String(app.pid), '-Action', 'fermer']);
  const first = await modalTitle();
  await answer('Ne pas enregistrer');
  const second = await until(() => js(`modalOpen() ? modalBox.querySelector('h2').textContent : null`));
  await answer('Annuler');
  await sleep(600);
  const kept = await js(`tabs.map((t) => [t.source.value, isDirty(t)])`);
  check('fermeture annulée : les deux questions posées, les deux textes restent à enregistrer', alive(app) && first && second && kept.length === 2 && kept.every((k) => k[1]), kept);
  await closeAll();

  for (const [i, real] of (process.env.MDREADER_REELS || '').split(';').filter(Boolean).entries()) {
    const content = bytes(real);
    const p = write(`reel-${i}.md`, content);
    const t0 = Date.now();
    await open(p);
    const openMs = Date.now() - t0;
    await mode('edit'); await save();
    check(`réel ${path.basename(real)} intact`, same(p, content));
    const before = content.toString();
    await type((await value()) + 'ajout\n'); await save();
    check(`réel ${path.basename(real)} : seul l'ajout apparaît`, bytes(p).toString().replace(/\r\n/g, '\n') === before.replace(/\r\n/g, '\n') + 'ajout\n');
    fs.rmSync(p, { force: true });
    console.log(`  ${path.basename(real)} : ${Math.round(content.length / 1024)} Ko, ouverture ${openMs} ms`);
    await closeAll();
  }

  console.log('11. Recherche au clavier réel');
  const lines = ['# Abricot', '', 'Un **abri**cot coupé par du gras, une fin', '', 'de paragraphe et (a+b).', ''];
  for (let i = 0; i < 80; i++) lines.push('Ligne ' + i + '.', '');
  lines.push('> citation', '>', '> - abricot en bas', '');
  await open(write('recherche.md', lines.join('\n')));
  await sleep(400);
  const search = () => js(`(() => { const t = activeTab(); const w = t.mode === 'edit' ? window : t.win; const r = w.CSS.highlights.get('find-current'); const g = r && [...r][0]; const b = g && g.getBoundingClientRect();
    const top = t.mode === 'edit' ? 42 : 0; const bottom = t.mode === 'edit' ? innerHeight : t.win.innerHeight;
    return { count: findCount.textContent, focus: document.activeElement.id, hit: g ? g.toString() : null,
    visible: !!b && b.top >= top && b.bottom <= bottom, marks: w.CSS.highlights.get('find')?.size ?? 0 }; })()`);
  const query = async (text) => { await js(`findInput.value = ${JSON.stringify(text)}; findInput.dispatchEvent(new Event('input')); true`); return search(); };
  await key('f', 2);
  for (const ch of 'abricot') await key(ch);
  let r = await search();
  check('recherche : résultats pendant la frappe', r.count === '1/3' && r.marks === 3 && r.hit === 'Abricot', r);
  check('recherche : le curseur reste dans la case', r.focus === 'find-input', r);
  await key('Return'); await key('Return'); r = await search();
  check('recherche : Entrée avance et fait défiler', r.count === '3/3' && r.visible && r.focus === 'find-input', r);
  await key('Return'); r = await search();
  check('recherche : retour au premier', r.count === '1/3' && r.visible, r);
  await key('Return', 8);
  check('recherche : Maj+Entrée recule', (await search()).count === '3/3');
  check('recherche : pas de résultat à cheval sur deux paragraphes', (await query('finde')).count === '0' && (await query('fin de')).count === '0');
  check('recherche : caractères spéciaux pris à la lettre', (await query('(a+b)')).count === '1/1');
  await query('abricot');
  await mode('edit'); await sleep(300); r = await search();
  check('recherche en modification : texte brut compté', r.count.endsWith('/2') && r.marks === 2, r);
  await js('findInput.focus(); true');
  await query('abricot en'); await sleep(200); r = await search();
  check('recherche en modification : défilement jusqu\'au résultat', r.count === '1/1' && r.visible, r);
  const aligned = await js('(() => { const t = activeTab(); return [t.source.clientWidth, t.mirrorEl.clientWidth, t.source.scrollHeight, t.mirrorEl.scrollHeight, t.source.scrollTop, t.mirrorEl.scrollTop]; })()');
  check('recherche en modification : surlignage aligné sur le texte', aligned[0] === aligned[1] && Math.abs(aligned[2] - aligned[3]) <= 1 && aligned[4] === aligned[5], aligned);
  await key('Escape'); await sleep(200);
  const after = await js('(() => { const s = activeTab().source; return { selected: s.value.slice(s.selectionStart, s.selectionEnd), focused: document.activeElement === s, marks: CSS.highlights.size, hidden: findbar.hidden }; })()');
  check('recherche : Échap ferme, efface et sélectionne le résultat', after.selected === 'abricot en' && after.focused && after.marks === 0 && after.hidden, after);
  check('recherche : le fichier n\'est pas modifié', !(await state()).dirty);

  console.log('12. Citations lisibles dans les deux thèmes');
  await mode('read');
  for (const theme of ['light', 'dark']) {
    const ratios = await js(`(() => { applyTheme('${theme}'); const t = activeTab(); const w = t.win;
      const rgb = (c) => c.match(/[\\d.]+/g).map(Number);
      const lum = (c) => c.slice(0, 3).map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
      const base = rgb(w.getComputedStyle(t.doc.documentElement).backgroundColor);
      return [...t.viewerEl.querySelectorAll('blockquote p, blockquote li')].map(e => {
        const tint = rgb(w.getComputedStyle(e.closest('blockquote')).backgroundColor);
        const a = tint[3] ?? 1;
        const bg = base.map((v, i) => v * (1 - a) + tint[i] * a);
        const [x, y] = [lum(rgb(w.getComputedStyle(e).color)), lum(bg)].sort((p, q) => q - p);
        return Math.round((x + 0.05) / (y + 0.05) * 10) / 10;
      }); })()`);
    check('citations lisibles, thème ' + theme, ratios.length >= 2 && ratios.every((x) => x >= 4.5), ratios);
  }
  await js(`applyTheme('light'); true`);
  await closeAll();

  console.log('13. Document piégé avec un serveur local témoin (politique de page et filtre actifs)');
  const hits = [];
  const server = http.createServer((q, s) => { hits.push(q.url); s.end('x'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const H = `http://127.0.0.1:${server.address().port}`;
  const tag = 'un';
  const trap = [
    `![a](${H}/${tag}-md)`, `<img src="${H}/${tag}-html" srcset="${H}/${tag}-srcset 2x">`,
    `![b](file://a.${tag}.invalid/p/a.png)`, `![c](//b.${tag}.invalid/p/a.png)`, `<img src="\\\\c.${tag}.invalid\\p\\a.png">`,
    `<div style="background:url(//d.${tag}.invalid/p/a.png);height:9px">x</div>`,
    `<video poster="//e.${tag}.invalid/p/a.png" src="${H}/${tag}-video" autoplay></video><audio src="${H}/${tag}-son" autoplay></audio>`,
    `<svg width="9" height="9"><image href="//f.${tag}.invalid/p/a.png"/><image href="${H}/${tag}-svg"/></svg>`,
    `<table background="${H}/${tag}-fond"><tr><td>x</td></tr></table>`,
    '<div style="position:fixed;inset:0;z-index:99999;background:red">faux écran</div>',
    '<div class="mirror">faux calque</div><div id="app" name="tabs">usurpation</div><dialog open>fenêtre</dialog>',
    `<iframe src="${H}/${tag}-cadre"></iframe><style>#chrome{display:none}</style><meta http-equiv="refresh" content="0;url=${H}/${tag}-meta">`,
    '<img src=x onerror="top.pwned=1"><svg><script>top.pwned=2</script></svg>',
    '[banque](https://piege.invalid/login)'
  ].join('\n\n') + '\n';
  await js('window.pwned = null; true');
  await open(write('piege.1.md', trap));
  await sleep(1500);
  const seen = await js(`(() => { const v = activeTab().viewerEl.querySelector('.toastui-editor-contents'); const top = document.elementFromPoint(200, 20); return {
    interdits: v.querySelectorAll('[style],[id],[name],[srcset],[background],style,iframe,video,audio,svg,dialog,form,meta,script').length,
    surInterface: !!top.closest('.docframe'), notice: activeTab().noticeEl.textContent, pwned: window.pwned ?? null,
    titre: [...v.querySelectorAll('a')].pop()?.title, chromeVisible: getComputedStyle(document.getElementById('chrome')).display !== 'none' }; })()`);
  check('sécurité : aucune requête vers le serveur local', hits.length === 0, hits);
  check('sécurité : éléments dangereux retirés', seen.interdits === 0, seen.interdits);
  check('sécurité : le document ne recouvre pas l\'interface', !seen.surInterface && seen.chromeVisible, seen);
  check('sécurité : blocage annoncé', seen.notice.includes('bloquées'), seen.notice);
  check('sécurité : destination du lien au survol', seen.titre === 'https://piege.invalid/login', seen.titre);
  check('sécurité : aucun code exécuté', seen.pwned === null);
  server.close();
  // Du contenu qui passerait le filtre et serait inséré dans la page : la politique de page l'arrête.
  const injected = await js(`(async () => { for (const src of ['//s.script.invalid/p/x.js', 'file:///c:/windows/win.ini']) {
    const s = document.createElement('script'); s.src = src; document.body.appendChild(s); }
    await new Promise((r) => setTimeout(r, 900)); window.injected = window.injected ?? null; return window.injected; })()`);
  check('sécurité : aucun script hors de l\'application', injected === null);
  // Le pont ne connaît que des jetons : un chemin ne lit ni n'écrit rien.
  const secret = write('secret.key', 'secret');
  const bridge = await js(`(async () => ({
    lu: await mdapi.readFile(${JSON.stringify(secret)}).then((r) => r.ok, () => false),
    ecrit: await mdapi.saveFile(${JSON.stringify(file('outil.bat'))}, 'x', { content: '' }).then((r) => r.ok, () => false),
    image: await mdapi.saveImage(${JSON.stringify(secret)}, new ArrayBuffer(4), 'png').then((r) => r.ok, () => false) }))()`);
  check('sécurité : un chemin ne sert ni à lire, ni à écrire, ni à poser une image', !bridge.lu && !bridge.ecrit && !bridge.image && !fs.existsSync(file('outil.bat')), bridge);
  await closeAll();

  console.log('14. Documents qui figeaient la mise en forme');
  const heavy = {
    'tableau.md': '|' + 'a|'.repeat(2000) + '\n|' + '-|'.repeat(2000) + '\n' + '|b|\n'.repeat(2000),
    'citations.md': '>'.repeat(60000) + ' a\n',
    'puces.md': '- '.repeat(20000) + 'a\n',
    'balises.md': '<div>'.repeat(100000) + 'a' + '</div>'.repeat(100000),
    'widget.md': '$$widget0 texte$$\n',
    'numeros.md': '1. '.repeat(60000) + 'a\n',
    'tabulations.md': '-\t'.repeat(20000) + 'a\n',
    'longtableau.md': '|' + 'a|'.repeat(99) + '\n|' + '-|'.repeat(99) + '\n' + '|b|\n'.repeat(15000),
    'escalier.md': Array.from({ length: 1700 }, (_, i) => '  '.repeat(i) + '- a').join('\n')
  };
  for (const [name, content] of Object.entries(heavy)) {
    const p = write(name, content);
    spawn(exe, [p], { env, cwd: dir, stdio: 'ignore' });
    const t0 = Date.now();
    await ready(p);
    await js('activateTab(tabs[tabs.length - 1].id); true');
    const got = await js(`({ plain: activeTab().plain, name: tabTitle(activeTab()), welcome: welcome.classList.contains('visible') })`);
    check(`${name} : texte brut, sans gel ni erreur`, got.plain && got.name === name && !got.welcome && Date.now() - t0 < 6000, { ...got, ms: Date.now() - t0 });
    await closeAll();
  }
  const fence = String.fromCharCode(96).repeat(3);
  const code = write('code.md', [fence, '>'.repeat(60000), fence, ''].join('\n'));
  const t0 = Date.now();
  await open(code);
  await js('document.body.offsetHeight');
  check('bloc de code à longue suite de signes : sans gel', Date.now() - t0 < 6000, Date.now() - t0);
  const text = () => js(`({ plain: activeTab().plain, vu: activeTab().doc.body.innerText.trim() })`);
  const broken = write('repare.md', 'Version UNE\n');
  await open(broken);
  for (const [content, expected] of [['Version DEUX\n\n$$widget0 x$$\n', true], ['Version TROIS\n', false]]) {
    fs.writeFileSync(broken, content);
    await sleep(2600);
    const got = await text();
    check(`après échec, rechargement : ${content.split('\n')[0]}`, got.plain === expected && got.vu.startsWith(content.split('\n')[0]) && !got.vu.includes('UNE'), got);
  }
  await js(`setMode(activeTab(), 'edit'); activeTab().source.value = '$$widget0 y$$'; setMode(activeTab(), 'read');
    setMode(activeTab(), 'edit'); activeTab().source.value = 'Version QUATRE'; setMode(activeTab(), 'read'); true`);
  const got = await text();
  check('après échec, saisie corrigée : nouveau texte affiché', !got.plain && got.vu === 'Version QUATRE', got);
  await closeAll();
  await open(write('fraiche.md', 'mot\n'));
  await js(`setMode(activeTab(), 'edit'); activeTab().source.value = 'mot'; setMode(activeTab(), 'read');
    setMode(activeTab(), 'edit'); activeTab().source.value = '- '.repeat(50) + 'mot'; setMode(activeTab(), 'read'); showFind(); findInput.value = 'mot'; runFind(true); true`);
  check('texte brut : la recherche ne compte pas l\'ancien rendu', (await js(`findCount.textContent`)) === '1/1', await js(`findCount.textContent`));
  await js(`hideFind(); true`);
  await closeAll();
  await open(write('legitimes.md', '* '.repeat(14) + '*\n\n- un\n\n' + '`' + '|'.repeat(210) + '`\n\n|' + 'col|'.repeat(30) + '\n|' + '---|'.repeat(30) + '\n|' + 'valeur longue|'.repeat(30) + '\n'));
  const wide = await js(`(() => { const v = activeTab().viewerEl; const w = activeTab().win; return { plain: activeTab().plain, defile: v.scrollWidth > v.clientWidth && w.getComputedStyle(v).overflowX === 'auto' }; })()`);
  check('filet et barres verticales : mise en forme gardée', !wide.plain, wide);
  check('tableau large : défilement possible', wide.defile, wide);
  await open(write('habits.md', '<div class="notice pane active">faux avis</div>\n\n[<span title="https://banque.invalid">Se connecter</span>](https://piege.invalid/x)\n\n- [x] fait\n'));
  const dress = await js(`(() => { const v = activeTab().viewerEl; return { empruntes: v.querySelectorAll('.notice,.pane,.active').length, titres: [...v.querySelectorAll('a [title]')].length, lien: v.querySelector('a').title, case: !!v.querySelector('.task-list-item.checked') }; })()`);
  check('sécurité : habillage de l\'application non empruntable', dress.empruntes === 0 && dress.case, dress);
  check('sécurité : destination au survol non falsifiable', dress.titres === 0 && dress.lien === 'https://piege.invalid/x', dress);
  fs.writeFileSync(file('gros.md'), Buffer.alloc(21 * 1024 * 1024, 'a'));
  const before = await js('tabs.length');
  spawn(exe, [file('gros.md')], { env, cwd: dir, stdio: 'ignore' });
  const bigTitle = await modalTitle();
  const bigText = await js(`modalBox.textContent`);
  if (!/volumineux/.test(bigText)) console.log('  texte de la question :', bigText);
  await answer('OK');
  check('fichier de plus de 20 Mo refusé, l\'utilisateur est prévenu', bigTitle === 'MDReader' && /volumineux/.test(bigText) && (await js('tabs.length')) === before, bigText);
  await open(write('foisonnant.md', 'e '.repeat(30000) + '\n'));
  await js(`showFind(); findInput.value = 'e'; runFind(true); true`);
  check('recherche plafonnée', (await js(`findCount.textContent`)).endsWith('/10000+'), await js(`findCount.textContent`));
  await js('hideFind(); true');

  check('aucune alerte', (await js(`window.alerts`)).length === 0);
  check('console sans erreur', consoleErrors.length === 0, consoleErrors.slice(0, 3));
}

try {
  await main();
} catch (error) {
  failures.push('arrêt : ' + error.message);
  console.log('ARRÊT', error.message);
} finally {
  await stop();
  fs.rmSync(settings, { recursive: true, force: true });
}
console.log(`\n${passed} verts, ${failures.length} rouges`);
if (failures.length) { console.log(failures.join('\n')); process.exit(1); }
