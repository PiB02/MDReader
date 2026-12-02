; Mise à jour et désinstallation : on ne tue jamais MDReader pendant qu'il tient du texte non
; enregistré. Un second lancement avec « --fermer » demande au programme déjà ouvert de fermer
; sa fenêtre normalement (la page pose alors sa question d'enregistrement), puis on attend sa fin.
; Si la fenêtre reste ouverte (l'utilisateur a répondu « Annuler »), l'opération s'arrête.
!macro MDReader_CloseGently
  nsis_tauri_utils::FindProcess "${MAINBINARYNAME}.exe"
  Pop $R0
  ${If} $R0 = 0
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --fermer'
    StrCpy $R1 0
    ${Do}
      Sleep 1000
      IntOp $R1 $R1 + 1
      nsis_tauri_utils::FindProcess "${MAINBINARYNAME}.exe"
      Pop $R0
    ${LoopUntil} $R0 != 0
    ${OrIf} $R1 >= 180
    ${If} $R0 = 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "MDReader is still open (there may be unsaved changes). Close it, then run this again.$\n$\nMDReader est resté ouvert (des modifications ne sont peut-être pas enregistrées). Fermez-le, puis relancez cette opération." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MDReader_CloseGently
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MDReader_CloseGently
!macroend
