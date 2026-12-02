// MDReader - logique de l'interface : onglets, lecture, modification, sauvegarde, thème, recherche.
//
// Règle de fidélité (v1.1) : le document n'est jamais resérialisé. La lecture est un rendu,
// la modification porte sur le texte brut, et un fichier non modifié n'est jamais réécrit.
//
// Règle de cloisonnement (v2) : le contenu d'un document ne s'affiche que dans un cadre
// <iframe sandbox="allow-same-origin allow-modals">, jamais avec allow-scripts. Rien tiré d'un
// document n'est inséré dans cette page ni analysé par elle : la bibliothèque d'affichage
// travaille DANS le cadre (voir makeViewer). Un document piégé ne s'exécute donc nulle part.
//
// Règle des jetons (v2) : la page ne connaît aucun chemin pour lire ou écrire. L'enveloppe lui
// remet un jeton par document ({ id, path }) ; le chemin ne sert qu'à l'affichage.
'use strict';

const { Editor } = toastui;

const tabbar = document.getElementById('tabbar');
const panes = document.getElementById('panes');
const welcome = document.getElementById('welcome');
const findbar = document.getElementById('findbar');
const findInput = document.getElementById('find-input');
const findCount = document.getElementById('find-count');
const modeBtn = document.getElementById('btn-mode');
const fmtbar = document.getElementById('fmtbar');

const BOM = '﻿';
const POLL_MS = 2000;

// Le cadre : l'attribut est la barrière, rien d'autre ne le remplace. Jamais « allow-scripts ».
// « allow-modals » ne sert qu'à l'impression.
const FRAME_SANDBOX = 'allow-same-origin allow-modals';
const FRAME_HTML = `<!doctype html><html lang="${LANG}"><head><meta charset="utf-8">`
  + '<link rel="stylesheet" href="vendor/toastui-editor.css">'
  + '<link rel="stylesheet" href="vendor/toastui-editor-dark.css">'
  + '<link rel="stylesheet" href="document.css"></head>'
  + '<body tabindex="-1"><pre id="front" class="frontmatter" hidden></pre>'
  + '<div id="viewer" class="viewer"></div><pre id="plain" class="plain" hidden></pre>'
  + '<div id="scratch" class="viewer" hidden></div></body></html>';

let tabs = [];
let activeId = null;
let nextId = 1;
let untitledCount = 0;

/* ============================== Thème ============================== */

function applyTheme(theme) {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  for (const t of tabs) paintTheme(t, theme);
  localStorage.setItem('mdreader-theme', theme);
}

function paintTheme(tab, theme = currentTheme()) {
  if (!tab.doc) return;
  tab.doc.documentElement.classList.toggle('dark', theme === 'dark');
  tab.viewerEl.classList.toggle('toastui-editor-dark', theme === 'dark');
}

function currentTheme() {
  return localStorage.getItem('mdreader-theme') || 'light';
}

document.getElementById('btn-theme').addEventListener('click', () => {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
});

/* ============================== Questions posées dans la page ============================== */

// Les questions sur le texte non enregistré se posent ici, pas dans une boîte de Windows : elles
// ne protègent rien d'autre que le travail de l'utilisateur. Une seule à la fois.
const modalEl = document.getElementById('modal');
const modalBox = document.getElementById('modal-box');
let modalQueue = Promise.resolve();

function modalOpen() {
  return !modalEl.hidden;
}

// buttons : [{ label, value }] ; le premier reçoit le focus ; Échap rend `cancel`.
function ask({ title, message, detail, buttons, cancel }) {
  const run = () => new Promise((resolve) => {
    const before = document.activeElement;
    modalBox.replaceChildren();
    const heading = document.createElement('h2');
    heading.textContent = title;
    const body = document.createElement('p');
    body.textContent = message;
    modalBox.append(heading, body);
    if (detail) {
      const more = document.createElement('p');
      more.className = 'modal-detail';
      more.textContent = detail;
      modalBox.append(more);
    }
    const row = document.createElement('div');
    row.className = 'modal-buttons';
    const done = (value) => {
      modalEl.hidden = true;
      modalEl.removeEventListener('keydown', onKey, true);
      modalBox.replaceChildren();
      if (before && before.isConnected) before.focus({ preventScroll: true });
      resolve(value);
    };
    const buttonEls = buttons.map((b, i) => {
      const el = document.createElement('button');
      el.textContent = b.label;
      el.className = i === 0 ? 'btn-primary' : 'btn-secondary';
      el.addEventListener('click', () => done(b.value));
      row.append(el);
      return el;
    });
    modalBox.append(row);
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done(cancel); }
      else if (e.key === 'Tab') {
        e.preventDefault();
        const at = buttonEls.indexOf(document.activeElement);
        buttonEls[(at + (e.shiftKey ? -1 : 1) + buttonEls.length) % buttonEls.length].focus();
      }
    };
    modalEl.addEventListener('keydown', onKey, true);
    modalEl.hidden = false;
    buttonEls[0].focus();
  });
  const next = modalQueue.then(run, run);
  modalQueue = next.catch(() => {});
  return next;
}

function notify(message) {
  return ask({ title: 'MDReader', message, buttons: [{ label: 'OK', value: true }], cancel: true });
}

// 0 = enregistrer, 1 = ne pas enregistrer, 2 = annuler (comme dans la version 1).
function confirmClose(name) {
  return ask({
    title: T('Modifications non enregistrées'),
    message: T('« {name} » contient des modifications non enregistrées.', { name }),
    detail: T('Voulez-vous les enregistrer avant de fermer ?'),
    buttons: [{ label: T('Enregistrer'), value: 0 }, { label: T('Ne pas enregistrer'), value: 1 }, { label: T('Annuler'), value: 2 }],
    cancel: 2
  });
}

function confirmConflict(name, exists) {
  const buttons = exists
    ? [['cancel', T('Annuler')], ['reload', T('Recharger la version du disque')], ['saveAs', T('Enregistrer sous...')], ['overwrite', T('Écraser')]]
    : [['cancel', T('Annuler')], ['saveAs', T('Enregistrer sous...')], ['overwrite', T('Recréer le fichier')]];
  return ask({
    title: exists ? T('Le fichier a changé') : T('Le fichier a disparu'),
    message: exists
      ? T('« {name} » a été modifié par un autre programme depuis son ouverture.', { name })
      : T('« {name} » a été supprimé ou déplacé depuis son ouverture.', { name }),
    detail: exists
      ? T("Recharger abandonne vos modifications. Écraser supprime celles de l'autre programme.")
      : T("Rien n'a encore été enregistré."),
    buttons: buttons.map(([value, label]) => ({ label, value })),
    cancel: 'cancel'
  });
}

/* ============================== Récents ============================== */

// La liste est tenue par l'enveloppe ; ouvrir un récent passe par elle (jeton neuf).
let recentsShown = 0;

async function renderRecents() {
  const block = document.getElementById('recents-block');
  const list = document.getElementById('recents-list');
  const turn = ++recentsShown;
  let recents = [];
  try { recents = await window.mdapi.recents(); } catch { recents = []; }
  if (turn !== recentsShown) return;
  list.replaceChildren();
  block.hidden = recents.length === 0;
  for (const p of recents) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = baseName(p);
    const dir = document.createElement('span');
    dir.className = 'recent-path';
    dir.textContent = p;
    li.append(name, dir);
    li.addEventListener('click', () => openRecent(p));
    list.appendChild(li);
  }
}

async function openRecent(p) {
  const doc = await window.mdapi.openRecent(p);
  if (doc) openDocuments([doc]);
  else notify(T("Impossible d'ouvrir « {name} ».", { name: baseName(p) }));
}

/* ============================== Texte ============================== */

// Forme de travail : sans marque d'ordre des octets, fins de ligne en LF (comme un textarea).
function normalize(raw) {
  return raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

function lineEndings(raw) {
  const crlf = (raw.match(/\r\n/g) || []).length;
  const lf = (raw.match(/\n/g) || []).length - crlf;
  const cr = (raw.match(/\r/g) || []).length - crlf;
  const max = Math.max(crlf, lf, cr);
  const eol = max === 0 || max === lf ? '\n' : max === crlf ? '\r\n' : '\r';
  return { eol, mixed: [crlf, lf, cr].filter(n => n > 0).length > 1 };
}

// Texte à écrire : la chaîne du disque telle quelle tant que rien n'a été modifié.
function contentToWrite(tab) {
  if (!isEdited(tab)) return tab.disk;
  const bom = tab.disk.startsWith(BOM) ? BOM : '';
  return bom + tab.source.value.replace(/\n/g, lineEndings(tab.disk).eol);
}

// Un en-tête n'est reconnu que s'il contient une ligne « clé: » et se referme.
function splitFrontMatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---[ \t]*(\n|$)/);
  if (!m || !/^[\w-]+[ \t]*:/m.test(m[1])) return { head: '', body: text };
  return { head: m[1], body: text.slice(m[0].length) };
}

/* ============================== Utilitaires ============================== */

function baseName(p) {
  return p ? p.split(/[\\/]/).pop() : '';
}

function samePath(a, b) {
  return !!a && !!b && a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
}

function activeTab() {
  return tabs.find(t => t.id === activeId);
}

// Du texte frappé dans le document compte comme modifié dès la première touche, avant même que
// sa traduction en Markdown soit faite (voir settle).
function isEdited(tab) {
  return tab.pending || tab.source.value !== tab.base;
}

// « Modifié » au sens de la fermeture : du texte saisi, ou un fichier disparu du disque.
function isDirty(tab) {
  return !tab.readOnly && (isEdited(tab) || tab.missing);
}

function tabTitle(tab) {
  return tab.filePath ? baseName(tab.filePath) : T('Sans titre {n}', { n: tab.untitledNo });
}

function updateWindowTitle() {
  const tab = activeTab();
  document.title = tab ? `${tabTitle(tab)}${isDirty(tab) ? ' •' : ''} - MDReader` : 'MDReader';
}

// Zone qui défile dans l'onglet : le document du cadre en lecture.
function scrollerOf(tab) {
  return tab.doc ? tab.doc.scrollingElement : null;
}

// Recalcule tout ce qui dépend de l'état d'un onglet.
function refreshState(tab) {
  const dirty = isDirty(tab);
  tab.tabEl.classList.toggle('dirty', dirty);
  tab.tabEl.querySelector('.tab-name').textContent = tabTitle(tab);

  const notes = [];
  if (tab.readOnly) notes.push(T("Lecture seule : ce fichier n'est pas encodé en UTF-8, l'enregistrer l'abîmerait."));
  if (tab.missing) notes.push(T('Ce fichier a été supprimé ou déplacé.'));
  if (tab.stale) notes.push(T("Ce fichier a changé sur le disque pendant que vous le modifiiez. À l'enregistrement, vous choisirez quelle version garder."));
  if (tab.inPlace) notes.push(T("Enregistré directement dans le fichier : ce dossier ne permet pas l'enregistrement protégé."));
  if ((tab.mode === 'edit' || isEdited(tab)) && lineEndings(tab.disk).mixed) notes.push(T('Fins de ligne mélangées : après modification, elles seront toutes alignées sur la plus fréquente.'));
  if (tab.mode === 'read' && tab.blocked) notes.push(T("Images venant d'Internet ou du réseau : bloquées par sécurité."));
  if (tab.mode === 'read' && tab.plain) notes.push(T('Mise en forme désactivée : ce document la bloquerait. Texte affiché tel quel ; pour le modifier, passez en « Texte brut ».'));
  else if (tab.mode === 'read' && !tab.readOnly && tab.viewer && !tab.model) notes.push(T('Ce document ne peut pas être modifié directement ici ; passez en « Texte brut ».'));
  if (tab.mode === 'read' && tab.refusal) notes.push(T("Une modification de structure n'a pas pu être appliquée sans risque pour le texte d'origine : elle a été annulée. Pour la faire, passez en « Texte brut »."));
  tab.noticeEl.textContent = notes.join(' ');
  tab.noticeEl.hidden = notes.length === 0;

  if (tab.id === activeId) {
    modeBtn.hidden = false;
    modeBtn.disabled = tab.readOnly;
    modeBtn.textContent = tab.mode === 'edit' ? 'Document' : T('Texte brut');
    modeBtn.title = tab.mode === 'edit' ? T('Revenir au document (Ctrl+E)') : T('Afficher et modifier le texte Markdown brut (Ctrl+E)');
    fmtbar.hidden = !(tab.mode === 'read' && tab.model);
  }
  window.mdapi.setDirtyState(tabs.some(isDirty));
  updateWindowTitle();
  if (findVisible && tab.id === activeId) scheduleFind();
}

function refreshWelcome() {
  welcome.classList.toggle('visible', tabs.length === 0);
  if (tabs.length === 0) { modeBtn.hidden = true; fmtbar.hidden = true; renderRecents(); if (findVisible) hideFind(); }
}

/* ============================== Sécurité du rendu ============================== */

// Filtre de tout ce qu'un document fait afficher. Il remplace celui, ancien, de la bibliothèque.
// Sont retirés : mise en forme libre (faux écrans), identifiants, formulaires, médias, dessins.
// C'est la seconde barrière : la première est le cadre isolé, qui tient même sans ce filtre.
const SANITIZE = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'video', 'audio',
    'source', 'track', 'picture', 'dialog', 'map', 'area'],
  FORBID_ATTR: ['style', 'id', 'name', 'background', 'poster', 'srcset']
};
// Un document ne peut pas emprunter l'habillage de l'application (faux avis, faux boutons) :
// seules restent les classes que pose le moteur d'affichage.
const DOC_CLASS = /^(lang-|language-|toastui-|task-list-item$|checked$)/;
// La bibliothèque porte aussi l'habillage de ses fenêtres et boutons : un document ne les emprunte pas.
const DOC_CLASS_DENIED = /popup|button|toolbar|context-menu|tooltip|modal|dropdown|layer|dialog/;

// Images d'un document, vues pendant le rendu en cours : { id, blocked }.
let imageContext = { id: null, blocked: false };
const IMAGE_BASE = 'https://mdimg.localhost/';

// Adresse sous laquelle une image écrite dans le document s'affiche, ou null si elle est refusée.
function imageAddress(written, id) {
  if (/^\s*data:image\//i.test(written)) return written;
  // Tout ce qui sort du dossier du document ou du poste : bloqué, et signalé à l'utilisateur.
  if (/^\s*([a-z][a-z0-9+.-]*:|[\\/])/i.test(written)) { imageContext.blocked = true; return null; }
  if (!id) return null;                      // document jamais enregistré : pas de dossier
  return `${IMAGE_BASE}${id}/${encodeURIComponent(written.trim())}`;
}

DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if (data.attrName === 'class') {
    data.attrValue = data.attrValue.split(/\s+/).filter(c => DOC_CLASS.test(c) && !DOC_CLASS_DENIED.test(c)).join(' ');
  } else if (data.attrName === 'src' && node.nodeName === 'IMG') {
    const address = imageAddress(data.attrValue, imageContext.id);
    if (address === null) data.keepAttr = false;
    else data.attrValue = address;
  }
});
const sanitize = (html) => DOMPurify.sanitize(html, SANITIZE);

// Certaines constructions figent la mise en forme des dizaines de secondes. La liste vient de
// mesures : elle réduit le risque sans le supprimer.
function tooHeavy(text) {
  if (text.length > 3e6) return true;
  // Les filets (« * * * ») ne sont pas des listes imbriquées.
  const body = text.replace(/^[ \t]*([-*])(?:[ \t]*\1){2,}[ \t]*$/gm, '');
  if (/^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))){40}/m.test(body)) return true;
  if (/^[ \t]{120,}(?:[-*+]|\d{1,9}[.)])[ \t]/m.test(body)) return true;
  if ((body.match(/<[a-z]/gi) || []).length > 5000) return true;
  // Tableaux : colonnes lues sur la ligne de séparation, cellules cumulées jusqu'à la ligne vide.
  let columns = 0;
  let cells = 0;
  for (const line of body.split('\n')) {
    if (!line.trim()) { columns = 0; continue; }
    if (line.includes('|') && line.includes('-') && /^[ \t>|:-]+$/.test(line)) {
      columns = line.split('|').filter(c => c.includes('-')).length;
    }
    cells += columns;
    if (columns > 100 || cells > 20000) return true;
  }
  return false;
}

/* ============================== Lecture et modification ============================== */

// `el` doit déjà être dans le document du cadre : la bibliothèque rattache son aperçu à `el` à la
// création, et tout ce qu'un document fait afficher est alors analysé par le cadre (sans script),
// jamais par cette page. Le contrôle : `el.ownerDocument` n'est pas `document`.
function makeViewer(el) {
  if (el.ownerDocument === document) throw new Error('lecteur refusé hors du cadre isolé');
  el.classList.toggle('toastui-editor-dark', currentTheme() === 'dark');
  return Editor.factory({
    el, viewer: true, initialValue: '', usageStatistics: false, customHTMLSanitizer: sanitize
  });
}

// Zone et lecteur neufs : rien d'un rendu précédent, ni d'un échec, ne subsiste.
function resetViewer(tab) {
  const el = tab.doc.createElement('div');
  el.className = 'viewer';
  try { tab.viewer.destroy(); } catch (err) { console.warn('Lecteur abandonné', err.message); }
  tab.viewerEl.replaceWith(el);
  tab.viewerEl = el;
  tab.viewer = makeViewer(el);
}

function render(tab) {
  if (!tab.viewer) return;                   // le cadre n'est pas encore chargé : il rendra à son chargement
  settle(tab);                               // ce qui vient d'être frappé passe d'abord dans le texte
  const text = tab.source.value;
  if (tab.rendered === text) return;
  unwatch(tab);
  tab.model = null;
  tab.refusal = false;
  const { head, body } = splitFrontMatter(text);
  tab.frontEl.textContent = head;
  tab.frontEl.hidden = !head;
  let plain = tooHeavy(body);
  imageContext = { id: tab.docId, blocked: false };
  if (!plain) {
    try { tab.viewer.setMarkdown(body); }
    catch (err) { console.warn('Mise en forme impossible', err.message); plain = true; }
  }
  if (plain) resetViewer(tab);
  tab.plain = plain;
  tab.plainEl.textContent = plain ? body : '';
  tab.plainEl.hidden = !plain;
  tab.viewerEl.hidden = plain;
  tab.blocked = !plain && imageContext.blocked;
  // La vraie destination d'un lien se lit au survol.
  for (const a of tab.viewerEl.querySelectorAll('a[href]')) {
    for (const inner of a.querySelectorAll('[title]')) inner.removeAttribute('title');
    a.title = a.getAttribute('href');
  }
  tab.rendered = text;
  armEditing(tab, text, body);
}

/* ============================== Modification directe du document ============================== */
//
// Le document affiché est modifiable comme dans un traitement de texte. Le texte Markdown reste la
// vérité : chaque modification est traduite par blocks.js, qui ne réécrit que le passage touché et
// laisse le reste du fichier tel quel (règle de fidélité).

// Pose l'édition sur le rendu qui vient d'être fait. Sans modèle des blocs, le document reste en lecture.
function armEditing(tab, text, body) {
  tab.model = null;
  tab.pending = false;
  const container = tab.viewerEl.querySelector('.toastui-editor-contents');
  if (tab.plain || tab.readOnly || !container) return;
  let model = null;
  try { model = Blocks.build(tab.viewer, container, body); } catch (err) { console.warn('Modèle des blocs impossible', err.message); }
  if (!model) { container.removeAttribute('contenteditable'); return; }
  tab.model = model;
  tab.prefix = text.slice(0, text.length - body.length);
  watch(tab);
}

function watch(tab) {
  unwatch(tab);
  if (!tab.model || !tab.win) return;
  tab.observer = new tab.win.MutationObserver(() => markPending(tab));
  tab.observer.observe(tab.model.container, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'href', 'src']
  });
}

function unwatch(tab) {
  if (tab.observer) { tab.observer.disconnect(); tab.observer = null; }
}

// Dès la première touche : le document compte comme modifié, rien ne peut le recharger ni le refaire.
function markPending(tab) {
  if (tab.settling || !tab.model) return;
  tab.pending = true;
  tab.version++;
  clearTimeout(tab.settleTimer);
  if (!tab.composing) tab.settleTimer = setTimeout(() => settle(tab), 400);
  refreshState(tab);
}

// Jetons d'un texte une fois rendu, pour vérifier qu'il redonne ce que l'utilisateur voit.
function verifierFor(tab) {
  return (src) => {
    try {
      if (!tab.scratch) { tab.scratchEl = tab.doc.getElementById('scratch'); tab.scratch = makeViewer(tab.scratchEl); }
      imageContext = { id: tab.docId, blocked: false };
      tab.scratch.setMarkdown(src);
      const root = tab.scratchEl.querySelector('.toastui-editor-contents');
      const kids = root ? [...root.children] : [];
      return kids.length === 1 ? Blocks.tokens(kids[0]) : null;
    } catch { return null; }
  };
}

// Un document entier une fois rendu.
function shownFor(tab) {
  const one = verifierFor(tab);
  return (src) => {
    one(src);
    const root = tab.scratchEl && tab.scratchEl.querySelector('.toastui-editor-contents');
    return root;
  };
}

// Place du curseur : rang du bloc et position dans son texte.
function saveCaret(tab) {
  if (!tab.model) return null;
  const selection = tab.win.getSelection();
  if (!selection.rangeCount || !tab.model.container.contains(selection.anchorNode)) return null;
  const blocks = [...tab.model.container.children];
  const at = blocks.findIndex((b) => b.contains(selection.anchorNode));
  if (at < 0) return null;
  const range = tab.doc.createRange();
  range.selectNodeContents(blocks[at]);
  range.setEnd(selection.anchorNode, selection.anchorOffset);
  return { at, offset: range.toString().length };
}

function restoreCaret(tab, caret) {
  if (!tab.model || !caret) return;
  const blocks = tab.model.container.children;
  const block = blocks[Math.min(caret.at, blocks.length - 1)];
  if (!block) return;
  const walker = tab.doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let left = caret.offset;
  let node = walker.nextNode();
  let last = null;
  while (node && left > node.data.length) { left -= node.data.length; last = node; node = walker.nextNode(); }
  const selection = tab.win.getSelection();
  tab.model.container.focus({ preventScroll: true });
  if (node) selection.collapse(node, left);
  else if (last) selection.collapse(last, last.data.length);
  else selection.collapse(block, 0);
}

// Redessine depuis le texte, sans bouger la vue ni le curseur.
function redraw(tab, caret) {
  const y = tab.win ? tab.win.scrollY : 0;
  tab.rendered = null;
  render(tab);
  if (tab.win) tab.win.scrollTo(0, y);
  restoreCaret(tab, caret);
}

// Annuler (-1) et rétablir (+1) dans le document : on passe d'un texte écrit à un autre.
function travel(tab, way) {
  if (!settle(tab) || !tab.model) return;
  const [from, to] = way < 0 ? [tab.past, tab.future] : [tab.future, tab.past];
  const entry = from.pop();
  if (!entry) return;
  to.push({ text: tab.source.value, caret: saveCaret(tab) });
  tab.source.value = entry.text;
  tab.version++;
  redraw(tab, entry.caret);
  refreshState(tab);
}

// Une modification refusée : le document est refait depuis le texte, tel qu'avant le geste.
function revert(tab) {
  tab.pending = false;
  tab.model = null;
  tab.rendered = null;
  tab.refusal = true;
  const caret = tab.before;
  setTimeout(() => {
    if (!tabs.includes(tab)) return;
    redraw(tab, caret);
    tab.refusal = true;
    refreshState(tab);
  }, 0);
}

// Porte unique : traduit ce qui a été frappé en texte Markdown. Appelée avant tout enregistrement,
// fermeture, impression, changement de mode, et à chaque pause de frappe.
function settle(tab) {
  clearTimeout(tab.settleTimer);
  if (!tab.pending || tab.composing || !tab.model) return true;
  let written = true;
  tab.settling = true;
  unwatch(tab);
  try {
    const result = Blocks.commit(tab.model, verifierFor(tab), shownFor(tab));
    if (result.refused) { written = false; revert(tab); }
    else {
      const text = tab.prefix + result.text;
      if (text !== tab.source.value) {
        tab.past.push({ text: tab.source.value, caret: tab.before });
        if (tab.past.length > 200) tab.past.shift();
        tab.future = [];
      }
      tab.pending = false;
      tab.refusal = false;
      tab.source.value = text;
      tab.rendered = text;
    }
  } catch (err) {
    // Rien de sûr à écrire : on revient au texte d'avant plutôt que de risquer de l'abîmer.
    console.warn('Traduction impossible', err.message);
    written = false;
    revert(tab);
  } finally {
    tab.settling = false;
    watch(tab);
  }
  tab.version++;
  refreshState(tab);
  return written;
}

// La dernière frappe n'a pas pu être écrite : on le dit avant d'enregistrer ou de fermer.
const refusedNotice = () => notify(T('La dernière modification n’a pas pu être écrite sans risque : elle a été annulée. Vérifiez le document.'));

function setMode(tab, mode) {
  if (tab.readOnly) mode = 'read';
  settle(tab);
  tab.mode = mode;
  tab.paneEl.classList.toggle('editing', mode === 'edit');
  if (mode === 'read') render(tab);
  refreshState(tab);
  focusTab(tab);
}

function focusTab(tab) {
  setTimeout(() => {
    if (tab.id !== activeId) return;
    if (tab.mode === 'edit') tab.source.focus({ preventScroll: true });
    else if (tab.model) tab.model.container.focus({ preventScroll: true });
    else if (tab.win) tab.win.focus();
  }, 0);
}

function toggleMode() {
  const tab = activeTab();
  if (tab && !tab.readOnly) setMode(tab, tab.mode === 'edit' ? 'read' : 'edit');
}

modeBtn.addEventListener('click', toggleMode);

// Remplace le contenu d'un onglet par la version du disque, en gardant la position.
function loadDisk(tab, file) {
  const scroller = scrollerOf(tab);
  const scrollTop = scroller ? scroller.scrollTop : 0;
  const source = tab.source;
  const sourceScroll = source.scrollTop;
  const caret = source.selectionStart;
  tab.disk = file.content;
  tab.base = normalize(file.content);
  tab.readOnly = !file.utf8;
  tab.missing = false;
  tab.stale = false;
  tab.pending = false;                       // le texte du disque remplace tout, y compris ce qui était frappé
  tab.past = [];
  tab.future = [];
  clearTimeout(tab.settleTimer);
  source.value = tab.base;
  source.setSelectionRange(caret, caret);
  source.scrollTop = sourceScroll;
  tab.version++;
  if (tab.readOnly) { tab.mode = 'read'; tab.paneEl.classList.remove('editing'); }
  if (tab.mode === 'read') render(tab);
  if (scroller) scroller.scrollTop = scrollTop;
  refreshState(tab);
}

// Une adresse de lien saisie ne peut pas être un script ni un fichier du poste.
const UNSAFE_LINK = /^\s*(javascript|data|vbscript|file|blob):/i;

function askText({ title, message, value = '' }) {
  const run = () => new Promise((resolve) => {
    const before = document.activeElement;
    modalBox.replaceChildren();
    const heading = document.createElement('h2');
    heading.textContent = title;
    const body = document.createElement('p');
    body.textContent = message;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'modal-input';
    input.value = value;
    const row = document.createElement('div');
    row.className = 'modal-buttons';
    const ok = document.createElement('button');
    ok.textContent = 'OK';
    ok.className = 'btn-primary';
    const cancel = document.createElement('button');
    cancel.textContent = T('Annuler');
    cancel.className = 'btn-secondary';
    row.append(ok, cancel);
    modalBox.append(heading, body, input, row);
    const done = (result) => {
      modalEl.hidden = true;
      modalEl.removeEventListener('keydown', onKey, true);
      modalBox.replaceChildren();
      if (before && before.isConnected) before.focus({ preventScroll: true });
      resolve(result);
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      else if (e.key === 'Enter') { e.preventDefault(); done(input.value); }
    };
    ok.addEventListener('click', () => done(input.value));
    cancel.addEventListener('click', () => done(null));
    modalEl.addEventListener('keydown', onKey, true);
    modalEl.hidden = false;
    input.focus();
    input.select();
  });
  const next = modalQueue.then(run, run);
  modalQueue = next.catch(() => {});
  return next;
}

function selectedElement(tab) {
  const node = tab.win.getSelection().anchorNode;
  return node && (node.nodeType === 1 ? node : node.parentElement);
}

// Le bloc de premier niveau qui contient le curseur.
function topBlock(tab) {
  let el = selectedElement(tab);
  const root = tab.model.container;
  while (el && el.parentElement !== root) el = el.parentElement;
  return el;
}

function placeCaret(tab, el, atEnd = false) {
  const range = tab.doc.createRange();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  const sel = tab.win.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function emptyCell(tab, tag) {
  const cell = tab.doc.createElement(tag);
  cell.append(tab.doc.createElement('br'));
  return cell;
}

function addRow(tab, row) {
  const fresh = tab.doc.createElement('tr');
  for (let i = 0; i < row.children.length; i++) fresh.append(emptyCell(tab, 'td'));
  const section = row.parentElement.localName === 'thead' ? (row.closest('table').tBodies[0] || row.closest('table').appendChild(tab.doc.createElement('tbody'))) : row.parentElement;
  if (row.parentElement.localName === 'thead') section.prepend(fresh); else row.after(fresh);
  return fresh;
}

function moveCell(tab, cell, delta) {
  const table = cell.closest('table');
  const cells = [...table.querySelectorAll('th,td')];
  let next = cells[cells.indexOf(cell) + delta];
  if (!next && delta > 0) next = addRow(tab, cell.closest('tr')).firstElementChild;
  if (next) placeCaret(tab, next, true);
}

async function editLink(tab) {
  const sel = tab.win.getSelection();
  if (!sel.rangeCount) return;
  const saved = sel.getRangeAt(0).cloneRange();
  const existing = selectedElement(tab) && selectedElement(tab).closest('a');
  const url = await askText({ title: T('Lien'), message: T('Adresse du lien (laissez vide pour retirer le lien) :'), value: existing ? existing.getAttribute('href') || '' : '' });
  if (url === null || !tabs.includes(tab) || !tab.model) return;
  tab.win.focus();
  sel.removeAllRanges();
  sel.addRange(saved);
  const address = url.trim();
  if (address === '') tab.doc.execCommand('unlink');
  else if (UNSAFE_LINK.test(address)) await notify(T('Adresse refusée : un lien ne peut pas lancer un programme ni ouvrir un fichier du poste.'));
  else if (sel.isCollapsed && !existing) {
    const a = tab.doc.createElement('a');
    a.setAttribute('href', address);
    a.textContent = address;
    tab.doc.execCommand('insertHTML', false, a.outerHTML);
  } else if (existing) existing.setAttribute('href', address);
  else tab.doc.execCommand('createLink', false, address);
}

function insertAfterBlock(tab, el) {
  const block = topBlock(tab);
  if (block) block.after(el); else tab.model.container.append(el);
}

function runCommand(tab, cmd) {
  const exec = (name, value) => tab.doc.execCommand(name, false, value);
  tab.win.focus();
  const cell = selectedElement(tab) && selectedElement(tab).closest('td,th');
  if (['h1', 'h2', 'h3', 'p'].includes(cmd)) exec('formatBlock', cmd);
  else if (cmd === 'quote') exec('formatBlock', 'blockquote');
  else if (cmd === 'pre') exec('formatBlock', 'pre');
  else if (cmd === 'bold') exec('bold');
  else if (cmd === 'italic') exec('italic');
  else if (cmd === 'strike') exec('strikeThrough');
  else if (cmd === 'ul') exec('insertUnorderedList');
  else if (cmd === 'ol') exec('insertOrderedList');
  else if (cmd === 'link') editLink(tab);
  else if (cmd === 'code') {
    const text = tab.win.getSelection().toString();
    if (text) { const code = tab.doc.createElement('code'); code.textContent = text; exec('insertHTML', code.outerHTML); }
  } else if (cmd === 'hr') {
    insertAfterBlock(tab, tab.doc.createElement('hr'));
  } else if (cmd === 'table') {
    const table = tab.doc.createElement('table');
    const head = table.createTHead().insertRow();
    for (let i = 0; i < 3; i++) head.append(emptyCell(tab, 'th'));
    const body = table.createTBody();
    for (let r = 0; r < 2; r++) { const row = body.insertRow(); for (let i = 0; i < 3; i++) row.append(emptyCell(tab, 'td')); }
    insertAfterBlock(tab, table);
    placeCaret(tab, head.firstElementChild);
  } else if (cell && cmd === 'row+') {
    placeCaret(tab, addRow(tab, cell.closest('tr')).children[cell.cellIndex] || cell, true);
  } else if (cell && cmd === 'row-') {
    const row = cell.closest('tr');
    if (row.parentElement.localName !== 'thead') { const next = row.nextElementSibling || row.previousElementSibling; row.remove(); if (next) placeCaret(tab, next.firstElementChild, true); }
  } else if (cell && cmd === 'col+') {
    const at = cell.cellIndex;
    for (const row of cell.closest('table').rows) row.children[at].after(emptyCell(tab, row.children[at].localName));
    placeCaret(tab, cell.nextElementSibling, true);
  } else if (cell && cmd === 'col-') {
    const at = cell.cellIndex;
    const table = cell.closest('table');
    if (cell.parentElement.children.length > 1) {
      const target = cell.nextElementSibling || cell.previousElementSibling;
      for (const row of table.rows) row.children[at].remove();
      placeCaret(tab, target, true);
    }
  }
}

fmtbar.addEventListener('mousedown', (e) => e.preventDefault());    // garde le curseur dans le document
fmtbar.addEventListener('click', (e) => {
  const button = e.target.closest('button[data-cmd]');
  const tab = activeTab();
  if (!button || !tab || !tab.model || tab.mode !== 'read') return;
  runCommand(tab, button.dataset.cmd);
});

function pasteInto(tab, data) {
  if (!data) return;
  const images = imageFiles(data);
  const text = data.getData('text/plain');
  if (images.length && !text) { insertImageDoc(tab, images[0]); return; }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((line, i) => {
    if (i) tab.doc.execCommand('insertParagraph');
    if (line) tab.doc.execCommand('insertText', false, line);
  });
}

// Les écouteurs posés sur le document du cadre. Ils lisent des événements et des positions ; rien de ce
// que le document contient ne s'exécute.
// Tab et Maj+Tab dans une liste : l'élément descend sous le précédent, ou remonte d'un niveau.
function nestItem(tab, li, up) {
  settle(tab);
  if (!tab.model || !li.isConnected) return;
  const list = li.parentElement;
  const selection = tab.win.getSelection();
  const at = selection.rangeCount ? [selection.anchorNode, selection.anchorOffset] : null;
  if (up) {
    const holder = list.parentElement.closest('li');
    if (!holder) return;
    const after = [];
    for (let n = li.nextElementSibling; n; n = n.nextElementSibling) after.push(n);
    if (after.length) {
      const rest = list.cloneNode(false);
      rest.append(...after);
      li.append(rest);
    }
    holder.after(li);
    if (!list.querySelector(':scope > li')) list.remove();
  } else {
    const previous = li.previousElementSibling;
    if (!previous) return;
    let sub = previous.lastElementChild;
    if (!sub || sub.localName !== list.localName) {
      sub = tab.doc.createElement(list.localName);
      previous.append(sub);
    }
    sub.append(li);
  }
  if (at && at[0].isConnected) selection.collapse(at[0], at[1]);
}

function wireEditing(tab, doc) {
  doc.execCommand('defaultParagraphSeparator', false, 'p');
  doc.addEventListener('beforeinput', (e) => {
    if (!tab.model) return;
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { e.preventDefault(); travel(tab, e.inputType === 'historyUndo' ? -1 : 1); return; }
    // Chaque geste qui change la structure est traduit à part : un refus n'emporte pas la frappe d'avant.
    const selection = tab.win.getSelection();
    const boundary = e.inputType !== tab.lastInput && /^(delete|insertParagraph|insertLineBreak|insert(Un)?[Oo]rderedList|insertFrom|format)/.test(e.inputType);
    if (tab.pending && !e.isComposing && (boundary || !selection.isCollapsed)) {
      settle(tab);
      if (!tab.model) { e.preventDefault(); return; }
    }
    tab.lastInput = e.inputType;
    if (!tab.pending) tab.before = saveCaret(tab);
    if (/^insertFrom(Paste|Drop|Yank)/.test(e.inputType)) { e.preventDefault(); pasteInto(tab, e.dataTransfer); return; }
    markPending(tab);
  });
  doc.addEventListener('input', () => markPending(tab));
  doc.addEventListener('compositionstart', () => { tab.composing = true; });
  doc.addEventListener('compositionend', () => { tab.composing = false; markPending(tab); });
  doc.addEventListener('drop', (e) => {
    const images = imageFiles(e.dataTransfer);
    if (tab.model && images.length) insertImageDoc(tab, images[0]);
  });
  doc.addEventListener('keydown', (e) => {
    if (!tab.model || tab.mode !== 'read' || modalOpen()) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); editLink(tab); return; }
    if (ctrl && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase())) { e.preventDefault(); travel(tab, e.key.toLowerCase() === 'y' || e.shiftKey ? 1 : -1); return; }
    if (e.key !== 'Tab' || ctrl || e.altKey) return;
    const el = selectedElement(tab);
    const cell = el && el.closest('td,th');
    if (cell) { e.preventDefault(); moveCell(tab, cell, e.shiftKey ? -1 : 1); }
    else if (el && el.closest('li')) { e.preventDefault(); nestItem(tab, el.closest('li'), e.shiftKey); }
  });
  // Un clic sous le texte place le curseur à la fin du document.
  doc.documentElement.addEventListener('mousedown', (e) => {
    if (tab.model && (e.target === doc.documentElement || e.target === doc.body)) {
      e.preventDefault();
      tab.model.container.focus({ preventScroll: true });
      placeCaret(tab, tab.model.container, true);
    }
  });
}

/* ============================== Images ============================== */

// Range l'image à côté du document. Rend { md, src } : l'adresse à écrire dans le texte, et celle sous
// laquelle elle s'affiche ; ou null si elle est refusée.
async function storeImage(tab, blob) {
  if (tab.docId) {
    const buf = await blob.arrayBuffer();
    const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const res = await window.mdapi.saveImage(tab.docId, buf, ext);
    if (res.ok) {
      const md = res.relPath.split('/')
        .map(s => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29'))
        .join('/');
      return { md, src: `${IMAGE_BASE}${tab.docId}/${encodeURIComponent(res.relPath)}` };
    }
    if (res.error && !/introuvable|not found/i.test(res.error)) {
      await notify(T('Image non ajoutée : {error}', { error: res.error }));
      return null;
    }
  }
  // Document jamais enregistré : image incorporée directement dans le texte
  const data = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
  return { md: data, src: data };
}

// Dans le document : l'image s'insère à l'endroit du curseur.
async function insertImageDoc(tab, blob) {
  const stored = await storeImage(tab, blob);
  if (!stored || !tabs.includes(tab) || !tab.model) return;
  tab.model.container.focus({ preventScroll: true });
  const img = tab.doc.createElement('img');
  img.setAttribute('src', stored.src);
  img.setAttribute('alt', '');
  tab.doc.execCommand('insertHTML', false, img.outerHTML);
}

async function insertImage(tab, blob) {
  const source = tab.source;
  const stored = await storeImage(tab, blob);
  if (!stored) return;
  const url = stored.md;
  if (!tabs.includes(tab)) return;
  const text = `![](${url})`;
  if (document.activeElement === source) {
    document.execCommand('insertText', false, text);      // garde Ctrl+Z
  } else {
    source.setRangeText(text, source.selectionStart, source.selectionEnd, 'end');
    source.dispatchEvent(new Event('input'));
  }
}

function imageFiles(data) {
  return [...(data ? data.files : [])].filter(f => f.type.startsWith('image/'));
}

// Un fichier lâché sur la fenêtre ne doit jamais la faire naviguer ni remplacer l'application.
function guardDrops(doc, allowText) {
  const guard = (e) => {
    if (allowText && e.target.classList && e.target.classList.contains('source') && e.type === 'dragover') return;
    e.preventDefault();
  };
  doc.addEventListener('dragover', guard);
  doc.addEventListener('drop', guard);
}

/* ============================== Onglets ============================== */

// `doc` : { id, path } remis par l'enveloppe, ou null pour un document neuf. `file` : { content, utf8 }.
function createTab(doc, file) {
  const id = nextId++;
  const filePath = doc ? doc.path : null;

  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.setAttribute('role', 'tab');
  const dot = document.createElement('span');
  dot.className = 'tab-dot';
  const nameEl = document.createElement('span');
  nameEl.className = 'tab-name';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'tab-close';
  closeBtn.textContent = '✕';
  closeBtn.title = T('Fermer (Ctrl+W)');
  tabEl.append(dot, nameEl, closeBtn);
  tabbar.appendChild(tabEl);

  const paneEl = document.createElement('div');
  paneEl.className = 'pane';
  const noticeEl = document.createElement('div');
  noticeEl.className = 'notice';
  // Le cadre est créé avec son attribut d'isolation AVANT d'être rattaché ou chargé, et ne
  // bouge plus ensuite (le déplacer le recharge).
  const frame = document.createElement('iframe');
  frame.className = 'docframe';
  frame.setAttribute('sandbox', FRAME_SANDBOX);
  frame.title = 'Document';
  const source = document.createElement('textarea');
  source.className = 'source';
  source.spellcheck = false;
  source.placeholder = T('Commencez à écrire...');
  const editorEl = document.createElement('div');
  editorEl.className = 'editor';
  const mirrorEl = document.createElement('div');
  mirrorEl.className = 'mirror';
  mirrorEl.setAttribute('aria-hidden', 'true');
  editorEl.append(source, mirrorEl);
  source.addEventListener('scroll', () => { mirrorEl.scrollTop = source.scrollTop; });
  paneEl.append(noticeEl, frame, editorEl);
  panes.appendChild(paneEl);

  const disk = file.content;
  source.value = normalize(disk);

  const tab = {
    id, filePath,
    docId: doc ? doc.id : null,  // jeton de l'enveloppe ; null tant que le document n'est pas enregistré
    disk,                       // chaîne exacte lue ou écrite sur le disque
    base: normalize(disk),      // même texte, en forme de travail
    readOnly: !file.utf8,
    missing: false, stale: false, inPlace: false,
    mode: 'read', rendered: null, plain: false, blocked: false,
    model: null, prefix: '', pending: false, composing: false, settling: false, refusal: false,
    settleTimer: null, observer: null, scratch: null, scratchEl: null, past: [], future: [], before: null,
    version: 0, saving: 0, queue: Promise.resolve(), closing: false,
    tabEl, paneEl, noticeEl, frame, source, mirrorEl,
    doc: null, win: null, frontEl: null, viewerEl: null, plainEl: null, viewer: null,
    untitledNo: filePath ? 0 : ++untitledCount
  };

  frame.addEventListener('load', () => frameLoaded(tab), { once: true });
  frame.srcdoc = FRAME_HTML;

  source.addEventListener('input', () => { tab.past = []; tab.future = []; tab.version++; refreshState(tab); });
  source.addEventListener('paste', (e) => {
    const images = imageFiles(e.clipboardData);
    // Un collage depuis Word ou Excel porte aussi du texte : on le laisse passer.
    if (!images.length || e.clipboardData.types.includes('text/plain')) return;
    e.preventDefault();
    insertImage(tab, images[0]);
  });
  source.addEventListener('drop', (e) => {
    const images = imageFiles(e.dataTransfer);
    if (images.length) { e.preventDefault(); insertImage(tab, images[0]); }
    else if (e.dataTransfer && e.dataTransfer.files.length) e.preventDefault();
  });

  tabEl.addEventListener('mousedown', (e) => {
    if (e.target !== closeBtn) activateTab(id);
  });
  tabEl.addEventListener('auxclick', (e) => {
    if (e.button === 1) closeTab(id);
  });
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(id);
  });

  tabs.push(tab);
  activateTab(id);
  setMode(tab, 'read');
  refreshWelcome();
  return tab;
}

// Le cadre est chargé : on y pose ce qui doit y vivre. Rien de ce qu'il contiendra plus tard
// ne peut appeler cette page ; c'est elle qui écoute ce qui s'y passe, d'un seul côté.
function frameLoaded(tab) {
  if (!tabs.includes(tab)) return;
  const doc = tab.frame.contentDocument;
  tab.doc = doc;
  tab.win = tab.frame.contentWindow;
  tab.frontEl = doc.getElementById('front');
  tab.viewerEl = doc.getElementById('viewer');
  tab.plainEl = doc.getElementById('plain');

  // Sans modification possible (texte non UTF-8, trop lourd), un clic ne coche pas les cases :
  // rien ne serait enregistré.
  doc.body.addEventListener('mousedown', (e) => {
    if (!tab.model && e.target.closest('.task-list-item')) e.stopPropagation();
  }, true);
  // Un lien n'est jamais suivi par le cadre : l'enveloppe décide, et demande confirmation.
  // Dans un document modifiable, un simple clic place le curseur ; Ctrl+clic suit le lien.
  const followLink = (e) => {
    const link = e.target.closest && e.target.closest('a');
    if (!link) return;
    e.preventDefault();
    const href = link.getAttribute('href');
    if (!href || e.button > 1) return;
    if (!tab.model || e.ctrlKey || e.metaKey || e.button === 1) window.mdapi.openLink(tab.docId, href);
  };
  doc.addEventListener('click', followLink);
  doc.addEventListener('auxclick', followLink);
  doc.addEventListener('keydown', onKeyDown);
  guardDrops(doc, false);
  wireEditing(tab, doc);

  tab.viewer = makeViewer(tab.viewerEl);
  paintTheme(tab);
  tab.rendered = null;
  if (tab.mode === 'read') render(tab);
  refreshState(tab);
  if (tab.id === activeId) focusTab(tab);
}

async function newDocument() {
  return createTab(null, { content: '', utf8: true });
}

function activateTab(id) {
  activeId = id;
  for (const t of tabs) {
    const active = t.id === id;
    t.tabEl.classList.toggle('active', active);
    t.paneEl.classList.toggle('active', active);
  }
  const tab = activeTab();
  if (tab) { refreshState(tab); focusTab(tab); }
}

async function closeTab(id) {
  const tab = tabs.find(t => t.id === id);
  if (!tab) return true;
  if (tab.closing) return false;
  tab.closing = true;
  try {
    await tab.queue;                         // un enregistrement en cours se termine d'abord
    if (!settle(tab)) { await refusedNotice(); return false; }
    if (isDirty(tab)) {
      const choice = await confirmClose(tabTitle(tab));
      if (choice === 2) return false;                          // annuler
      if (choice === 0 && !(await saveTab(tab))) return false; // enregistrer
    }
  } finally {
    tab.closing = false;
  }

  try { if (tab.viewer) tab.viewer.destroy(); } catch { /* le cadre part avec l'onglet */ }
  tab.tabEl.remove();
  tab.paneEl.remove();
  tabs = tabs.filter(t => t !== tab);
  if (tab.docId) window.mdapi.closeDocument(tab.docId);

  if (activeId === id) {
    const next = tabs[tabs.length - 1];
    if (next) activateTab(next.id);
    else { activeId = null; updateWindowTitle(); }
  }
  window.mdapi.setDirtyState(tabs.some(isDirty));
  refreshWelcome();
  return true;
}

/* ============================== Fichiers ============================== */

// Les documents reçus se traitent l'un après l'autre : deux annonces rapprochées ne doivent
// pas ouvrir deux fois le même.
let openQueue = Promise.resolve();

function openDocuments(docs) {
  const run = async () => {
    for (const doc of docs) {
      let already = tabs.find(t => samePath(t.filePath, doc.path));
      if (already) { window.mdapi.closeDocument(doc.id); activateTab(already.id); continue; }
      const res = await window.mdapi.readFile(doc.id);
      if (!res.ok) {
        window.mdapi.closeDocument(doc.id);
        await notify(T("Impossible d'ouvrir « {name} » : {error}", { name: baseName(doc.path), error: res.error }));
        continue;
      }
      already = tabs.find(t => samePath(t.filePath, doc.path));
      if (already) { window.mdapi.closeDocument(doc.id); activateTab(already.id); continue; }
      createTab(doc, res);
    }
  };
  openQueue = openQueue.then(run, run);
  return openQueue;
}

// Les enregistrements d'un même onglet se suivent. Rend vrai seulement si, à la fin,
// il ne reste rien de non enregistré (sinon la fermeture doit s'arrêter).
function saveTab(tab, forceDialog) {
  if (!tab) return Promise.resolve(false);
  const run = async () => {
    tab.saving++;
    try { return await writeTab(tab, forceDialog); }
    finally { tab.saving--; tab.version++; }
  };
  tab.queue = tab.queue.then(run, run);
  return tab.queue;
}

async function writeTab(tab, forceDialog) {
  if (tab.readOnly) return false;
  if (!settle(tab)) { await refusedNotice(); return false; }
  // Rien à écrire : un fichier non modifié n'est jamais réécrit.
  if (!forceDialog && tab.docId && !isDirty(tab)) return true;

  let target = tab.docId ? { id: tab.docId, path: tab.filePath } : null;
  let fresh = null;                          // jeton neuf d'« Enregistrer sous », pas encore adopté
  let askPath = forceDialog || !target;
  let seen = null;                           // version du disque vue au dernier conflit
  const release = () => { if (fresh) { window.mdapi.closeDocument(fresh.id); fresh = null; } };

  try {
    for (;;) {
      if (askPath) {
        release();
        const suggested = tab.filePath ? baseName(tab.filePath) : `${tabTitle(tab)}.md`;
        const chosen = await window.mdapi.saveAsDialog(suggested);
        if (!chosen) return false;
        fresh = chosen;
        target = chosen;
        askPath = false;
        seen = null;
      }
      if (!settle(tab)) { await refusedNotice(); return false; } // une frappe a pu arriver pendant la boîte de dialogue
      const content = contentToWrite(tab);
      // Sur son propre fichier, on n'écrit que si le disque est tel qu'on l'a vu.
      // Vers un autre chemin, la boîte « Enregistrer sous » a déjà demandé confirmation.
      const check = samePath(target.path, tab.filePath) ? (seen ?? { content: tab.disk }) : undefined;
      const res = await window.mdapi.saveFile(target.id, content, check);

      if (res.ok) {
        if (!tabs.includes(tab)) return true;   // onglet fermé entre-temps : le jeton neuf est rendu plus bas
        const old = tab.docId;
        tab.filePath = target.path;
        tab.disk = content;
        tab.base = normalize(content);
        tab.missing = false;
        tab.stale = false;
        tab.inPlace = !!res.inPlace;
        if (fresh) {                         // l'onglet adopte le jeton neuf et rend l'ancien
          tab.docId = fresh.id;
          fresh = null;
          if (old) window.mdapi.closeDocument(old);
          settle(tab);
          tab.rendered = null;               // les images portent l'ancien jeton : rendu à refaire
          if (tab.mode === 'read') render(tab);
        }
        refreshState(tab);
        return !isDirty(tab);                // faux si une frappe est arrivée entre-temps
      }
      if (!res.conflict) {
        await notify(T("Échec de l'enregistrement : {error}", { error: res.error }));
        return false;
      }
      const choice = await confirmConflict(tabTitle(tab), res.disk.exists);
      if (choice === 'reload') { loadDisk(tab, res.disk); return false; }
      if (choice === 'saveAs') { askPath = true; continue; }
      // Si le disque change encore avant l'écriture, la question sera reposée.
      if (choice === 'overwrite') { seen = { stamp: res.disk.stamp }; continue; }
      return false;                          // annuler
    }
  } finally {
    release();
  }
}

async function openViaDialog() {
  const docs = await window.mdapi.openDialog();
  if (docs.length) openDocuments(docs);
}

/* ============================== Veille du disque ============================== */

let checking = false;

async function checkDisk() {
  if (checking) return;
  checking = true;
  try {
    for (const tab of [...tabs]) {
      if (!tab.docId || tab.saving || tab.pending) continue;   // un texte en cours de frappe n'est jamais rechargé
      const version = tab.version;
      const docId = tab.docId;
      const res = await window.mdapi.readFile(docId);
      // L'onglet a bougé pendant la lecture : on repassera au tour suivant.
      if (!tabs.includes(tab) || tab.saving || tab.pending || tab.version !== version || tab.docId !== docId) continue;
      if (!res.ok) {
        if (res.code === 'ENOENT' && !tab.missing) { tab.missing = true; refreshState(tab); }
        continue;                            // fichier occupé ou réseau coupé : on ne touche à rien
      }
      if (res.content === tab.disk) {
        if (tab.missing || tab.stale) { tab.missing = false; tab.stale = false; refreshState(tab); }
      } else if (!isEdited(tab)) {
        loadDisk(tab, res);
      } else if (!tab.stale || tab.missing) {
        tab.stale = true;
        tab.missing = false;
        refreshState(tab);
      }
    }
  } finally {
    checking = false;
  }
}

setInterval(checkDisk, POLL_MS);
window.addEventListener('focus', checkDisk);

/* ============================== Impression ============================== */

// On imprime le cadre seul : ses styles d'impression sont dans document.css.
async function printTab() {
  const tab = activeTab();
  if (!tab) return;
  setMode(tab, 'read');
  if (!tab.win) return;
  await Promise.all([...tab.doc.querySelectorAll('img')].map(img => img.decode().catch(() => {})));
  tab.win.focus();
  tab.win.print();
}

/* ============================== Recherche ============================== */

// Faite dans la page et limitée au document : la recherche intégrée d'Electron comptait
// aussi la case de saisie et les onglets, et prenait le clavier à cette case.
// En lecture, les occurrences sont dans le cadre (son document, ses surlignages) ; en
// modification, dans le double transparent posé sur la zone de saisie (document de la page).
const BLOCKS = 'p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,div';
const MAX_MATCHES = 10000;                   // au-delà, surligner fige un gros document

let findVisible = false;
let found = [];                              // occurrences (Range) dans l'onglet actif
let foundWin = window;                       // fenêtre qui porte les surlignages en cours
let current = -1;
let findKey = '';
let findPending = false;

function clearHighlights() {
  for (const win of [window, ...tabs.map(t => t.win).filter(Boolean)]) {
    win.CSS.highlights.delete('find');
    win.CSS.highlights.delete('find-current');
  }
}

// Occurrences sous un élément, y compris à cheval sur du gras ou un lien, jamais sur deux blocs.
function textRanges(root, query) {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const nodes = [];
  let text = '';
  let block = null;
  for (let node; (node = walker.nextNode());) {
    if (node.nodeType !== Node.TEXT_NODE) {
      if (node.nodeName === 'BR') text += '\n';
      continue;
    }
    const parent = node.parentElement.closest(BLOCKS);
    if (parent !== block) { text += '\n'; block = parent; }
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const nodeAt = (pos, i) => { while (i + 1 < nodes.length && nodes[i + 1].start <= pos) i++; return i; };
  const ranges = [];
  let i = 0;
  for (const match of text.matchAll(pattern)) {
    const last = match.index + match[0].length - 1;
    i = nodeAt(match.index, i);
    const j = nodeAt(last, i);
    const range = doc.createRange();
    range.setStart(nodes[i].node, match.index - nodes[i].start);
    range.setEnd(nodes[j].node, last + 1 - nodes[j].start);
    ranges.push(range);
    if (ranges.length === MAX_MATCHES) break;
  }
  return ranges;
}

// Premier résultat sous le haut de la fenêtre. Ils sont dans l'ordre : on procède par moitiés,
// mesurer chacun figerait un gros document.
function firstBelow(ranges, top) {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  return low < ranges.length ? low : 0;
}

// Ce que montre l'onglet : texte où chercher, zone visible (coordonnées de sa fenêtre), zone qui défile.
function searchView(tab, editing) {
  if (editing) {
    const box = tab.mirrorEl.getBoundingClientRect();
    return { root: tab.mirrorEl, win: window, top: box.top, height: box.height, scroller: tab.source };
  }
  return { root: tab.doc.body, win: tab.win, top: 0, height: tab.win.innerHeight, scroller: scrollerOf(tab) };
}

function runFind(newQuery) {
  const tab = activeTab();
  const query = findVisible ? findInput.value : '';
  const editing = !!tab && tab.mode === 'edit';
  // Le texte brut ne se surligne pas : un double transparent, posé dessus, porte les marques.
  for (const t of tabs) t.mirrorEl.textContent = t === tab && editing && query ? t.source.value + '\n' : '';
  clearHighlights();
  found = [];
  if (!tab || !query || (!editing && !tab.doc)) { findCount.textContent = ''; findKey = ''; return; }

  const view = searchView(tab, editing);
  if (editing) view.root.scrollTop = tab.source.scrollTop;
  foundWin = view.win;
  found = textRanges(view.root, query);
  const key = `${tab.id} ${tab.mode}`;
  if (newQuery || key !== findKey) {         // on repart de ce qui est à l'écran
    current = firstBelow(found, view.top);
  }
  findKey = key;
  current = found.length ? Math.min(Math.max(current, 0), found.length - 1) : -1;
  const all = new foundWin.Highlight();
  for (const range of found) all.add(range);
  foundWin.CSS.highlights.set('find', all);
  showMatch(newQuery);
}

function showMatch(scroll) {
  const more = found.length === MAX_MATCHES ? '+' : '';
  findCount.textContent = found.length ? `${current + 1}/${found.length}${more}` : '0';
  const range = found[current];
  if (!range) return;
  const mark = new foundWin.Highlight(range);
  mark.priority = 1;
  foundWin.CSS.highlights.set('find-current', mark);
  if (!scroll) return;
  const tab = activeTab();
  const editing = tab.mode === 'edit';
  const view = searchView(tab, editing);
  const at = range.getBoundingClientRect();
  // 60 px : la barre de recherche flotte sur le haut du document.
  if (at.top < view.top + 60 || at.bottom > view.top + view.height - 20) {
    view.scroller.scrollTop += at.top - view.top - view.height / 3;
    if (editing) tab.mirrorEl.scrollTop = view.scroller.scrollTop;
  }
}

function stepFind(delta) {
  if (!found.length) return;
  current = (current + delta + found.length) % found.length;
  showMatch(true);
}

// Le document a changé (frappe, rechargement, onglet, mode) : on recompte dès l'action terminée.
function scheduleFind() {
  if (findPending) return;
  findPending = true;
  queueMicrotask(() => { findPending = false; runFind(false); });
}

function showFind() {
  if (!activeTab()) return;
  findVisible = true;
  findbar.hidden = false;
  findInput.focus();
  findInput.select();
  runFind(true);
}

function hideFind() {
  const tab = activeTab();
  const range = found[current];
  // En modification, fermer la recherche place la sélection sur le résultat affiché.
  if (tab && range && tab.mode === 'edit' && document.activeElement === findInput) {
    tab.source.setSelectionRange(range.startOffset, range.endOffset);
  }
  findVisible = false;
  findbar.hidden = true;
  runFind(false);
  if (tab) focusTab(tab);
}

findInput.addEventListener('input', () => runFind(true));

findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    stepFind(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape') {
    e.stopPropagation();
    hideFind();
  }
});

// Les boutons de la barre laissent le curseur dans la case de saisie.
findbar.addEventListener('mousedown', (e) => { if (e.target !== findInput) e.preventDefault(); });
document.getElementById('find-next').addEventListener('click', () => stepFind(1));
document.getElementById('find-prev').addEventListener('click', () => stepFind(-1));
document.getElementById('find-close').addEventListener('click', hideFind);

/* ============================== Raccourcis clavier ============================== */

// Posé sur la page et sur le document de chaque cadre : une touche frappée dans le document
// ne traverse pas la frontière du cadre.
function onKeyDown(e) {
  if (modalOpen()) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl && e.key === 'Escape' && findVisible) { hideFind(); return; }
  if (!ctrl || e.altKey) return;             // Alt Gr (Ctrl+Alt) sert à taper € ou @

  const key = e.key.toLowerCase();
  const tab = activeTab();

  if (key === 's') {
    e.preventDefault();
    if (tab) saveTab(tab, e.shiftKey);
  } else if (key === 'e') {
    e.preventDefault();
    toggleMode();
  } else if (key === 'o') {
    e.preventDefault();
    openViaDialog();
  } else if (key === 'n') {
    e.preventDefault();
    newDocument();
  } else if (key === 'w') {
    e.preventDefault();
    if (tab) closeTab(tab.id);
  } else if (key === 'f') {
    e.preventDefault();
    showFind();
  } else if (key === 'p') {
    e.preventDefault();
    printTab();
  } else if (e.key === 'Tab' && tabs.length > 1) {
    e.preventDefault();
    const idx = tabs.findIndex(t => t.id === activeId);
    const next = e.shiftKey
      ? tabs[(idx - 1 + tabs.length) % tabs.length]
      : tabs[(idx + 1) % tabs.length];
    activateTab(next.id);
  }
}

document.addEventListener('keydown', onKeyDown);
guardDrops(document, true);

/* ============================== Boutons de la barre ============================== */

document.getElementById('btn-new').addEventListener('click', newDocument);
document.getElementById('btn-open').addEventListener('click', openViaDialog);
document.getElementById('btn-save').addEventListener('click', () => {
  const tab = activeTab();
  if (tab) saveTab(tab);
});
document.getElementById('welcome-new').addEventListener('click', newDocument);
document.getElementById('welcome-open').addEventListener('click', openViaDialog);

/* ============================== Événements du processus principal ============================== */

let closingWindow = false;

async function onRequestClose() {
  if (closingWindow) return;
  closingWindow = true;
  try {
    for (const t of tabs) {
      if (!settle(t)) { activateTab(t.id); await refusedNotice(); return; }
    }
    const abandoned = new Set();
    // La liste est relue à chaque tour : un onglet peut devenir modifié pendant les questions.
    for (;;) {
      const tab = tabs.find(t => isDirty(t) && !abandoned.has(t));
      if (!tab) break;
      activateTab(tab.id);
      const choice = await confirmClose(tabTitle(tab));
      if (choice === 2) return;                              // annuler la fermeture
      if (choice === 0) {
        if (!(await saveTab(tab))) return;
      } else {
        abandoned.add(tab);
      }
    }
    window.mdapi.forceClose();
  } finally {
    closingWindow = false;
  }
}

/* ============================== Démarrage ============================== */

applyTheme(currentTheme());
refreshWelcome();

(async () => {
  // Écouter AVANT de se déclarer prête : rien ne doit se perdre entre les deux.
  await window.mdapi.onOpenFiles((docs) => openDocuments(docs));
  await window.mdapi.onRequestClose(onRequestClose);
  openDocuments(await window.mdapi.ready());
})();
