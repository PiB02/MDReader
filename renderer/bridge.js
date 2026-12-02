// Pont entre l'écran et l'enveloppe Tauri. L'écran ne donne jamais de chemin pour lire ou
// écrire : il manipule des jetons que l'enveloppe lui a remis (voir src-tauri/src/commands.rs).
// Ce fichier est la seule porte de l'écran vers les commandes ; le cadre qui affiche un
// document n'y a pas accès.
'use strict';

(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;

  window.mdapi = Object.freeze({
    // À brancher AVANT ready() : rien ne doit se perdre entre les deux.
    onOpenFiles: (callback) => listen('open-files', (e) => callback(e.payload)),
    onRequestClose: (callback) => listen('request-close', () => callback()),
    ready: () => invoke('ready'),

    openDialog: () => invoke('open_dialog'),
    saveAsDialog: (suggested) => invoke('choose_destination', { suggested }),
    recents: () => invoke('recents'),
    openRecent: (path) => invoke('open_recent', { path }),

    readFile: (id) => invoke('read_document', { id }),
    saveFile: (id, content, check) => invoke('save_document', { id, content, check }),
    closeDocument: (id) => invoke('close_document', { id }),
    saveImage: (id, bytes, extension) =>
      invoke('add_image', bytes, { headers: { 'x-document': id, 'x-extension': extension } }),

    openLink: (id, href) => invoke('open_link', { id, href }),
    setDirtyState: (dirty) => invoke('set_dirty', { dirty }),
    forceClose: () => invoke('force_close'),
  });
})();
