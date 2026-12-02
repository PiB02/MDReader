# Pilote une boîte de fichiers de Windows sans prendre le clavier : attend la fenêtre qui porte
# ce titre, puis l'annule, ou y saisit un chemin et valide.
param(
  [Parameter(Mandatory)][string]$Titre,
  [string]$Chemin = '',
  # Boîte à question : numéro du bouton à presser (1 : OK, 2 : Annuler).
  [int]$Bouton = 0,
  # Attente après l'apparition de la boîte, en millisecondes.
  [int]$Delai = -1
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Boite {
  delegate bool Voir(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string c, string t);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, Voir v, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] static extern IntPtr Ecrire(IntPtr h, uint m, IntPtr w, string l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] static extern IntPtr Lire(IntPtr h, uint m, IntPtr w, StringBuilder l);
  // Case « Nom du fichier » : 1001 à l'enregistrement, 1148 à l'ouverture.
  public static IntPtr Saisie(IntPtr boite) {
    IntPtr trouve = IntPtr.Zero;
    EnumChildWindows(boite, (h, l) => {
      var classe = new StringBuilder(64); GetClassNameW(h, classe, 64);
      int id = GetDlgCtrlID(h);
      if (classe.ToString() == "Edit" && (id == 1001 || id == 1148) && IsWindowVisible(h)) { trouve = h; return false; }
      return true;
    }, IntPtr.Zero);
    return trouve;
  }
  public static int ParDefaut(IntPtr boite) { return (int)((long)SendMessageW(boite, 0x400, IntPtr.Zero, IntPtr.Zero) & 0xFFFF); }
  // Texte affiché par une boîte à question (contrôle 65535).
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
  public static string Question(IntPtr boite) { var s = new StringBuilder(4096); Lire(GetDlgItem(boite, 0xFFFF), 0x0D, (IntPtr)4096, s); return s.ToString(); }
  public static string Texte(IntPtr h) { var s = new StringBuilder(1024); Lire(h, 0x0D, (IntPtr)1024, s); return s.ToString(); }
  // Tout sélectionner puis remplacer, comme une frappe : la boîte est ainsi prévenue du
  // changement (poser le texte directement la laisse sur le nom proposé).
  public static void Texte(IntPtr h, string t) { SendMessageW(h, 0xB1, IntPtr.Zero, (IntPtr)(-1)); Ecrire(h, 0xC2, (IntPtr)1, t); }
  [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
}
'@

$fenetre = [IntPtr]::Zero
foreach ($i in 1..100) {
  $fenetre = [Boite]::FindWindowW('#32770', $Titre)
  if ($fenetre -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}
if ($fenetre -eq [IntPtr]::Zero) { Write-Output 'absente'; exit 1 }
# Une question ne retient pas un accord donné avant d'avoir pu être lue.
if ($Delai -lt 0) { $Delai = if ($Bouton -ne 0) { 1600 } else { 700 } }
Start-Sleep -Milliseconds $Delai

if ($Bouton -ne 0) {
  Write-Output ('defaut=' + [Boite]::ParDefaut($fenetre))
  Write-Output ('question=' + ([Boite]::Question($fenetre) -replace '\r?\n', ' | '))
  [Boite]::PostMessageW($fenetre, 0x111, [IntPtr]$Bouton, [IntPtr]::Zero) | Out-Null
} elseif ($Chemin -eq '') {
  [Boite]::PostMessageW($fenetre, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
} else {
  $saisie = [Boite]::Saisie($fenetre)
  if ($saisie -eq [IntPtr]::Zero) {
    Write-Output 'case introuvable'
    [Boite]::PostMessageW($fenetre, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    exit 1
  }
  Write-Output ('propose=' + [Boite]::Texte($saisie))
  [Boite]::Texte($saisie, $Chemin)
  Start-Sleep -Milliseconds 300
  # Bouton de validation : identifiant 1.
  [Boite]::PostMessageW($fenetre, 0x111, [IntPtr]1, [IntPtr]::Zero) | Out-Null
}
foreach ($i in 1..50) {
  if (-not [Boite]::IsWindow($fenetre)) { Write-Output 'fermee'; exit 0 }
  Start-Sleep -Milliseconds 100
}
Write-Output 'toujours ouverte'
# Ne pas laisser une boîte ouverte sur le poste.
[Boite]::PostMessageW($fenetre, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
exit 1
