from pathlib import Path
w=Path('DEM')
ns=r'''
Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "x64.nsh"
Name "DEM 0.4.1"
OutFile "../../DEM-Setup-0.4.1-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\DEM"
SetCompressor zlib

ShowInstDetails show
VIProductVersion "0.4.1.0"
VIAddVersionKey "ProductName" "DEM"
VIAddVersionKey "FileDescription" "DEM Setup"
VIAddVersionKey "FileVersion" "0.4.1"
VIAddVersionKey "LegalCopyright" "DEM"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\DEM.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"
Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK "DEM x64 требует 64-разрядную Windows."
    Abort
  ${EndIf}
FunctionEnd
Section "DEM"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "DEM\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\DEM.lnk" "$INSTDIR\DEM.exe"
  CreateShortCut "$DESKTOP\DEM.lnk" "$INSTDIR\DEM.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DEM" "DisplayName" "DEM"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DEM" "DisplayVersion" "0.4.1"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DEM" "DisplayIcon" "$INSTDIR\DEM.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DEM" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\DEM.lnk"
  Delete "$DESKTOP\DEM.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DEM"
'''
for f in sorted(w.rglob('*'),key=lambda x:-len(x.parts)):
 ns+=('  Delete ' if f.is_file() else '  RMDir ')+'"$INSTDIR\\'+str(f.relative_to(w)).replace('/','\\')+'"\n'
ns+='  Delete "$INSTDIR\\Uninstall.exe"\n  RMDir "$INSTDIR"\nSectionEnd\n'
Path('installer.nsi').write_text(ns,encoding='utf-8-sig')
