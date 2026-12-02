// Point d'entrée du bundle vendeur : Toast UI Editor + traduction française et filtre HTML
// à jour, exposés en global (window.toastui, window.DOMPurify) pour le renderer.
import Editor from '@toast-ui/editor';
import '@toast-ui/editor/dist/i18n/fr-fr';
import DOMPurify from 'dompurify';

window.toastui = { Editor };
window.DOMPurify = DOMPurify;
