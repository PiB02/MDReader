// Édition directe du document, sur la vraie fenêtre de la version 2, avec de vraies frappes
// (événements clavier et saisie envoyés par le port de débogage, dans le cadre isolé).
// Chaque scénario vérifie le texte obtenu ET que le reste du fichier garde ses octets.
// Usage : node test/pilote-edition.mjs <mdreader.exe construit avec --features pilotage>
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) throw new Error('exécutable à contrôler introuvable');
const settings = path.join(process.env.APPDATA, 'fr.pb.mdreader.dev');
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-edition-')));
const port = 9300 + (process.pid % 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`  vert  ${name}`); } else {
    failures.push(name);
    console.log(`  ROUGE ${name}${detail === undefined ? '' : ' : ' + JSON.stringify(detail).slice(0, 400)}`);
  }
}
async function until(test, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await test(); if (v) return v; }
  return null;
}
const alive = (c) => c.exitCode === null && c.signalCode === null;
const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, WEBVIEW2_USER_DATA_FOLDER: path.join(dir, 'profil') };
let socket; let sequence = 0; const waiting = new Map(); let app;
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('sans réponse : ' + method)); }, 20000);
    waiting.set(id, ({ result, error }) => { clearTimeout(timer); if (error) reject(new Error(error.message)); else resolve(result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 400));
  return r.result.value;
}
const KEYS = { Enter: [13, '\r'], Backspace: [8], Delete: [46], Tab: [9], ArrowRight: [39], ArrowLeft: [37], ArrowDown: [40], End: [35], Home: [36] };
async function key(k, modifiers = 0) {
  const named = KEYS[k];
  const single = !named && k.length === 1;
  const vk = named ? named[0] : k.toUpperCase().charCodeAt(0);
  const code = named ? k : 'Key' + k.toUpperCase();
  const text = named ? named[1] : (single && !(modifiers & 2) ? k : undefined);
  await send('Input.dispatchKeyEvent', { type: modifiers & 2 || !text ? 'rawKeyDown' : 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, text });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(120);
}
const typeText = async (t) => { await send('Input.insertText', { text: t }); await sleep(120); };
async function start() {
  app = spawn(exe, [], { env, cwd: dir, stdio: 'ignore' });
  const page = await until(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.startsWith('https://tauri.localhost')); } catch { return null; }
  }, 30000);
  if (!page) throw new Error('la page ne répond pas');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (m) => { const r = JSON.parse(m.data); waiting.get(r.id)?.(r); waiting.delete(r.id); };
  await send('Runtime.enable');
  await until(() => js(`typeof tabs !== 'undefined' && typeof mdapi !== 'undefined'`));
}
const stop = async () => {
  socket?.close();
  if (app && alive(app)) { spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F']); await until(() => !alive(app), 5000); }
};
const file = (n) => path.join(dir, n);
const write = (n, c) => { fs.writeFileSync(file(n), c); return file(n); };
const read = (n) => fs.readFileSync(file(n), 'utf8');
const ready = (p) => until(() => js(`(() => { const t = tabs.find((t) => samePath(t.filePath, ${JSON.stringify(p)})); return !!t && !!t.viewer && t.rendered !== null && !!t.model; })()`), 20000);
async function open(p) {
  spawn(exe, [p], { env, cwd: dir, stdio: 'ignore' });
  const ok = await ready(p);
  if (ok) await js(`activateTab(tabs.find((t) => samePath(t.filePath, ${JSON.stringify(p)})).id); true`);
  await sleep(300);
  return ok;
}
const closeAll = () => js(`(async () => { for (const t of [...tabs]) { t.pending = false; t.base = t.source.value; t.missing = false; await closeTab(t.id); } return true; })()`);
// Place le curseur dans le document : { sel: 'h1', at: 'end' | 'start' | nombre } ou une sélection de mot.
const caret = (selector, offset = 'end') => js(`(() => {
  const t = activeTab(); const el = t.doc.querySelector(${JSON.stringify(selector)});
  t.model.container.focus(); t.win.focus();
  const walker = t.doc.createTreeWalker(el, NodeFilter.SHOW_TEXT); let node = walker.nextNode(); let last = node;
  while ((node = walker.nextNode())) last = node;
  const first = t.doc.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
  const r = t.doc.createRange(); const off = ${JSON.stringify(offset)};
  if (off === 'end') { r.setStart(last, last.data.length); } else if (off === 'start') { r.setStart(first, 0); } else { r.setStart(first, off); }
  r.collapse(true); const s = t.win.getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
const selectWord = (selector, word) => js(`(() => {
  const t = activeTab(); const el = t.doc.querySelector(${JSON.stringify(selector)});
  t.model.container.focus(); t.win.focus();
  const w = t.doc.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const i = n.data.indexOf(${JSON.stringify(word)}); if (i >= 0) {
    const r = t.doc.createRange(); r.setStart(n, i); r.setEnd(n, i + ${JSON.stringify(word)}.length); const s = t.win.getSelection(); s.removeAllRanges(); s.addRange(r); return true; } }
  return false; })()`);
const settled = async () => { await sleep(700); return js(`activeTab().source.value`); };
const clickTool = (cmd) => js(`document.querySelector('#fmtbar [data-cmd="${cmd}"]').click(); true`);

async function main() {
  fs.rmSync(settings, { recursive: true, force: true });
  await start();
  const DOC = '# Titre\n\nUn **gras** et `code`, [lien](http://x.fr "t") et ![b](https://img.shields.io/a.svg).\n\nDeuxième paragraphe.\n\n<!-- commentaire -->\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n> cite\n\nFin.\n';

  console.log('1. Corriger du texte');
  let p = write('a.md', DOC);
  check('ouvert, modifiable, barre visible', (await open(p)) && await js(`!!activeTab().model && !document.getElementById('fmtbar').hidden`));
  check('pas marqué modifié à l\'ouverture', !(await js(`isDirty(activeTab())`)));
  await caret('h1', 'end'); await typeText(' indien');
  check('modifié dès la frappe, avant la traduction', await js(`isDirty(activeTab())`));
  let v = await settled();
  check('titre corrigé, tout le reste identique', v === DOC.replace('# Titre', '# Titre indien'), v.slice(0, 80));
  await caret('p', 'start'); await typeText('Voici : ');
  v = await settled();
  check('paragraphe riche : badge, lien, gras intacts', v === DOC.replace('# Titre', '# Titre indien').replace('Un **gras**', 'Voici : Un **gras**'), v.slice(0, 160));
  await js(`saveTab(activeTab())`); await sleep(500);
  check('enregistré : mêmes octets que le texte', read('a.md') === v);
  check('plus modifié après enregistrement', !(await js(`isDirty(activeTab())`)));
  await typeText('é à ç œ'); v = await settled();
  check('accents saisis', v.includes('é à ç œ'), v.slice(0, 120));
  await closeAll();

  console.log('2. Structure : Entrée, gras, titre, suppression');
  p = write('b.md', DOC); await open(p);
  await caret('p:nth-of-type(2)', 'end'); await key('Enter'); await typeText('Troisième.');
  v = await settled();
  check('Entrée crée un paragraphe', v.includes('Deuxième paragraphe.\n\nTroisième.\n\n<!-- commentaire -->'), v.slice(60, 200));
  await selectWord('p:nth-of-type(2)', 'Deuxième'); await key('b', 2);
  v = await settled();
  check('Ctrl+B : mot en gras, reste identique', v.includes('**Deuxième** paragraphe.\n\nTroisième.'), v.slice(60, 200));
  await selectWord('p:nth-of-type(3)', 'Troisième'); await clickTool('h2');
  v = await settled();
  check('Titre 2 depuis un paragraphe', v.includes('## Troisième.') || v.includes('## Troisième'), v.slice(60, 220));
  check('commentaire HTML et liste intacts', v.includes('<!-- commentaire -->\n\n- a\n- b\n'), v);
  await js(`activeTab().doc.querySelector('blockquote').scrollIntoView(); true`);
  await selectWord('blockquote p', 'cite');
  await key('Backspace');
  await sleep(100);
  v = await settled();
  check('citation vidée : pas de crash, texte cohérent', typeof v === 'string' && v.includes('<!-- commentaire -->'), v.slice(-80));
  await closeAll();

  console.log('3. Tableau et liste');
  p = write('c.md', 'Avant\n\nAprès\n'); await open(p);
  await caret('p', 'end'); await clickTool('table');
  await typeText('A'); await key('Tab'); await typeText('B'); await key('Tab'); await typeText('C');
  v = await settled();
  check('tableau inséré et rempli (Tab entre cellules)', v.includes('| A | B | C |') && v.includes('Avant') && v.includes('Après'), v);
  await key('Tab'); await key('Tab'); await key('Tab'); await key('Tab'); await key('Tab');
  await typeText('Z'); v = await settled();
  check('Tab dans la dernière cellule ajoute une ligne', (v.match(/^\|/gm) || []).length >= 4, v);
  await closeAll();
  p = write('d.md', '- a\n- b\n\nFin\n'); await open(p);
  await caret('li:nth-of-type(2) p', 'end'); await typeText(' bis'); v = await settled();
  check('élément de liste corrigé', v === '- a\n- b bis\n\nFin\n', v);
  await key('Enter'); await typeText('c'); v = await settled();
  check('Entrée dans une liste : nouvel élément', v.startsWith('- a\n- b bis\n- c'), v + ' || ' + await js(`activeTab().refusal + ' ' + activeTab().model.container.innerHTML.slice(0, 600)`));
  await closeAll();

  console.log('4. Annuler, fermeture, disque');
  p = write('e.md', 'Un deux\n\nFin\n'); await open(p);
  await caret('p', 'end'); await typeText(' trois'); await settled();
  await key('z', 2); v = await settled();
  check('Ctrl+Z annule la frappe', v === 'Un deux\n\nFin\n', v);
  await caret('p', 'end'); await typeText('!');
  const early = await js(`(() => { const t = activeTab(); return { dirty: isDirty(t), pending: t.pending }; })()`);
  check('fermer juste après une frappe : compté modifié', early.dirty === true, early);
  fs.writeFileSync(p, 'Autre contenu\n'); await sleep(2600);
  v = await js(`activeTab().source.value`);
  check('le disque ne remplace jamais un texte en cours de frappe', v.includes('Un deux!'), v);
  await closeAll();

  console.log('5. Fins de ligne et BOM');
  for (const [name, eol, bom] of [['crlf.md', '\r\n', ''], ['bom.md', '\r\n', '﻿']]) {
    const original = bom + ['# T', '', 'Un deux.', '', '- a', '- b', ''].join(eol);
    p = write(name, original); await open(p);
    await caret('p', 'end'); await typeText(' trois');
    await settled(); await js(`saveTab(activeTab())`); await sleep(600);
    const wanted = bom + ['# T', '', 'Un deux. trois', '', '- a', '- b', ''].join(eol);
    check(`${name} : seule la ligne touchée change, fins de ligne gardées`, fs.readFileSync(p, 'utf8') === wanted, JSON.stringify(fs.readFileSync(p, 'utf8')));
    await closeAll();
  }

  console.log('6. Document neuf');
  await js(`newDocument(); true`); await sleep(800);
  check('document neuf modifiable', await js(`!!activeTab().model`));
  await js(`activeTab().model.container.focus(); true`); await typeText('Bonjour'); await key('Enter'); await typeText('le monde');
  v = await settled();
  check('texte dans un document neuf', v.trim() === 'Bonjour\n\nle monde', JSON.stringify(v));
  await closeAll();

  console.log('7. Retour au texte brut et au document');
  p = write('f.md', DOC); await open(p);
  await caret('h1', 'end'); await typeText('!');
  await js(`setMode(activeTab(), 'edit'); true`); await sleep(300);
  check('le texte brut montre la modification', (await js(`activeTab().source.value`)).startsWith('# Titre!'));
  await js(`setMode(activeTab(), 'read'); true`); await sleep(500);
  check('retour au document : toujours modifiable', await js(`!!activeTab().model`));
  await closeAll();

  console.log('8. Case à cocher');
  p = write('g.md', '- [ ] une\n- [ ] deux\n\nFin\n'); await open(p);
  const hits = [];
  for (let dx = -34; dx <= 24; dx += 2) {
    await js(`(() => { const t = activeTab(); t.doc.querySelectorAll('li.task-list-item.checked').forEach((l) => l.classList.remove('checked')); t.pending = false; true; })()`);
    const box = await js(`(() => { const t = activeTab(); const li = t.doc.querySelector('li.task-list-item'); li.scrollIntoView(); const r = li.getBoundingClientRect(); const f = t.frame.getBoundingClientRect(); return { x: Math.round(f.left + r.left), y: Math.round(f.top + r.top + r.height / 2) }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: box.x + dx, y: box.y, button: 'left', clickCount: 1 });
    await sleep(120);
    if (await js(`!!activeTab().doc.querySelector('li.task-list-item.checked')`)) hits.push(dx);
  }
  console.log('  décalages qui cochent :', JSON.stringify(hits));
  await closeAll();

  console.log('9. Gestes près d\'un contenu que la traduction ne sait pas redire');
  const RICH = 'Voir [x](http://x.fr "titre")\n\nPRECIEUX paragraphe.\n\nFin\n';
  p = write('h.md', RICH); await open(p);
  await caret('p:nth-of-type(2)', 'start'); await key('Backspace'); v = await settled();
  check('retour arrière : refusé en entier, rien de perdu', v === RICH, v);
  check('refus signalé, document refait et modifiable', await js(`activeTab().refusal === true && !!activeTab().model && activeTab().doc.body.innerText.includes('PRECIEUX')`));
  await caret('p', 4); await key('Enter'); v = await settled();
  check('Entrée au milieu : refusée, aucun doublon', v === RICH, v);
  await caret('p:nth-of-type(3)', 'end'); await typeText(' !'); v = await settled();
  check('après un refus, la correction suivante passe', v === RICH.replace('Fin', 'Fin !'), v);
  await caret('p:nth-of-type(2)', 'end'); await typeText(' avant'); await caret('p:nth-of-type(2)', 'start'); await key('Backspace'); v = await settled();
  check('un refus n\'emporte pas la frappe qui précède', v.includes('PRECIEUX paragraphe. avant') && v.includes('"titre")\n\n'), v);
  await closeAll();
  p = write('i.md', 'Voir [x](http://a.fr) ici\n'); await open(p);
  await js(`(() => { activeTab().model.container.querySelector('a').setAttribute('href', 'http://b.fr'); return true; })()`);
  v = await settled();
  check('destination d\'un lien changée : texte et état suivent', v === 'Voir [x](http://b.fr) ici\n' && await js(`isDirty(activeTab())`), v);
  await closeAll();
  p = write('j.md', '- a\n- b\n\nFin\n'); await open(p);
  await caret('li:nth-of-type(2) p', 'end'); await key('Tab'); v = await settled();
  check('Tab dans une liste : élément décalé', /^- a\n {2,4}- b\n\nFin\n$/.test(v), v);
  await caret('li li p', 'end'); await key('Tab', 8); v = await settled();
  check('Maj+Tab : élément remonté', v === '- a\n- b\n\nFin\n', v);
  await closeAll();

  console.log('10. Annuler après un refus ; fermer après une frappe refusée');
  const TWO = 'Premier paragraphe\n\nVoir [x](http://x.fr "t") ici\n\nFin\n';
  p = write('k.md', TWO); await open(p);
  await caret('p:nth-of-type(3)', 'end'); await typeText(' !'); await settled();
  await caret('p:nth-of-type(2)', 'start'); await key('Backspace'); await settled();
  await key('z', 2); v = await settled();
  check('Ctrl+Z après un refus : revient d\'un pas, rien en double', v === TWO, v);
  await key('y', 2); v = await settled();
  check('Ctrl+Y rétablit', v === TWO.replace('Fin', 'Fin !'), v);
  await caret('p:nth-of-type(2)', 'start'); await key('Backspace'); await settled();
  await typeText('Oh '); v = await settled();
  check('après un refus le curseur reste à sa place', v.includes('\n\nOh Voir [x]'), v);
  await closeAll();
  p = write('l.md', '```\nab\n```\n\nFin\n'); await open(p);
  await caret('code', 1); await key('Enter'); v = await settled();
  check('Entrée dans un bloc de code', v === '```\na\nb\n```\n\nFin\n', v);
  await closeAll();
  p = write('m.md', 'Un\n\nFin bout\n'); await open(p);
  await caret('p:nth-of-type(2)', 'end'); await clickTool('quote'); v = await settled();
  check('barre : Citation', v === 'Un\n\n> Fin bout\n', v);
  await key('z', 2); await settled(); await caret('p:nth-of-type(2)', 'end'); await clickTool('ul'); v = await settled();
  check('barre : Puces', v === 'Un\n\n- Fin bout\n', v);
  await closeAll();
  p = write('n.md', TWO); await open(p);
  await caret('p:nth-of-type(2)', 'start'); await key('Backspace');
  const closing = await js(`(async () => { const t = activeTab(); const done = closeTab(t.id); await new Promise((r) => setTimeout(r, 300)); const text = modalBox.innerText; modalBox.querySelector('button').click(); await done; return { text, open: tabs.includes(t) }; })()`);
  check('fermer juste après une frappe refusée : on le dit, l\'onglet reste', closing.open && /annul|undone/i.test(closing.text), closing);
  await closeAll();

  console.log(failures.length ? `\n${failures.length} ROUGE(S) : ${failures.join(' ; ')}` : `\nTOUT VERT (${passed})`);
  await stop();
  process.exit(failures.length ? 1 : 0);
}
main().catch(async (e) => { console.error('ERREUR', e.message); await stop(); process.exit(2); });
