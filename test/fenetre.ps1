# Fenêtre principale d'un processus, désignée par son titre ou sa classe et non par la
# « fenêtre principale » devinée par Windows (le programme en a d'autres, techniques).
param(
  [Parameter(Mandatory)][int]$Processus,
  [ValidateSet('liste', 'etat', 'reduire', 'fermer', 'moteur')][string]$Action = 'etat'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Fenetres {
  delegate bool Voir(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Voir v, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  public struct Rect { public int Left, Top, Right, Bottom; }
  public class Fenetre {
    public IntPtr Poignee; public string Classe; public string Titre; public bool Visible; public bool Reduite; public int Largeur; public int Hauteur;
  }
  public static List<Fenetre> De(int processus) {
    var liste = new List<Fenetre>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == processus) {
        var c = new StringBuilder(256); GetClassNameW(h, c, 256);
        var t = new StringBuilder(256); GetWindowTextW(h, t, 256);
        Rect r; GetWindowRect(h, out r);
        liste.Add(new Fenetre { Poignee = h, Classe = c.ToString(), Titre = t.ToString(), Visible = IsWindowVisible(h),
          Reduite = IsIconic(h), Largeur = r.Right - r.Left, Hauteur = r.Bottom - r.Top });
      }
      return true;
    }, IntPtr.Zero);
    return liste;
  }
}
'@

$toutes = [Fenetres]::De($Processus)
if ($Action -eq 'moteur') {
  # Fenêtres visibles ouvertes par les processus du moteur, descendants de l'application.
  $tous = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
  $suivis = @($Processus)
  do {
    $neufs = @($tous | Where-Object { $suivis -contains $_.ParentProcessId -and $suivis -notcontains $_.ProcessId } | ForEach-Object ProcessId)
    $suivis += $neufs
  } while ($neufs.Count)
  $vues = @(foreach ($p in $suivis | Where-Object { $_ -ne $Processus }) {
    [Fenetres]::De($p) | Where-Object { $_.Visible -and $_.Largeur -gt 20 } | ForEach-Object { '{0} {1}x{2}' -f $_.Classe, $_.Largeur, $_.Hauteur }
  })
  ConvertTo-Json -Compress -InputObject $vues
  exit 0
}
if ($Action -eq 'liste') { $toutes | ConvertTo-Json -Compress -AsArray; exit 0 }
# La fenêtre de l'application : classe de la bibliothèque de fenêtres, titre non vide.
$fenetre = $toutes | Where-Object { $_.Classe -eq 'Tauri Window' -and $_.Titre } | Select-Object -First 1
if (-not $fenetre) { Write-Output 'absente'; exit 1 }
switch ($Action) {
  'etat' { @{ titre = $fenetre.Titre; visible = $fenetre.Visible; reduite = $fenetre.Reduite } | ConvertTo-Json -Compress }
  'reduire' { [Fenetres]::ShowWindow($fenetre.Poignee, 6) | Out-Null }
  # Comme un clic sur la croix.
  'fermer' { [Fenetres]::PostMessageW($fenetre.Poignee, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
}
