; Windows installer hooks (NSIS), wired up in tauri.conf.json.

; File types: logs and missions open in the app from Explorer.
;
; The app is added to "Open with" for each type (OpenWithProgids, the
; Applications key) and to Settings > Default apps (Capabilities under
; RegisteredApplications), so the user can pick it there. It becomes the
; default only for a type nothing else opens yet: it never takes .tlog from
; Mission Planner or .plan from QGroundControl, and never .bin, which many
; programs use. Windows keeps the user's own choice (UserChoice) over all of
; this anyway. Not done with bundle.fileAssociations: Tauri's version always
; takes the default. Icons come from bundle.resources (tauri.windows.conf.json).
; (No !define here: this file is included before the installer defines
; MAINBINARYNAME and the rest, so the paths are spelled out in each macro.)

; EXT without the dot, a description for Explorer's Type column, the icon file
; in $INSTDIR\filetypes, and CLAIM 1 to become the default when nothing else is.
!macro MAVCRAFT_FILE_TYPE EXT DESC ICON CLAIM
  WriteRegStr SHCTX "Software\Classes\${MAINBINARYNAME}.${EXT}" "" "${DESC}"
  WriteRegStr SHCTX "Software\Classes\${MAINBINARYNAME}.${EXT}\DefaultIcon" "" "$INSTDIR\filetypes\${ICON}.ico"
  WriteRegStr SHCTX "Software\Classes\${MAINBINARYNAME}.${EXT}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "${MAINBINARYNAME}.${EXT}" ""
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".${EXT}" ""
  WriteRegStr SHCTX "${MANUPRODUCTKEY}\Capabilities\FileAssociations" ".${EXT}" "${MAINBINARYNAME}.${EXT}"
  ${If} ${CLAIM} = 1
    ReadRegStr $R0 HKCR ".${EXT}" ""
    ${If} $R0 == ""
      WriteRegStr SHCTX "Software\Classes\.${EXT}" "" "${MAINBINARYNAME}.${EXT}"
    ${EndIf}
  ${EndIf}
!macroend

!macro MAVCRAFT_REMOVE_FILE_TYPE EXT
  DeleteRegKey SHCTX "Software\Classes\${MAINBINARYNAME}.${EXT}"
  DeleteRegValue SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "${MAINBINARYNAME}.${EXT}"
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}\OpenWithProgids"
  ReadRegStr $R0 SHCTX "Software\Classes\.${EXT}" ""
  ${If} $R0 == "${MAINBINARYNAME}.${EXT}"
    DeleteRegValue SHCTX "Software\Classes\.${EXT}" ""
  ${EndIf}
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}"
!macroend

!macro MAVCRAFT_REGISTER_FILE_TYPES
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "${MANUPRODUCTKEY}\Capabilities" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${MANUPRODUCTKEY}\Capabilities" "ApplicationDescription" "Ground control station for ArduPilot and PX4: flight logs and missions"
  WriteRegStr SHCTX "${MANUPRODUCTKEY}\Capabilities" "ApplicationIcon" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  !insertmacro MAVCRAFT_FILE_TYPE "tlog" "MAVLink telemetry log" "log" 1
  !insertmacro MAVCRAFT_FILE_TYPE "bin" "ArduPilot flight log" "log" 0
  !insertmacro MAVCRAFT_FILE_TYPE "ulg" "PX4 flight log" "log" 1
  !insertmacro MAVCRAFT_FILE_TYPE "plan" "Mission plan" "mission" 1
  !insertmacro MAVCRAFT_FILE_TYPE "waypoints" "Mission waypoints" "mission" 1
  WriteRegStr SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}" "${MANUPRODUCTKEY}\Capabilities"
  ; Explorer picks up the new types and icons without a restart.
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)"
!macroend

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

  !insertmacro MAVCRAFT_REGISTER_FILE_TYPES
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; An update uninstalls the old version first (/UPDATE): keep the file types.
  ${If} $UpdateMode <> 1
    !insertmacro MAVCRAFT_REMOVE_FILE_TYPE "tlog"
    !insertmacro MAVCRAFT_REMOVE_FILE_TYPE "bin"
    !insertmacro MAVCRAFT_REMOVE_FILE_TYPE "ulg"
    !insertmacro MAVCRAFT_REMOVE_FILE_TYPE "plan"
    !insertmacro MAVCRAFT_REMOVE_FILE_TYPE "waypoints"
    DeleteRegKey SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe"
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}\Capabilities"
    DeleteRegValue SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}"
    System::Call "shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)"
  ${EndIf}
!macroend
