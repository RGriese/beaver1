; Beaver Windows installer (NSIS 3, Modern UI 2).
; Built by tools/build-win.mjs with:  makensis -DVERSION=x.y.z -DSRCDIR=<win-unpacked> -DOUTFILE=<setup.exe> build/installer.nsi
; Per-user install (no administrator rights needed), with an uninstaller registered in
; Settings > Apps > Installed apps (Add or remove programs).

Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 64

!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef SRCDIR
  !define SRCDIR "..\dist\win-unpacked"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\dist\Beaver-Setup-${VERSION}.exe"
!endif

!define APPNAME "Beaver"
!define EXENAME "Beaver.exe"
!define UNINSTNAME "Uninstall Beaver.exe"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Beaver"
!define APPKEY "Software\Beaver"

Name "${APPNAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Beaver"
InstallDirRegKey HKCU "${APPKEY}" "InstallDir"
RequestExecutionLevel user
BrandingText "Beaver ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Beaver"
VIAddVersionKey "FileDescription" "Beaver Setup"
VIAddVersionKey "CompanyName" "Beaver"
VIAddVersionKey "LegalCopyright" "Beaver contributors"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Install Beaver ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Beaver is laser and CNC router software for the AtomStack C4 Pro: turn pictures into .nc G-code, preview the cut path in 3D, and control the machine.$\r$\n$\r$\nNo administrator rights are needed. You can remove Beaver at any time from Settings > Apps, from the Start menu, or with Help > Uninstall Beaver in the app.$\r$\n$\r$\nClick Next to continue."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_RUN_TEXT "Start Beaver now"

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE EnsureOwnFolder
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; Always install into a folder of its own, so the uninstaller can never remove anything else.
Function EnsureOwnFolder
  StrCpy $1 $INSTDIR "" -7
  ${If} $1 != "\Beaver"
    StrCpy $INSTDIR "$INSTDIR\Beaver"
  ${EndIf}
FunctionEnd

; The app must be closed so its files can be replaced.
!macro WaitForAppClosed
  ${If} ${FileExists} "$INSTDIR\${EXENAME}"
    retry:
    ClearErrors
    FileOpen $0 "$INSTDIR\${EXENAME}" a
    ${If} ${Errors}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Beaver is running. Please close it, then click Retry." IDRETRY retry
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
!macroend

!macro AssocGCode EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Beaver.GCode" ""
  ReadRegStr $1 HKCU "Software\Classes\.${EXT}" ""
  ${If} $1 == ""
    WriteRegStr HKCU "Software\Classes\.${EXT}" "" "Beaver.GCode"
  ${EndIf}
!macroend
!macro UnassocGCode EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Beaver.GCode"
  ReadRegStr $1 HKCU "Software\Classes\.${EXT}" ""
  ${If} $1 == "Beaver.GCode"
    DeleteRegValue HKCU "Software\Classes\.${EXT}" ""
  ${EndIf}
!macroend

Section "Beaver (required)" SecMain
  SectionIn RO
  Call EnsureOwnFolder ; also for silent installs with /D=
  SetOutPath "$INSTDIR"
  !insertmacro WaitForAppClosed
  ; remove the files of an older version first (only inside our own folder)
  ${If} ${FileExists} "$INSTDIR\${EXENAME}"
    RMDir /r "$INSTDIR\resources"
    RMDir /r "$INSTDIR\locales"
  ${EndIf}
  File /r "${SRCDIR}\*.*"
  File "/oname=README.txt" "..\README.md"
  File "/oname=THIRD_PARTY_NOTICES.txt" "..\THIRD_PARTY_NOTICES.md"

  WriteUninstaller "$INSTDIR\${UNINSTNAME}"

  ; Start menu
  CreateDirectory "$SMPROGRAMS"
  CreateShortcut "$SMPROGRAMS\Beaver.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\${EXENAME}" 0 SW_SHOWNORMAL "" "Laser and CNC router software for the AtomStack C4 Pro"
  CreateShortcut "$SMPROGRAMS\Uninstall Beaver.lnk" "$INSTDIR\${UNINSTNAME}" "" "$INSTDIR\${UNINSTNAME}" 0

  ; .bfp projects open in Beaver
  WriteRegStr HKCU "Software\Classes\.bfp" "" "Beaver.Project"
  WriteRegStr HKCU "Software\Classes\Beaver.Project" "" "Beaver Project"
  WriteRegStr HKCU "Software\Classes\Beaver.Project\DefaultIcon" "" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "Software\Classes\Beaver.Project\shell\open\command" "" '"$INSTDIR\${EXENAME}" "%1"'

  ; CNC G-code (.nc, .tap, .ngc) opens in Beaver's router workspace, and Beaver is listed under "Open with"
  WriteRegStr HKCU "Software\Classes\Beaver.GCode" "" "CNC G-code"
  WriteRegStr HKCU "Software\Classes\Beaver.GCode\DefaultIcon" "" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "Software\Classes\Beaver.GCode\shell\open\command" "" '"$INSTDIR\${EXENAME}" "%1"'
  !insertmacro AssocGCode "nc"
  !insertmacro AssocGCode "tap"
  !insertmacro AssocGCode "ngc"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

  ; Settings > Apps (Add or remove programs)
  WriteRegStr HKCU "${APPKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "Beaver"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "Beaver"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\${EXENAME},0"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\${UNINSTNAME}"'
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTNAME}" /S'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $0
SectionEnd

Section "Desktop shortcut" SecDesktop
  CreateShortcut "$DESKTOP\Beaver.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\${EXENAME}" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecMain} "The Beaver application, a Start menu entry and the uninstaller."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "A Beaver icon on your desktop."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; ------------------------------------------------------------------ uninstaller
Function un.onInit
  ; only ever remove a real Beaver folder
  ${IfNot} ${FileExists} "$INSTDIR\${EXENAME}"
    MessageBox MB_OK|MB_ICONSTOP "Beaver was not found in $INSTDIR, so nothing was removed."
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  !insertmacro WaitForAppClosed

  Delete "$SMPROGRAMS\Beaver.lnk"
  Delete "$SMPROGRAMS\Uninstall Beaver.lnk"
  Delete "$DESKTOP\Beaver.lnk"

  ; program files (the folder is always ...\Beaver, see .onVerifyInstDir)
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"

  ; file association, if it still points at us
  ReadRegStr $0 HKCU "Software\Classes\.bfp" ""
  ${If} $0 == "Beaver.Project"
    DeleteRegKey HKCU "Software\Classes\.bfp"
  ${EndIf}
  DeleteRegKey HKCU "Software\Classes\Beaver.Project"
  !insertmacro UnassocGCode "nc"
  !insertmacro UnassocGCode "tap"
  !insertmacro UnassocGCode "ngc"
  DeleteRegKey HKCU "Software\Classes\Beaver.GCode"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "${APPKEY}"

  ; settings, material choices and the autosave are kept unless the user wants them gone
  ${IfNot} ${Silent}
    ${If} ${FileExists} "$APPDATA\Beaver\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your Beaver settings (machine profiles, material choices, recent work)?$\r$\n$\r$\nChoose No to keep them for a later reinstall." IDNO keep
      RMDir /r "$APPDATA\Beaver"
      keep:
    ${EndIf}
  ${EndIf}
SectionEnd
