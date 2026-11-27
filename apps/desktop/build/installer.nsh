; Uninstall: remove the "start at login" Run entry written by Electron setLoginItemSettings (name = PalDock)
!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "PalDock"
!macroend
