; Windows installer hooks (NSIS), wired up in tauri.conf.json.

; The app was called "Oxide GCS" until December 2026. Windows keys an install
; by its product name, so an Oxide install that updates into MavCraft gets a
; new install folder and entry, and the old entry and shortcuts stay behind.
; Remove that old install silently. Its uninstaller keeps the app data
; (settings, logs, map tiles): MavCraft has the same app identifier and reads
; the same folders. Sets $R2 to 1 when an old install was found.
!macro MAVCRAFT_REMOVE_OLD_INSTALL ROOT
  ReadRegStr $R0 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\Oxide GCS" "UninstallString"
  ${If} $R0 != ""
    DetailPrint "Removing the old Oxide GCS install"
    StrCpy $R2 1
    ExecWait '$R0 /S'
    DeleteRegKey ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\Oxide GCS"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Old desktop shortcut, checked before the old uninstaller removes it.
  StrCpy $R1 0
  ${If} ${FileExists} "$DESKTOP\Oxide GCS.lnk"
    StrCpy $R1 1
  ${EndIf}
  StrCpy $R2 0
  !insertmacro MAVCRAFT_REMOVE_OLD_INSTALL HKCU
  !insertmacro MAVCRAFT_REMOVE_OLD_INSTALL HKLM

  ; An in-app update runs this installer with /UPDATE, and the stock installer
  ; then only updates shortcuts that already exist under the product name.
  ; After the rename there are none, so the app vanished from the Start menu
  ; (v0.2.11). Create them once: on the move from Oxide, and on the first
  ; update of an install that already lost them.
  ReadRegStr $R3 HKCU "${MANUPRODUCTKEY}" "RenameShortcuts"
  ${If} $UpdateMode = 1
  ${AndIf} $R3 == ""
  ${OrIf} $R2 = 1
    StrCpy $R4 $UpdateMode
    StrCpy $UpdateMode 0
    Call CreateOrUpdateStartMenuShortcut
    ${If} $R1 = 1
      Call CreateOrUpdateDesktopShortcut
    ${EndIf}
    StrCpy $UpdateMode $R4
  ${EndIf}
  WriteRegStr HKCU "${MANUPRODUCTKEY}" "RenameShortcuts" "1"
!macroend
