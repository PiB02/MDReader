# MDReader

**Un éditeur Markdown pour Windows où l'on clique et on tape comme dans Word, et où votre fichier n'est jamais réécrit dans votre dos.**

[English](README.md) · [Télécharger](../../releases/latest) · [Sécurité](SECURITY.md)

<p align="center"><img src="docs/screenshot-light.png" alt="MDReader affichant un document avec la barre de mise en forme" width="760"></p>

## Pourquoi

La plupart des éditeurs Markdown « WYSIWYG » lisent votre fichier, puis le réécrivent en entier depuis leur propre modèle. On ouvre, on corrige un mot, on enregistre : l'en-tête est abîmé, les listes renumérotées, les tableaux réalignés, et la différence fait 400 lignes.

MDReader fait l'inverse.

- **On modifie directement le document mis en forme.** Cliquer, taper, ajouter un titre, un tableau, une liste, un lien, une image. Pas de bascule Lire/Modifier.
- **Seul le passage modifié est réécrit.** Le reste du fichier garde son texte : espacements, commentaires, en-tête, marque d'ordre des octets, façon d'écrire les listes. Une exception : un fichier qui mélange les fins de ligne est aligné sur la plus fréquente à la première modification, et le programme le dit.
- **Un fichier non modifié n'est jamais réécrit**, pas même par « Enregistrer ».
- **Si un changement ne peut pas être écrit sans risque, le geste est annulé en entier et vous en êtes averti**, au lieu de deviner. C'est le cas par exemple d'un Entrée ou d'un Retour arrière à côté d'un lien avec titre ou de HTML dans la ligne. Le texte brut est à un clic (« Texte brut »).

## Aussi

- **Petit et rapide** : installateur de 2 Mo, pas d'Electron, pas de service en arrière-plan. Écrit en Rust (Tauri 2) avec le WebView2 du système.
- **Sûr face aux fichiers d'inconnus.** Un fichier Markdown peut contenir du HTML. Le document s'affiche dans un cadre isolé qui ne peut pas exécuter de script, avec un second filtre derrière ; les liens web, les adresses de courriel et les documents hors du dossier demandent votre confirmation ; les images du réseau sont bloquées. Voir [SECURITY.md](SECURITY.md).
- **Hors ligne.** Aucune télémétrie, aucun compte, aucune requête réseau pour vos documents.
- Interface en français ou en anglais, selon la langue de Windows.
- Onglets, recherche (Ctrl+F), thèmes clair et sombre, impression, images collées ou déposées (rangées à côté du document), protection de l'encodage (les autres encodages s'ouvrent en lecture seule plutôt que d'être abîmés).

## Limites connues

Le programme est jeune. **Gardez des sauvegardes, ou utilisez-le sur des fichiers suivis en version.**

- L'enregistrement passe par une copie temporaire qui remplace ensuite l'original. Quand le dossier l'interdit, MDReader écrit directement dans le fichier et le dit après coup ; une interruption à cet instant pourrait l'abîmer.
- Un autre programme qui remplace le même fichier à l'instant précis de l'enregistrement peut encore l'emporter.
- Une image collée ou déposée est écrite aussitôt à côté du document, même si vous abandonnez ensuite vos modifications ; « Enregistrer sous » dans un autre dossier ne déplace pas les images.
- Les liens par référence (`[texte][id]`) s'affichent comme du texte.

## Installer

Téléchargez `MDReader_x.y.z_x64-setup.exe` sur la page [Releases](../../releases). Il s'installe pour l'utilisateur courant, sans droits d'administrateur, et déclare `.md` et `.markdown`. Chaque version indique l'empreinte SHA-256 de l'installateur ; il est construit par GitHub Actions à partir du code étiqueté.

Windows 10 et 11 (WebView2 requis, déjà présent sur les systèmes récents ; l'installateur le télécharge chez Microsoft s'il manque). L'installateur n'est pas encore signé : Windows peut afficher un avertissement. **Pas encore de version Mac ni Linux** ; l'aide de quelqu'un qui a un Mac est bienvenue.

## Touches

| | |
|---|---|
| Ctrl+S / Ctrl+Maj+S | Enregistrer / Enregistrer sous |
| Ctrl+O / Ctrl+N / Ctrl+W | Ouvrir / Nouveau / Fermer l'onglet |
| Ctrl+B / Ctrl+I / Ctrl+K | Gras / Italique / Lien |
| Ctrl+F | Rechercher |
| Ctrl+E | Passer du document au texte brut |
| Ctrl+clic sur un lien | Suivre le lien (un simple clic place le curseur) |
| Tab / Maj+Tab | Cellule suivante / précédente d'un tableau ; indenter / désindenter un élément de liste |

## Compiler

Il faut Rust (stable), Node.js 22+ et les prérequis Tauri 2 pour Windows.

```
npm ci
npm run bundle     # refait renderer/vendor/toastui-bundle.js (déjà dans le dépôt)
npm run build      # produit l'installateur dans target/release/bundle/nsis
```

Tests : `cargo test --workspace` pour le cœur en Rust. Le moteur d'édition (`renderer/blocks.js`) se contrôle dans un vrai navigateur avec les pages de `test/`.

## Statut

MDReader est un projet de temps libre, partagé tel quel, sous licence MIT. Aucun délai de réponse n'est garanti. Pour signaler une faille : voir [SECURITY.md](SECURITY.md).

## Crédits

L'affichage utilise [Toast UI Editor](https://github.com/nhn/tui.editor) (MIT) en mode lecteur et [DOMPurify](https://github.com/cure53/DOMPurify) pour le filtrage. Liste complète dans [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
