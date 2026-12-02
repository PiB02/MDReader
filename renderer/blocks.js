// MDReader - modification directe du document : du rendu (éditable) vers le texte Markdown.
//
// Règle de fidélité : seul le passage modifié est réécrit, le reste du texte garde ses octets.
//  1. Correction de texte (structure du bloc inchangée) : on remplace exactement les passages
//     changés dans le texte source du bloc (différence minimale).
//  2. Changement de structure : le bloc est traduit depuis son rendu, SEULEMENT s'il est fidèle
//     (sa traduction de référence égale son source). Sinon la modification est refusée.
//  3. Bloc nouveau : toujours traduit.
// Ce fichier ne lit que le DOM du cadre et des chaînes ; il n'exécute rien du document.
'use strict';

(() => {
  const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'pre', 'table', 'hr', 'div']);
  const CONTAINERS = new Set(['ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'blockquote']);
  const IMAGE_BASE = 'https://mdimg.localhost/';
  const isBlank = (s) => s.trim() === '';

  /* ============================== Squelette et passages de texte ============================== */

  function attributeSignature(el) {
    const tag = el.localName;
    if (tag === 'a') return ` href=${el.getAttribute('href') || ''}`;
    if (tag === 'img') return ` src=${el.getAttribute('src') || ''} alt=${el.getAttribute('alt') || ''}`;
    if (tag === 'li') return el.classList.contains('task-list-item') ? (el.classList.contains('checked') ? ' task=x' : ' task=_') : '';
    if (tag === 'pre') return ` lang=${(el.querySelector('code') || el).getAttribute('data-language') || ''}`;
    if (tag === 'ol') return ` start=${el.getAttribute('start') || ''}`;
    if (tag === 'th') return ` align=${el.getAttribute('align') || ''}`;
    return '';
  }

  // Squelette (suite des balises, un « T » par passage de texte) et passages de texte, dans l'ordre.
  // Les passages faits seulement d'espaces entre éléments de structure sont ignorés.
  // Le navigateur pose parfois des enveloppes sans sens (span, font) et change b en strong : on les ignore.
  const ALIAS = { b: 'strong', i: 'em', strike: 'del', s: 'del' };
  const TRANSPARENT = new Set(['span', 'font', 'u']);
  function flatChildren(node) {
    const out = [];
    for (const c of node.childNodes) {
      if (c.nodeType === 1 && (TRANSPARENT.has(c.localName) || (c.localName === 'p' && node.localName === 'li'))) out.push(...flatChildren(c)); else out.push(c);
    }
    return out;
  }
  // Le saut de ligne que le navigateur laisse en fin de bloc vide ou coupé n'est pas du texte.
  function trailingBreak(child) {
    for (let n = child.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType === 1 || (n.nodeType === 3 && n.data !== '')) return false;
    }
    return true;
  }

  function tokens(el) {
    const skeleton = [];
    const runs = [];
    const walk = (node, inCode) => {
      let run = '';
      const flush = (parent) => {
        if (run === '') return;
        if (!(isBlank(run) && CONTAINERS.has(parent.localName))) { skeleton.push('T'); runs.push({ text: run, code: inCode }); }
        run = '';
      };
      for (const child of flatChildren(node)) {
        if (child.nodeType === 3) {
          // Dans un élément de liste qui contient des blocs, les sauts de ligne entre blocs ne sont pas du texte.
          if (node.localName === 'li' && isBlank(child.data) && [...node.children].some((c) => /^(p|ul|ol)$/.test(c.localName))) continue;
          run += child.data;
          continue;
        }
        if (child.nodeType !== 1) continue;
        if (child.localName === 'br' && trailingBreak(child)) continue;
        flush(node);
        const tag = ALIAS[child.localName] || child.localName;
        skeleton.push('<' + tag + attributeSignature(child) + '>');
        walk(child, inCode || tag === 'code' || tag === 'pre');
        skeleton.push('</>');
      }
      flush(node);
    };
    walk(el, el.localName === 'pre' || el.localName === 'code');
    return { skeleton: skeleton.join(''), runs };
  }

  /* ============================== Échappements ============================== */

  function escapeText(text, { lineStart = false, cell = false, nbsp = 'space' } = {}) {
    let s = nbsp === 'literal' ? text : text.replace(/\u00a0/g, ' ');
    s = s.replace(/\\/g, '\\\\').replace(/\*/g, '\\*').replace(/`/g, '\\`');
    s = s.replace(/(^|[^\p{L}\p{N}])_|_($|[^\p{L}\p{N}])/gu, (m) => m.replace('_', '\\_'));
    s = s.replace(/\](?=[([])/g, '\\]').replace(/\[(?=[^\]\n]*\]\()/g, '\\[');
    s = s.replace(/<(?=[A-Za-z/!?])/g, '\\<').replace(/&(?=#?\w+;)/g, '\\&').replace(/~~/g, '\\~\\~');
    if (cell) s = s.replace(/\|/g, '\\|');
    if (nbsp === 'entity') s = s.replace(/ /g, '&nbsp;');
    if (lineStart) {
      s = s.replace(/^( {0,3})(#{1,6}(?=\s|$)|>|[-+](?=\s))/, '$1\\$2');
      s = s.replace(/^( {0,3}\d+)([.)])(?=\s)/, '$1\\$2');
      s = s.replace(/^( {0,3})(-(?=[- \t]*$)|=(?==*[ \t]*$))/, '$1\\$2');
    }
    return s;
  }

  /* ============================== Style du bloc d'origine ============================== */

  function hintsFrom(src) {
    const bullet = /^\s*([-*+])\s/m.exec(src);
    const ordered = /^\s*(\d+)([.)])\s/m.exec(src);
    const fence = /^\s*(`{3,}|~{3,})/m.exec(src);
    const indent = /\n( +)(?:[-*+]|\d+[.)])\s/.exec(src);
    const hr = /^\s*([-*_])(?:\s*\1){2,}\s*$/m.exec(src);
    const second = /^\s*\d+[.)]\s[^\n]*\n\s*(\d+)[.)]\s/m.exec(src);
    return {
      bullet: bullet ? bullet[1] : '-',
      orderedStart: ordered ? Number(ordered[1]) : 1,
      delimiter: ordered ? ordered[2] : '.',
      incrementing: second && ordered ? Number(second[1]) !== Number(ordered[1]) : false,
      strong: /__[^_\s]/.test(src) && !/\*\*[^*\s]/.test(src) ? '__' : '**',
      emphasis: /(^|\W)_[^_\s]/.test(src) && !/(^|[^*])\*[^*\s]/.test(src) ? '_' : '*',
      fence: fence ? fence[1][0] === '~' ? '~~~' : '```' : '```',
      rule: hr ? (hr[1] === '-' ? '---' : hr[1] === '*' ? '***' : '___') : '---',
      loose: /\n[ \t]*\n[ \t]*(?:[-*+]|\d+[.)])\s/.test(src),
      indent: indent ? indent[1].length : 0,
      hardBreak: / {2}\n|\\\n/.test(src),
      nbsp: /&nbsp;/.test(src) ? 'entity' : / /.test(src) ? 'literal' : 'space',
      indentedCode: !/^\s*(`{3,}|~{3,})/.test(src) && /^( {4}|\t)/.test(src),
      headClose: (/\s(#+)\s*$/.exec(src) || [])[1] || '',
      align: (/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/m.exec(src) || [''])[0].trim()
    };
  }

  /* ============================== Traduction du rendu en Markdown ============================== */

  function imageAddress(src) {
    if (src.startsWith(IMAGE_BASE)) {
      const rest = src.slice(IMAGE_BASE.length);
      const slash = rest.indexOf('/');
      if (slash > 0) { try { return decodeURIComponent(rest.slice(slash + 1)); } catch { return src; } }
    }
    return src;
  }

  function destination(address) {
    return /[\s()<>]/.test(address) ? `<${address.replace(/[<>]/g, '')}>` : address;
  }

  function inline(node, hints, ctx) {
    let out = '';
    let first = true;
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        // Le moteur d'affichage rend un retour à la ligne du texte par un saut suivi d'un saut de ligne : un seul compte.
        const after = child.previousSibling && child.previousSibling.localName === 'br';
        const data = after && child.data.startsWith('\n') ? child.data.slice(1) : child.data;
        out += ctx.code ? data : escapeText(data, { lineStart: ctx.lineStart && first, cell: ctx.cell, nbsp: hints.nbsp });
        first = false;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.localName;
      const inside = { ...ctx, lineStart: false };
      const wrap = (open, close = open) => {
        const inner = inline(child, hints, inside);
        return inner.trim() === '' ? inner : `${open}${inner}${close}`;
      };
      if (tag === 'strong' || tag === 'b') out += wrap(hints.strong);
      else if (tag === 'em' || tag === 'i') out += wrap(hints.emphasis);
      else if (tag === 'del' || tag === 's' || tag === 'strike') out += wrap('~~');
      else if (tag === 'code') {
        const text = child.textContent;
        const longest = Math.max(0, ...(text.match(/`+/g) || []).map((m) => m.length));
        const ticks = '`'.repeat(longest + 1);
        out += text === '' ? '' : `${ticks}${/^`|`$/.test(text) ? ' ' : ''}${text}${/^`|`$/.test(text) ? ' ' : ''}${ticks}`;
      } else if (tag === 'a') {
        const inner = inline(child, hints, inside);
        const href = child.getAttribute('href') || '';
        out += href === '' ? inner : `[${inner}](${destination(href)})`;
      } else if (tag === 'img') {
        out += `![${(child.getAttribute('alt') || '').replace(/[[\]]/g, '')}](${destination(imageAddress(child.getAttribute('src') || ''))})`;
      } else if (tag === 'br') out += trailingBreak(child) ? '' : ctx.cell ? '<br>' : hints.hardBreak ? '  \n' : '\n';
      else out += inline(child, hints, ctx);
      first = false;
    }
    return out;
  }

  const indentLines = (text, pad, firstPad = pad) => text.split('\n').map((l, i) => (l === '' ? '' : (i === 0 ? firstPad : pad) + l)).join('\n');

  // Blocs enfants d'un conteneur : éléments de bloc, et suites d'éléments « en ligne » regroupées en paragraphe.
  function childBlocks(el, hints) {
    const blocks = [];
    let pending = null;
    const closePending = () => {
      if (pending) { const text = inline(pending, hints, { lineStart: true }).replace(/\s+$/, ''); if (text !== '') blocks.push(text); pending = null; }
    };
    for (const child of el.childNodes) {
      if (child.nodeType === 1 && (BLOCK_TAGS.has(child.localName) || child.localName === 'li')) {
        closePending();
        const text = translate(child, hints);
        if (text !== '') blocks.push(text);
      } else if (child.nodeType === 3 && isBlank(child.data) && !pending) {
        continue;
      } else {
        if (!pending) pending = el.ownerDocument.createElement('p');
        pending.appendChild(child.cloneNode(true));
      }
    }
    closePending();
    return blocks;
  }

  function listMd(list, hints) {
    const ordered = list.localName === 'ol';
    const start = ordered ? (Number(list.getAttribute('start')) || hints.orderedStart) : 0;
    const items = [...list.children].filter((c) => c.localName === 'li');
    const pieces = items.map((li, i) => {
      const marker = ordered ? `${hints.incrementing || i === 0 ? start + i : start}${hints.delimiter}` : hints.bullet;
      const task = li.classList.contains('task-list-item') ? (li.classList.contains('checked') ? '[x] ' : '[ ] ') : '';
      const blocks = childBlocks(li, hints);
      const width = marker.length + 1;
      const body = blocks.join(hints.loose ? '\n\n' : '\n');
      return indentLines(body === '' ? '' : task + body, ' '.repeat(width), `${marker} `.padEnd(width, ' ')).replace(/\s+$/, '') || marker;
    });
    return pieces.join(hints.loose ? '\n\n' : '\n');
  }

  function tableMd(table, hints) {
    const rows = [...table.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => inline(c, hints, { cell: true, lineStart: false }).replace(/\n/g, '<br>').trim()));
    if (rows.length === 0) return '';
    const columns = Math.max(...rows.map((r) => r.length));
    const pad = (r) => Array.from({ length: columns }, (_, i) => r[i] ?? '');
    const line = (r) => `|${pad(r).map((c) => (c === '' ? ' ' : ` ${c} `)).join('|')}|`;
    const heads = [...(table.querySelector('tr')?.children || [])];
    const wanted = Array.from({ length: columns }, (_, i) => (heads[i] && heads[i].getAttribute('align')) || '');
    const shape = (c) => (/^\s*:-*:\s*$/.test(c) ? 'center' : /^\s*:/.test(c) ? 'left' : /:\s*$/.test(c) ? 'right' : '');
    const original = hints.align && hints.align.split('|').filter((c) => c.trim() !== '');
    const marks = { '': '---', left: ':---', center: ':---:', right: '---:' };
    const align = original && original.length === columns && original.every((c, i) => shape(c) === wanted[i])
      ? `|${original.join('|')}|` : `| ${wanted.map((w) => marks[w] || '---').join(' | ')} |`;
    return [line(rows[0]), align, ...rows.slice(1).map(line)].join('\n');
  }

  function translate(el, hints) {
    const tag = el.localName;
    if (/^h[1-6]$/.test(tag)) {
      const title = `${'#'.repeat(Number(tag[1]))} ${inline(el, hints, { lineStart: false }).replace(/\s+/g, ' ').trim()}`.trimEnd();
      return hints.headClose ? `${title} ${hints.headClose}` : title;
    }
    if (tag === 'p') return inline(el, hints, { lineStart: true }).replace(/\s+$/, '');
    if (tag === 'ul' || tag === 'ol') return listMd(el, hints);
    if (tag === 'li') return childBlocks(el, hints).join('\n');
    if (tag === 'blockquote') return childBlocks(el, hints).join('\n\n').split('\n').map((l) => (l === '' ? '>' : `> ${l}`)).join('\n');
    if (tag === 'pre') {
      const code = el.querySelector('code');
      const text = (code || el).textContent.replace(/\n$/, '');
      if (hints.indentedCode) return text.split('\n').map((l) => (l === '' ? '' : `    ${l}`)).join('\n');
      const longest = Math.max(2, ...(text.match(/(`{3,}|~{3,})/g) || []).map((m) => m.length));
      const fence = hints.fence[0].repeat(longest + 1);
      const lang = (code && code.getAttribute('data-language')) || '';
      return `${fence}${lang}\n${text}\n${fence}`;
    }
    if (tag === 'hr') return hints.rule;
    if (tag === 'table') return tableMd(el, hints);
    if (tag === 'div') return childBlocks(el, hints).join('\n\n');
    return inline(el, hints, { lineStart: true }).replace(/\s+$/, '');
  }

  /* ============================== Correction de texte : remplacer des passages ============================== */

  function lineStartAt(src, at) {
    const before = src.lastIndexOf('\n', at - 1) + 1;
    return /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?$/.test(src.slice(before, at));
  }

  // Cherche un passage de texte rendu dans le source. Les espaces et sauts de ligne du rendu peuvent
  // être, dans le source, d'autres espaces (retour à la ligne d'un paragraphe, retrait d'une liste).
  // Rend { at, end, map } où map(k) donne la position dans le source du k-ième caractère du passage.
  function locate(src, was, from) {
    const exact = src.indexOf(was, from);
    if (exact >= 0) return { at: exact, end: exact + was.length, map: (k) => exact + k };
    if (!/\s/.test(was)) return null;
    const pattern = was.split(/\s+/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const re = new RegExp(pattern, 'g');
    re.lastIndex = from;
    const m = re.exec(src);
    if (!m) return null;
    const positions = new Array(was.length + 1);
    let at = m.index;
    let i = 0;
    while (i < was.length) {
      if (/\s/.test(was[i])) {
        let j = i;
        while (j < was.length && /\s/.test(was[j])) j++;
        let width = 0;
        while (at + width < src.length && /\s/.test(src[at + width])) width++;
        for (let t = 0; t < j - i; t++) positions[i + t] = at + Math.min(t, width);
        at += width;
        i = j;
      } else { positions[i] = at; at++; i++; }
    }
    positions[was.length] = at;
    return { at: m.index, end: at, map: (k) => positions[k] };
  }

  // Rend le nouveau texte source du bloc, ou null si un passage modifié ne se retrouve pas dans le source.
  function patchRuns(src, oldRuns, newRuns, insideCell) {
    const edits = [];
    let from = 0;
    for (let i = 0; i < oldRuns.length; i++) {
      const was = oldRuns[i].text;
      const now = newRuns[i].text;
      const found = locate(src, was, from);
      // Un passage inchang\u00e9 introuvable (retour \u00e0 la ligne, entit\u00e9) est saut\u00e9 ; un passage modifi\u00e9, non.
      if (was === now) { if (found) from = found.end ?? found.at + was.length; continue; }
      if (!found) return null;
      from = found.end ?? found.at + was.length;
      let head = 0;
      while (head < was.length && head < now.length && was[head] === now[head]) head++;
      let tail = 0;
      while (tail < was.length - head && tail < now.length - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
      let inserted = now.slice(head, now.length - tail);
      const first = found.map(head);
      if (!oldRuns[i].code) inserted = escapeText(inserted, { lineStart: lineStartAt(src, first), cell: insideCell });
      else inserted = inserted.replace(/\u00a0/g, ' ');
      edits.push({ from: first, to: found.map(was.length - tail), text: inserted });
    }
    let out = src;
    for (const e of edits.reverse()) out = out.slice(0, e.from) + e.text + out.slice(e.to);
    // Un espace de fin ne veut rien dire en Markdown : on n'en ajoute pas à un bloc qui n'en avait pas.
    if (!/[ \t]$/.test(src)) out = out.replace(/[ \t]+$/, '');
    return out;
  }

  /* ============================== Modèle des blocs ============================== */

  const TYPES = {
    heading: /^h[1-6]$/, paragraph: /^p$/, list: /^(ul|ol)$/, codeBlock: /^pre$/, blockQuote: /^blockquote$/,
    table: /^table$/, thematicBreak: /^hr$/
  };

  const lock = (el) => { el.setAttribute('data-mdr-locked', ''); el.setAttribute('contenteditable', 'false'); };

  // Associe les éléments du rendu aux blocs de l'analyse du texte. Rend null si quelque chose est incohérent
  // (le document reste alors en lecture seule dans la page).
  function build(viewer, container, body) {
    let root;
    try { root = viewer.toastMark.getRootNode(); } catch { return null; }
    const lines = body.split('\n');
    const records = [];
    let previousEnd = 0;
    for (let n = root.firstChild; n; n = n.next) {
      const start = n.sourcepos[0][0];
      const end = n.sourcepos[1][0];
      if (start < previousEnd + 1 || end < start || end > lines.length) return null;
      records.push({
        i: records.length, type: n.type, id: String(n.id), els: [], alive: true,
        lead: lines.slice(previousEnd, start - 1), src: lines.slice(start - 1, end).join('\n')
      });
      previousEnd = end;
    }
    const preamble = lines.slice(0, records.length ? Number(root.firstChild.sourcepos[0][0]) - 1 : 0);
    let trailing = lines.slice(previousEnd);
    if (records.length) records[0].lead = [];
    // Une liste (entre autres) se termine, selon l'analyse, sur la ligne vide qui la suit : ces lignes
    // vides appartiennent à l'intervalle entre blocs, pas au bloc.
    records.forEach((r, k) => {
      const own = r.src.split('\n');
      let keep = own.length;
      while (keep > 1 && isBlank(own[keep - 1])) keep--;
      if (keep === own.length) return;
      const tail = own.slice(keep);
      r.src = own.slice(0, keep).join('\n');
      if (records[k + 1]) records[k + 1].lead = [...tail, ...records[k + 1].lead]; else trailing = [...tail, ...trailing];
    });
    const isHtml = (r) => r.type === 'htmlBlock';
    const byNodeId = new Map(records.filter((r) => !isHtml(r)).map((r) => [r.id, r]));
    const elements = [...container.children];
    for (const el of elements) { el.removeAttribute('data-mdr'); el.removeAttribute('data-mdr-locked'); }

    let pointer = 0;                         // premier bloc pas encore dépassé
    let orphans = [];
    const placeOrphans = (until) => {
      if (orphans.length === 0) return;
      const gap = records.slice(pointer, until).find(isHtml);
      if (gap) gap.els.push(...orphans); else for (const o of orphans) lock(o);
      orphans = [];
    };
    for (const el of elements) {
      const record = byNodeId.get(el.getAttribute('data-nodeid'));
      if (record && record.i >= pointer && TYPES[record.type] && TYPES[record.type].test(el.localName) && record.els.length === 0) {
        placeOrphans(record.i);
        record.els.push(el);
        pointer = record.i + 1;
      } else orphans.push(el);
    }
    placeOrphans(records.length);

    for (const r of records) {
      r.locked = !TYPES[r.type] || r.els.length > 1;
      r.hints = hintsFrom(r.src);
      for (const el of r.els) {
        el.setAttribute('data-mdr', String(r.i));
        if (r.locked) { el.setAttribute('contenteditable', 'false'); el.setAttribute('data-mdr-locked', ''); }
      }
      if (!r.locked && r.els.length === 1) { r.t0 = tokens(r.els[0]); r.html0 = r.els[0].outerHTML; }
      else if (r.els.length === 1) r.locked = true;
    }
    container.setAttribute('contenteditable', 'true');
    return {
      container, preamble, trailing, order: records, nextId: records.length,
      text: body, docHints: hintsFrom(body)
    };
  }

  // Un bloc est fidèle si sa traduction depuis le rendu d'origine redonne son texte source.
  function faithful(block, doc) {
    if (block.faithful !== undefined) return block.faithful;
    if (!block.html0) return false;
    const holder = doc.createElement('div');
    holder.innerHTML = block.html0;
    const el = holder.firstElementChild;
    let same = false;
    try { same = !!el && translate(el, block.hints) === block.src; } catch { same = false; }
    block.faithful = same;
    return same;
  }

  /* ============================== Validation : du rendu au texte ============================== */

  // Éléments de premier niveau du rendu vivant. Un texte nu est enveloppé dans un vrai paragraphe.
  function liveItems(container) {
    const doc = container.ownerDocument;
    const items = [];
    let stray = null;
    const closeStray = () => { if (stray) { items.push(stray); stray = null; } };
    for (const node of [...container.childNodes]) {
      const own = node.nodeType === 1 && (BLOCK_TAGS.has(node.localName) || node.hasAttribute('data-mdr') || node.hasAttribute('data-mdr-locked'));
      if (own) { closeStray(); items.push(node); }
      else if (node.nodeType === 3 && isBlank(node.data) && !stray) continue;
      else if (node.nodeType === 1 || node.nodeType === 3) {
        if (!stray) { stray = doc.createElement('p'); container.insertBefore(stray, node); }
        stray.appendChild(node);
      }
    }
    closeStray();
    return items;
  }

  const BLOCKS_IN_QUOTE = /^(p|h[1-6]|ul|ol|pre|blockquote|table|hr|div)$/;
  function normalizeDom(container) {
    const doc = container.ownerDocument;
    const selection = doc.defaultView && doc.defaultView.getSelection();
    const at = selection && selection.rangeCount ? [selection.anchorNode, selection.anchorOffset] : null;
    for (const pre of container.querySelectorAll('pre')) {
      for (const br of [...pre.querySelectorAll('br')]) br.replaceWith(doc.createTextNode('\n'));
      if (!pre.querySelector('code')) { const code = doc.createElement('code'); code.append(...pre.childNodes); pre.append(code); }
    }
    for (const quote of container.querySelectorAll('blockquote')) {
      if ([...quote.children].some((c) => BLOCKS_IN_QUOTE.test(c.localName)) || isBlank(quote.textContent)) continue;
      const p = doc.createElement('p'); p.append(...quote.childNodes); quote.append(p);
    }
    for (const p of [...container.querySelectorAll(':scope > p')]) {
      const list = p.querySelector(':scope > ul, :scope > ol');
      if (!list) continue;
      p.after(list);
      if (isBlank(p.textContent) && !p.querySelector('img')) p.remove();
    }
    if (at && at[0] && at[0].isConnected) { try { selection.collapse(at[0], at[1]); } catch { /* position disparue */ } }
  }

  const isEmptied = (el) => el.localName === 'p' && isBlank(el.textContent.replace(/\u200b/g, '')) && !el.querySelector('img,input,hr,table');

  const squash = (s) => s.replace(/[\s ]+/g, ' ').trim();
  const sameRuns = (a, b) => a.length === b.length && a.every((r, i) => r.text === b[i].text);
  const sameRendered = (a, b) => !!a && !!b && a.skeleton === b.skeleton && a.runs.length === b.runs.length
    && a.runs.every((r, i) => squash(r.text) === squash(b.runs[i].text));

  // Même rendu ; dans du code, chaque caractère compte.
  const sameShown = (a, b) => sameRendered(a, b) && a.runs.every((r, i) => !r.code || r.text.replace(/\n$/, '') === b.runs[i].text.replace(/\n$/, ''));
  const unchanged = (a, b) => a.skeleton === b.skeleton && sameRuns(a.runs, b.runs);
  const compact = (s) => s.replace(/[\s\u00a0\u200b]+/g, '');
  const outline = (root) => [...root.children]
    .filter((el) => !(el.hasAttribute('data-mdr-locked') && !el.hasAttribute('data-mdr')) && !isEmptied(el))
    .map((el) => { const t = tokens(el); return `<${el.localName}>${t.skeleton}|${t.runs.map((r) => compact(r.text)).join('|')}`; })
    .join('\n');

  // Calcule le nouveau texte du corps à partir du rendu vivant.
  // `verify(texte)` rend les jetons d'un bloc une fois rendu (ou null), `shown(texte)` le texte
  // visible d'un document entier : rien n'est écrit qui ne redonne ce que l'utilisateur voit.
  // Un geste est accepté en entier ou refusé en entier. Refusé : le texte d'avant est rendu tel
  // quel et le modèle ne sert plus, la page doit refaire l'affichage.
  function commit(model, verify, shown) {
    const doc = model.container.ownerDocument;
    normalizeDom(model.container);
    const items = liveItems(model.container);
    const recById = new Map(model.order.map((r) => [r.i, r]));
    // Un paragraphe vidé est un paragraphe retiré.
    for (const el of items) {
      const r = el.hasAttribute('data-mdr') ? recById.get(Number(el.getAttribute('data-mdr'))) : null;
      if (r && !r.locked && r.t0 && r.t0.runs.length && isEmptied(el)) { el.removeAttribute('data-mdr'); el.removeAttribute('data-nodeid'); }
    }
    const lists = new Map();
    for (const el of items) {
      if (!el.hasAttribute('data-mdr')) continue;
      const id = Number(el.getAttribute('data-mdr'));
      if (!lists.has(id)) lists.set(id, []);
      lists.get(id).push(el);
    }
    const chosen = new Map();                // id du bloc -> élément qui le porte
    const intact = new Set();                // blocs dont un élément porte encore tout le contenu d'origine
    let split = false;
    for (const [id, list] of lists) {
      const r = recById.get(id);
      if (!r) continue;
      let pick = list[0];
      if (!r.locked && r.t0) {
        const exact = list.find((el) => unchanged(tokens(el), r.t0));
        if (exact) { pick = exact; intact.add(id); }
        if (list.length > 1) split = true;
      }
      chosen.set(id, pick);
    }
    const gone = model.order.filter((r) => r.els.length > 0 && !chosen.has(r.i));
    // Les lignes de ces blocs qui ne sont pas vides (commentaires, définitions) passent au bloc suivant.
    const goneSet = new Set(gone);
    for (const g of [...gone].reverse()) {
      const keep = g.lead.filter((l) => !isBlank(l));
      if (!keep.length) continue;
      const next = model.order.slice(g.pos + 1).find((r) => !goneSet.has(r));
      if (next) next.lead = [...keep, ...next.lead]; else model.trailing = [...keep, ...model.trailing];
    }

    const out = [...model.preamble];
    const order = [];
    let refused = 0;
    let changed = false;
    let added = false;
    const renders = (candidate, now) => !verify || sameShown(verify(candidate), now);
    let needBlank = false;
    let cursor = 0;
    let last = -1;
    const emit = (r, text) => {
      if (r.pos !== undefined) {
        if (out.length && model.order.slice(last + 1, r.pos).some((o) => goneSet.has(o))) needBlank = true;
        last = r.pos;
      }
      let lead = r.lead;
      if (out.length === 0 && gone.length) lead = lead.slice(lead.findIndex((l) => !isBlank(l)) < 0 ? lead.length : lead.findIndex((l) => !isBlank(l)));
      if (needBlank && !(lead.length && isBlank(lead[0]))) out.push('');
      out.push(...lead, ...text.split('\n'));
      needBlank = false;
      order.push(r);
    };
    const invisibles = (until) => {
      while (cursor < until) {
        const o = model.order[cursor++];
        if (o.els.length === 0 && !goneSet.has(o)) emit(o, o.src);
      }
    };

    for (const el of items) {
      if (el.hasAttribute('data-mdr-locked') && !el.hasAttribute('data-mdr')) continue;
      const id = el.hasAttribute('data-mdr') ? Number(el.getAttribute('data-mdr')) : null;
      const r = id === null ? null : recById.get(id);
      if (r && chosen.get(id) === el) {
        if (r.pos >= cursor) { invisibles(r.pos); cursor = r.pos + 1; }
        let text = r.src;
        if (!r.locked) {
          const now = tokens(el);
          const check = (candidate) => renders(candidate, now);
          if (unchanged(now, r.t0)) { /* inchangé */ }
          else {
            changed = true;
            let done = false;
            // Un bloc coupé dont aucune moitié n'est restée entière : sans traduction sûre, on refuse.
            if (lists.get(id).length > 1 && !intact.has(id) && !faithful(r, doc)) { refused++; done = true; }
            if (now.skeleton === r.t0.skeleton) {
              const patched = patchRuns(r.src, r.t0.runs, now.runs, r.type === 'table');
              if (patched !== null && check(patched)) { text = patched; done = true; }
            }
            if (!done && faithful(r, doc)) {
              const rewritten = translate(el, r.hints);
              if (check(rewritten)) { text = rewritten; done = true; }
            }
            if (!done) refused++;
          }
          if (text !== r.src) {
            r.src = text; r.t0 = now; r.html0 = el.outerHTML; r.hints = hintsFrom(text); r.faithful = undefined;
          }
        }
        emit(r, text);
      } else {
        // Nouveau bloc, ou moitié d'un bloc coupé : toujours traduit.
        if (el.hasAttribute('data-mdr-locked')) continue;
        const text = translate(el, model.docHints);
        if (text === '') continue;
        changed = true;
        added = true;
        // La moitié ou la copie d'un bloc que la traduction ne sait pas redire emporterait une perte.
        if (id !== null && !r) refused++;
        else if (r && !faithful(r, doc) && (!intact.has(id) || el.querySelector('*:not(br)'))) refused++;
        else if (!renders(text, tokens(el))) refused++;
        const hadBefore = out.length > 0;
        if (hadBefore && !isBlank(out[out.length - 1])) out.push('');
        out.push(...text.split('\n'));
        needBlank = true;
        el.removeAttribute('data-nodeid');
        const record = {
          i: model.nextId++, type: 'new', els: [el], alive: true, locked: false, lead: hadBefore ? [''] : [],
          src: text, hints: hintsFrom(text), t0: tokens(el), html0: el.outerHTML
        };
        el.setAttribute('data-mdr', String(record.i));
        order.push(record);
      }
    }
    invisibles(model.order.length);
    out.push(...model.trailing);
    const text = out.join('\n');
    // Un bloc disparu en même temps qu'un autre change : son contenu a pu y passer.
    if (changed && gone.some((g) => !faithful(g, doc))) refused++;
    // Après un changement de structure, le document entier doit montrer exactement le même texte.
    if (!refused && shown && (gone.length || added || split)) {
      const rendered = shown(text);
      if (!rendered || outline(rendered) !== outline(model.container)) refused++;
    }
    if (refused) return { text: model.text, refused };
    model.text = text;
    for (const r of order) { r.els = r.els.filter((e) => e.isConnected); }
    order.forEach((r, k) => { r.pos = k; });
    model.order = order;
    return { text, refused: 0 };
  }

  // Positions initiales.
  function index(model) { model.order.forEach((r, k) => { r.pos = k; }); return model; }

  window.Blocks = { build: (v, c, b) => { const m = build(v, c, b); return m ? index(m) : null; }, commit, translate, tokens, hintsFrom, patchRuns, escapeText, faithful, liveItems };
})();
