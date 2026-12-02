// Langue de l'interface : celle de Windows. Les textes sont écrits en français dans le code ;
// ailleurs que sur un Windows en français, ils sont remplacés par l'anglais ci-dessous.
'use strict';

const LANG = window.__MDR_LANG__ || (navigator.language.toLowerCase().startsWith('fr') ? 'fr' : 'en');

const EN = {
  // page d'accueil, barres
  'Vos documents Markdown, beaux et simples à modifier.': 'Your Markdown documents, beautiful and simple to edit.',
  'Nouveau document': 'New document',
  'Ouvrir un fichier...': 'Open a file...',
  'Documents récents': 'Recent documents',
  'Texte brut': 'Raw text',
  'Afficher et modifier le texte Markdown brut (Ctrl+E)': 'Show and edit the raw Markdown text (Ctrl+E)',
  'Revenir au document (Ctrl+E)': 'Back to the document (Ctrl+E)',
  'Nouveau document (Ctrl+N)': 'New document (Ctrl+N)',
  'Ouvrir un fichier (Ctrl+O)': 'Open a file (Ctrl+O)',
  'Enregistrer (Ctrl+S)': 'Save (Ctrl+S)',
  'Basculer clair / sombre': 'Light / dark',
  'Rechercher dans le document...': 'Search the document...',
  'Précédent (Maj+Entrée)': 'Previous (Shift+Enter)',
  'Suivant (Entrée)': 'Next (Enter)',
  'Fermer (Échap)': 'Close (Esc)',
  'Fermer (Ctrl+W)': 'Close (Ctrl+W)',
  'Commencez à écrire...': 'Start writing...',
  // barre de mise en forme
  'Mise en forme': 'Formatting',
  'Texte': 'Text',
  'Paragraphe': 'Paragraph',
  'Titre 1': 'Heading 1',
  'Titre 2': 'Heading 2',
  'Titre 3': 'Heading 3',
  'G': 'B',
  'Gras (Ctrl+B)': 'Bold (Ctrl+B)',
  'Italique (Ctrl+I)': 'Italic (Ctrl+I)',
  'Barré': 'Strikethrough',
  'Code dans la ligne': 'Inline code',
  'Lien': 'Link',
  'Lien (Ctrl+K)': 'Link (Ctrl+K)',
  'Puces': 'Bullets',
  'Liste à puces': 'Bulleted list',
  'Numéros': 'Numbers',
  'Liste numérotée': 'Numbered list',
  'Citation': 'Quote',
  'Code': 'Code block',
  'Bloc de code': 'Code block',
  'Filet': 'Rule',
  'Filet de séparation': 'Horizontal rule',
  'Tableau': 'Table',
  'Insérer un tableau': 'Insert a table',
  '+ Ligne': '+ Row',
  'Ajouter une ligne sous le curseur': 'Add a row below the cursor',
  '+ Colonne': '+ Column',
  'Ajouter une colonne à droite du curseur': 'Add a column to the right of the cursor',
  'Suppr. ligne': 'Delete row',
  'Supprimer la ligne du curseur': 'Delete the current row',
  'Suppr. colonne': 'Delete column',
  'Supprimer la colonne du curseur': 'Delete the current column',
  // questions
  'Annuler': 'Cancel',
  'Enregistrer': 'Save',
  'Ne pas enregistrer': "Don't save",
  'Enregistrer sous...': 'Save as...',
  'Recharger la version du disque': 'Reload from disk',
  'Écraser': 'Overwrite',
  'Recréer le fichier': 'Recreate the file',
  'Modifications non enregistrées': 'Unsaved changes',
  '« {name} » contient des modifications non enregistrées.': '"{name}" has unsaved changes.',
  'Voulez-vous les enregistrer avant de fermer ?': 'Do you want to save them before closing?',
  'Le fichier a changé': 'The file changed',
  'Le fichier a disparu': 'The file is gone',
  '« {name} » a été modifié par un autre programme depuis son ouverture.': '"{name}" was changed by another program since you opened it.',
  '« {name} » a été supprimé ou déplacé depuis son ouverture.': '"{name}" was deleted or moved since you opened it.',
  "Recharger abandonne vos modifications. Écraser supprime celles de l'autre programme.": "Reloading drops your changes. Overwriting drops the other program's changes.",
  "Rien n'a encore été enregistré.": 'Nothing has been saved yet.',
  "Impossible d'ouvrir « {name} ».": 'Cannot open "{name}".',
  "Impossible d'ouvrir « {name} » : {error}": 'Cannot open "{name}": {error}',
  "Échec de l'enregistrement : {error}": 'Save failed: {error}',
  'Image non ajoutée : {error}': 'Image not added: {error}',
  "Adresse du lien (laissez vide pour retirer le lien) :": 'Link address (leave empty to remove the link):',
  'La dernière modification n’a pas pu être écrite sans risque : elle a été annulée. Vérifiez le document.': 'The last change could not be written safely: it was undone. Please check the document.',
  'Adresse refusée : un lien ne peut pas lancer un programme ni ouvrir un fichier du poste.': 'Address refused: a link cannot run a program or open a file on this computer.',
  // avis
  'Sans titre {n}': 'Untitled {n}',
  "Lecture seule : ce fichier n'est pas encodé en UTF-8, l'enregistrer l'abîmerait.": 'Read only: this file is not UTF-8 encoded, saving it would damage it.',
  'Ce fichier a été supprimé ou déplacé.': 'This file was deleted or moved.',
  "Ce fichier a changé sur le disque pendant que vous le modifiiez. À l'enregistrement, vous choisirez quelle version garder.": 'This file changed on disk while you were editing it. When you save, you will choose which version to keep.',
  "Enregistré directement dans le fichier : ce dossier ne permet pas l'enregistrement protégé.": 'Saved straight into the file: this folder does not allow protected saving.',
  'Fins de ligne mélangées : après modification, elles seront toutes alignées sur la plus fréquente.': 'Mixed line endings: after a change they will all be aligned on the most common one.',
  "Images venant d'Internet ou du réseau : bloquées par sécurité.": 'Images from the Internet or the network: blocked for safety.',
  'Mise en forme désactivée : ce document la bloquerait. Texte affiché tel quel ; pour le modifier, passez en « Texte brut ».': 'Formatting disabled: this document would freeze it. Shown as is; to edit it, switch to "Raw text".',
  'Ce document ne peut pas être modifié directement ici ; passez en « Texte brut ».': 'This document cannot be edited here; switch to "Raw text".',
  "Une modification de structure n'a pas pu être appliquée sans risque pour le texte d'origine : elle a été annulée. Pour la faire, passez en « Texte brut ».": 'A change of structure could not be applied without risk to the original text: it was undone. To make it, switch to "Raw text".'
};

// Texte dans la langue de l'interface ; « {nom} » est remplacé par la valeur donnée.
function T(french, values = {}) {
  let out = LANG === 'fr' ? french : (EN[french] ?? french);
  for (const [key, value] of Object.entries(values)) out = out.split(`{${key}}`).join(String(value));
  return out;
}

// Les textes écrits dans la page elle-même (jamais dans un document).
function translatePage() {
  document.documentElement.lang = LANG;
  if (LANG === 'fr') return;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const text = node.data.trim();
    if (EN[text] && node.parentElement.localName !== 'script') node.data = node.data.replace(text, EN[text]);
  }
  for (const el of document.querySelectorAll('[title], [placeholder], [aria-label]')) {
    for (const name of ['title', 'placeholder', 'aria-label']) {
      const value = el.getAttribute(name);
      if (value && EN[value]) el.setAttribute(name, EN[value]);
    }
  }
}
translatePage();
