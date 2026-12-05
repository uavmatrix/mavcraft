; Windows installer hooks (NSIS), wired up in tauri.conf.json.

; The app was called "Oxide GCS" until December 2026. Windows keys an install
; by its product name, so updating an Oxide install leaves the old entry and
; shortcuts behind. Remove that old install silently. Its uninstaller keeps the
; app data (settings, logs, map tiles): MavCraft has the same app identifier and
; reads the same folders.
!macro MAVCRAFT_REMOVE_OLD_INSTALL ROOT
  ReadRegStr $R0 ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\Oxide GCS" "UninstallString"
  ${If} $R0 != ""
    DetailPrint "Removing the old Oxide GCS install"
    ExecWait '$R0 /S'
    DeleteRegKey ${ROOT} "Software\Microsoft\Windows\CurrentVersion\Uninstall\Oxide GCS"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro MAVCRAFT_REMOVE_OLD_INSTALL HKCU
  !insertmacro MAVCRAFT_REMOVE_OLD_INSTALL HKLM
!macroend
