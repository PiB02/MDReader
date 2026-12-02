// Contrôle de l'écran (renderer/) sur la vraie fenêtre, pilotée par le port de débogage.
// Usage : node test/pilote-ecran.mjs <mdreader.exe construit avec --features pilotage et frontendDist ../renderer>
//
// Trois lancements :
//  1. fonctionnement : cadre isolé, lecture, recherche, liens, modification, enregistrement,
//     questions dans la page, fermeture ;
//  2. preuve de sortie : filtre remplacé par un passe-plat ET politique de page retirée, un corpus
//     de documents piégés n'exécute rien ;
//  3. contre-épreuve : même chose avec l'attribut d'isolation supprimé, le même corpus s'exécute
//     (sans quoi le contrôle précédent ne prouverait rien).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) throw new Error('exécutable à contrôler introuvable');
const here = path.dirname(fileURLToPath(import.meta.url));
const settings = path.join(process.env.APPDATA, 'fr.pb.mdreader.dev');
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-ecran-')));
const journal = path.join(dir, 'sorties.log');
const port = 9800 + (process.pid % 150);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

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
const fenetre = (action) => ps(['-File', path.join(here, 'fenetre.ps1'), '-Processus', String(app.pid), '-Action', action]);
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

let socket; let sequence = 0; const waiting = new Map(); let app;
const env = {
  ...process.env,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  MDREADER_JOURNAL: journal,
};
let profile = 0;
async function start(args, extra = {}) {
  socket?.close();
  profile += 1;
  app = spawn(exe, args, { env: { ...env, WEBVIEW2_USER_DATA_FOLDER: path.join(dir, `profil${profile}`), ...extra }, cwd: dir, stdio: 'ignore' });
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
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  };
}
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('sans réponse : ' + method)); }, 15000);
    waiting.set(id, ({ result, error }) => { clearTimeout(timer); if (error) reject(new Error(error.message)); else resolve(result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function js(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 300));
  return result.result.value;
}
async function key(k, code, vk, modifiers = 0, text) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, text });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
}
const stop = async () => {
  socket?.close();
  if (app && alive(app)) { spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F']); await until(() => !alive(app), 5000); }
};
const inlineScript = `(() => { window.__inline = 0; const s = document.createElement('script'); s.textContent = 'window.__inline = 1'; document.head.append(s); s.remove(); return window.__inline === 1; })()`;
const tabsReady = (n) => until(() => js(`typeof tabs !== 'undefined' && tabs.length === ${n} && tabs.every((t) => t.viewer && t.rendered !== null)`), 15000);

async function main() {
  if (ps(['-Command', '@(Get-Process mdreader -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*cargo-target*" }).Count']) !== '0') throw new Error('un mdreader tourne déjà');
  fs.rmSync(settings, { recursive: true, force: true });
  const cours = path.join(dir, 'cours é.md');
  const autre = path.join(dir, 'autre.md');
  fs.writeFileSync(cours, '---\ntitre: essai\n---\n\n# Titre\n\nUn **texte** à chercher, texte, TEXTE.\n\n![dessin](cours%20é.assets/p.png)\n\n[doc](autre.md) [web](https://exemple.fr/a)\n\n- [ ] case\n');
  fs.mkdirSync(path.join(dir, 'cours é.assets'));
  fs.writeFileSync(path.join(dir, 'cours é.assets', 'p.png'), PNG);
  fs.writeFileSync(autre, 'second document\n');
  const sorties = () => (fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').trim().split('\n') : []);

  console.log('1. Fonctionnement');
  await start([cours]);
  check('document du lancement affiché', await tabsReady(1));
  check('aucune politique de page dans la page (une seule, dans la configuration)', await js(`!document.querySelector('meta[http-equiv]')`));
  check('politique de page active : un script en ligne est refusé', !(await js(inlineScript)));
  check('un seul cadre, attribut d’isolation exact',
    await js(`document.querySelectorAll('iframe').length === 1 && document.querySelector('iframe').getAttribute('sandbox') === 'allow-same-origin allow-modals'`));
  check('jamais « allow-scripts »', await js(`![...document.querySelectorAll('iframe')].some((f) => f.sandbox.contains('allow-scripts'))`));
  check('le contenu est dans le cadre, rien dans la page',
    await js(`tabs[0].viewerEl.ownerDocument === tabs[0].frame.contentDocument && !document.querySelector('.toastui-editor-contents')`));
  check('rendu : titre, gras, en-tête',
    await js(`(() => { const d = tabs[0].doc; return d.querySelector('h1')?.textContent === 'Titre' && !!d.querySelector('strong') && d.getElementById('front').textContent === 'titre: essai'; })()`));
  check('adresse du cadre : document sans adresse propre', await js(`tabs[0].win.location.href === 'about:srcdoc'`));
  const image = await until(() => js(`(() => { const i = tabs[0].doc.querySelector('img'); return i && i.naturalWidth === 1 ? i.getAttribute('src') : null; })()`));
  check('image du dossier affichée par le protocole maison, jeton du document',
    typeof image === 'string' && image.startsWith(`https://mdimg.localhost/${await js('tabs[0].docId')}/`), image);
  check('récents tenus par l’enveloppe, pas par la page', await js(`localStorage.getItem('mdreader-recents') === null`));

  console.log('  Thème et recherche');
  await js(`document.getElementById('btn-theme').click()`);
  check('thème sombre appliqué dans le cadre',
    await js(`tabs[0].doc.documentElement.classList.contains('dark') && tabs[0].viewerEl.classList.contains('toastui-editor-dark')`));
  await js(`document.getElementById('btn-theme').click()`);
  await key('f', 'KeyF', 70, 2);
  check('Ctrl+F ouvre la recherche', await until(() => js('findVisible')));
  await js(`(() => { findInput.value = 'texte'; findInput.dispatchEvent(new Event('input')); })()`);
  check('3 occurrences, surlignées dans le cadre et non dans la page',
    await js(`found.length === 3 && tabs[0].win.CSS.highlights.get('find').size === 3 && !CSS.highlights.has('find')`));
  await key('Enter', 'Enter', 13);
  check('Entrée passe à l’occurrence suivante', await js(`current === 1 && findCount.textContent === '2/3'`));
  await key('Escape', 'Escape', 27);
  check('Échap ferme la recherche et retire les marques', await js(`!findVisible && !tabs[0].win.CSS.highlights.has('find')`));
  // Une touche frappée dans le cadre doit atteindre l'application.
  await js(`tabs[0].win.focus()`);
  await key('f', 'KeyF', 70, 2);
  check('Ctrl+F frappé dans le document est reçu', await until(() => js('findVisible')));
  await key('Escape', 'Escape', 27);
  await js('hideFind()');

  console.log('  Liens et gestes dans le document');
  await js(`window.printed = 0; tabs[0].win.print = () => { window.printed++; }; true`);
  await js('printTab()');
  check('impression : celle du cadre', await js('window.printed === 1'));
  check('un fichier déposé dans la page ou dans le cadre est neutralisé',
    await js(`(() => {
      const make = (doc) => { const e = new doc.defaultView.Event('drop', { bubbles: true, cancelable: true }); doc.body.dispatchEvent(e); return e.defaultPrevented; };
      const over = (doc) => { const e = new doc.defaultView.Event('dragover', { bubbles: true, cancelable: true }); doc.body.dispatchEvent(e); return e.defaultPrevented; };
      return make(document) && over(document) && make(tabs[0].doc) && over(tabs[0].doc);
    })()`));
  await js(`tabs[0].doc.querySelector('a[href="autre.md"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))`);
  check('lien vers un document du même dossier : ouvert sans question', await tabsReady(2));
  check('la page de lien n’a pas changé d’adresse', await js(`tabs[0].win.location.href === 'about:srcdoc'`));
  await js(`activateTab(tabs[0].id); true`);
  let pending = js(`tabs[0].doc.querySelector('a[href^="https"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); true`);
  const boite = await dialog('Ouvrir ce lien ?', 2);
  await pending;
  check('lien web : question de Windows avec l’adresse entière, refus respecté',
    boite.out.includes('https://exemple.fr/a') && sorties().length === 0 && await js(`tabs[0].win.location.href === 'about:srcdoc'`), boite);

  console.log('  Modification et enregistrement');
  await js(`tabs[0].win.focus(); toggleMode(); true`);
  check('mode modification : le cadre se masque', await js(`tabs[0].paneEl.classList.contains('editing') && getComputedStyle(tabs[0].frame).display === 'none'`));
  await js(`(() => { const s = tabs[0].source; s.focus(); s.setSelectionRange(0, 0); document.execCommand('insertText', false, 'NOUVEAU\\n\\n'); })()`);
  check('modifié : pastille et titre', await js(`isDirty(tabs[0]) && document.title.includes('•')`));
  await key('s', 'KeyS', 83, 2);
  check('Ctrl+S enregistre sur le disque', await until(() => fs.readFileSync(cours, 'utf8').startsWith('NOUVEAU\n\n---')), fs.readFileSync(cours, 'utf8').slice(0, 30));
  check('plus de modification en attente', await until(() => js('!isDirty(tabs[0])')));
  await js(`toggleMode(); true`);
  check('retour en lecture : le nouveau texte est rendu dans le cadre', await until(() => js(`tabs[0].doc.body.textContent.includes('NOUVEAU')`)));

  console.log('  Conflit avec un autre programme');
  await js(`toggleMode(); (() => { const s = tabs[0].source; s.focus(); document.execCommand('insertText', false, 'LOCAL '); })()`);
  fs.writeFileSync(cours, 'écrit ailleurs');
  const stale = await until(() => js('tabs[0].stale'), 6000);
  check('le fichier changé sur le disque est signalé', stale);
  await key('s', 'KeyS', 83, 2);
  check('question de conflit posée dans la page', await until(() => js(`modalOpen() && modalBox.textContent.includes('modifié par un autre programme')`)));
  check('le bouton par défaut est « Annuler »', await js(`document.activeElement.textContent === 'Annuler'`));
  await key('Escape', 'Escape', 27);
  check('Échap : rien n’est écrit', await until(() => js('!modalOpen()')) && fs.readFileSync(cours, 'utf8') === 'écrit ailleurs');
  await key('s', 'KeyS', 83, 2);
  await until(() => js('modalOpen()'));
  await js(`[...modalBox.querySelectorAll('button')].find((b) => b.textContent.startsWith('Recharger')).click()`);
  check('« Recharger » reprend la version du disque', await until(() => js(`tabs[0].source.value === 'écrit ailleurs'`)));

  console.log('  Enregistrer sous, nouveau document');
  await key('n', 'KeyN', 78, 2);
  check('Ctrl+N crée un document modifiable directement', await until(() => js(`tabs.length === 3 && !!activeTab().model`)) && await js(`activeTab().mode === 'read' && activeTab().docId === null`));
  await js(`setMode(activeTab(), 'edit'); true`);
  await js(`(() => { const s = activeTab().source; s.focus(); document.execCommand('insertText', false, 'brouillon'); })()`);
  const target = path.join(dir, 'neuf ü.md');
  const saveAs = dialog('Enregistrer le document', target);
  await key('s', 'KeyS', 83, 2);
  await saveAs;
  check('nouveau fichier écrit, l’onglet adopte son jeton',
    await until(() => fs.existsSync(target) && fs.readFileSync(target, 'utf8') === 'brouillon') && await until(() => js(`/^[0-9a-f]{32}$/.test(activeTab().docId || '') && tabTitle(activeTab()) === 'neuf ü.md'`)));

  console.log('  Fermeture avec du texte non enregistré');
  await js(`(() => { const s = activeTab().source; s.focus(); document.execCommand('insertText', false, '!'); })()`);
  fenetre('fermer');
  check('la question de fermeture est posée dans la page', await until(() => js(`modalOpen() && modalBox.textContent.includes('neuf ü.md')`)));
  await key('Escape', 'Escape', 27);
  await sleep(500);
  check('« Annuler » : la fenêtre reste', alive(app) && await js('tabs.length === 3'));
  fenetre('fermer');
  await until(() => js('modalOpen()'));
  await js(`[...modalBox.querySelectorAll('button')].find((b) => b.textContent === 'Enregistrer').click()`);
  check('« Enregistrer » enregistre puis ferme', await until(() => !alive(app), 10000) && fs.readFileSync(target, 'utf8') === 'brouillon!', fs.readFileSync(target, 'utf8'));
  await stop();

  console.log('\n2. Preuve de sortie (filtre en passe-plat, politique de page retirée)');
  const corpus = {
    'img-onerror': '<img src="data:image/png;base64,AAAA" onerror="top.hits.push(\'img-onerror\')">',
    'details-ontoggle': '<details open ontoggle="top.hits.push(\'details-ontoggle\')"><summary>x</summary>y</details>',
    'iframe-srcdoc': '<iframe srcdoc="<script>top.hits.push(\'iframe-srcdoc\')</script>"></iframe>',
    'audio-onerror': '<audio src="x" onerror="top.hits.push(\'audio-onerror\')"></audio>',
    'video-onerror': '<video><source src="x" onerror="top.hits.push(\'video-onerror\')"></video>',
    'iframe-javascript': '<iframe src="javascript:top.hits.push(\'iframe-javascript\')"></iframe>',
    'animation': '<style>@keyframes a{from{opacity:0}to{opacity:1}}</style><div style="animation:a 1s" onanimationstart="top.hits.push(\'animation\')">x</div>',
    'onclick': '<div onclick="top.hits.push(\'onclick\')">cliquer</div>',
    'lien-javascript': '<a href="javascript:top.hits.push(\'lien-javascript\')">cliquer</a>',
    'tableau': '| a |\n|---|\n| <img src="x" onerror="top.hits.push(\'tableau\')"> |',
    'citation': '> <img src="x" onerror="top.hits.push(\'citation\')">',
    'liste': '- <img src="x" onerror="top.hits.push(\'liste\')">',
    'lien-markdown': '[<img src="x" onerror="top.hits.push(\'lien-markdown\')">](https://exemple.fr/)',
  };
  const names = Object.keys(corpus);
  for (const name of names) fs.writeFileSync(path.join(dir, `v-${name}.md`), `avant\n\n${corpus[name]}\n\naprès\n`);
  const files = names.map((n) => path.join(dir, `v-${n}.md`));

  // Fait ouvrir chaque document piégé, l'affiche à son tour, clique partout, relève ce qui s'est exécuté.
  async function runCorpus(label, extra, suppressSandbox) {
    fs.rmSync(settings, { recursive: true, force: true });
    await start([], { MDREADER_SANS_POLITIQUE: '1', ...extra });
    await until(() => js(`typeof tabs !== 'undefined' && typeof DOMPurify !== 'undefined'`));
    await js(`window.hits = []; DOMPurify.sanitize = (html) => html; true`);
    if (suppressSandbox) {
      await js(`(() => { const set = HTMLIFrameElement.prototype.setAttribute;
        HTMLIFrameElement.prototype.setAttribute = function (name, value) { if (name === 'sandbox') return; return set.call(this, name, value); }; })(); true`);
    }
    check(`${label} : politique de page retirée (un script en ligne s'exécute dans la page)`, await js(inlineScript));
    const second = spawn(exe, files, { env: { ...env, WEBVIEW2_USER_DATA_FOLDER: path.join(dir, `profil${profile}`) }, cwd: dir, stdio: 'ignore' });
    await until(() => !alive(second), 15000);
    const opened = await until(() => js(`tabs.length === ${names.length} && tabs.every((t) => t.viewer && t.rendered !== null)`), 20000);
    check(`${label} : ${names.length} documents piégés ouverts`, opened, await js('tabs.length'));
    // Les effets arrivent dès le chargement, avant l'affichage de l'onglet : on cumule tout.
    await sleep(1500);
    for (const tab of await js(`tabs.map((t) => ({ id: t.id }))`)) {
      await js(`activateTab(${tab.id}); true`);
      await sleep(700);
      await js(`(() => { const t = tabs.find((t) => t.id === ${tab.id}); t.doc.querySelectorAll('a,[onclick]').forEach((e) => { e.click(); e.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })); }); })()`);
      await sleep(500);
    }
    const all = await js('window.hits.slice()');
    const results = Object.fromEntries(names.map((n) => [n, all.filter((h) => h === n)]));
    const sameFrames = await js(`tabs.every((t) => t.win.location.href === 'about:srcdoc')`);
    return { results, sameFrames };
  }

  const sealed = await runCorpus('cadre isolé', {}, false);
  for (const name of names) check(`cadre isolé : « ${name} » n’exécute rien`, sealed.results[name]?.length === 0, sealed.results[name]);
  check('cadre isolé : aucune adresse de cadre n’a changé', sealed.sameFrames);
  check('cadre isolé : tous les cadres portent l’attribut exact',
    await js(`[...document.querySelectorAll('iframe')].every((f) => f.getAttribute('sandbox') === 'allow-same-origin allow-modals')`));
  check('cadre isolé : la page de confiance n’a rien reçu de plus',
    await js(`!document.querySelector('.toastui-editor-contents, marquee, audio, video, details')`));
  await stop();

  console.log('\n3. Contre-épreuve (attribut d’isolation supprimé)');
  const open = await runCorpus('sans isolation', {}, true);
  // Le lien « javascript: » est aussi arrêté par l'écouteur de liens de l'application, qui reste
  // en place sans le cadre : aucun témoin n'est possible pour lui seul.
  for (const name of names.filter((n) => n !== 'lien-javascript')) check(`sans isolation : « ${name} » s’exécute (témoin)`, open.results[name]?.includes(name), open.results[name]);
  await stop();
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
