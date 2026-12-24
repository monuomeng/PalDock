; Included by electron-builder's NSIS script (package.json build.nsis.include). UTF-8, read with -INPUTCHARSET UTF8.

; ---- PalDock still open: ask it to quit, wait, never kill (P6-08) ----
; electron-builder's own check kills every process whose path starts with $INSTDIR: the service, the hosted job wrappers,
; and anything under a sibling folder such as "PalDockCache". Here the running PalDock takes its normal way out
; (asks about long jobs, closes the database). If it stays, setup stops with code 5 and nothing has been changed.
!define PALDOCK_BUSY_CODE 5
!define PALDOCK_QUIT_WAIT 60 ; seconds, for a version that understands --quit-for-install
!define PALDOCK_FREE_WAIT 5  ; seconds, for older ones: only outlasts a virus scan or a process that is just ending
!define PALDOCK_QUIT_VALUE "QuitForInstall" ; written below at install, read by the next setup

; _OUT = 1 when _FILE is being run. Windows refuses to open a running program for writing with error 32;
; other errors (no permission, not there) do not mean that it is running.
!macro paldockFileBusy _FILE _OUT
  StrCpy ${_OUT} 0
  ${if} ${FileExists} "${_FILE}"
    System::Call 'kernel32::CreateFileW(w "${_FILE}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .R9 ?e'
    Pop ${_OUT}
    ${if} $R9 = -1
      ${if} ${_OUT} = 32
        StrCpy ${_OUT} 1
      ${else}
        StrCpy ${_OUT} 0
      ${endIf}
    ${else}
      System::Call 'kernel32::CloseHandle(p R9)'
      StrCpy ${_OUT} 0
    ${endIf}
  ${endIf}
!macroend

; _OUT = 1 when PalDock, its service, a hosted job (all of them PalDock.exe) or the bundled Python in _DIR is running
!macro paldockBusy _DIR _OUT
  !insertmacro paldockFileBusy "${_DIR}\${APP_EXECUTABLE_FILENAME}" ${_OUT}
  ${if} ${_OUT} = 0
    !insertmacro paldockFileBusy "${_DIR}\resources\memory-runtime\python.exe" ${_OUT}
  ${endIf}
!macroend

; Goes on only when nothing in _DIR is running any more; _CAN_ASK = 1 when the PalDock in there understands --quit-for-install
!macro paldockWaitClosed _DIR _CAN_ASK
  !insertmacro paldockBusy "${_DIR}" $R0
  ${while} $R0 = 1
    StrCpy $R1 ${PALDOCK_FREE_WAIT}
    ${if} "${_CAN_ASK}" == "1"
      StrCpy $R1 ${PALDOCK_QUIT_WAIT}
      Exec '"${_DIR}\${APP_EXECUTABLE_FILENAME}" --quit-for-install'
    ${endIf}
    ${while} $R1 > 0
      Sleep 1000
      IntOp $R1 $R1 - 1
      !insertmacro paldockBusy "${_DIR}" $R0
      ${if} $R0 = 0
        ${exitWhile}
      ${endIf}
    ${endWhile}
    ${if} $R0 = 1
    ${andIf} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "PalDock 还开着，或者它的长任务还在跑。$\r$\n$\r$\n在右下角的托盘图标上点右键，选「退出 PalDock」，再点「重试」。$\r$\n点「取消」就先到这里，什么都没有改。" /SD IDCANCEL IDCANCEL`
      ; a silent setup shows nothing: leave the reason where a script can read it
      FileOpen $R1 "$TEMP\PalDock-setup.log" w
      FileWriteUTF16LE /BOM $R1 "PalDock 还开着，或者它的长任务还在跑，这次没有装也没有卸载，什么都没有改。先退出 PalDock 再来。$\r$\n位置：${_DIR}$\r$\n"
      FileClose $R1
      SetErrorLevel ${PALDOCK_BUSY_CODE}
      Quit
    ${endIf}
  ${endWhile}
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro paldockWaitClosed "$INSTDIR" 1
  !else
    ; the copy to be replaced may be in another folder than the one chosen now
    ReadRegStr $R2 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $R3 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "${PALDOCK_QUIT_VALUE}"
    ${if} $R2 != ""
      !insertmacro paldockWaitClosed "$R2" $R3
    ${endIf}
    ${if} $R2 != $INSTDIR
      !insertmacro paldockWaitClosed "$INSTDIR" 0
    ${endIf}
  !endif
!macroend

; The old copy could not be removed. electron-builder's own version shows a box even in a silent setup, which then never ends.
!macro customUnInstallCheck
  ${if} ${Errors}
    DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
  ${elseIf} $R0 <> 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "${PALDOCK_QUIT_VALUE}" "1"
!macroend

; Uninstall, not when a newer version is being installed over this one:
; - remove the "start at login" Run entry written by Electron setLoginItemSettings (name = PalDock)
; - when he runs it himself, PalDock asks whether the data stays (default) or goes too, and deletes it itself. Silent: never asked, never deleted
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "PalDock"
    ${ifNot} ${Silent}
      SetDetailsPrint textonly
      DetailPrint "正在看你的数据有多少……"
      SetDetailsPrint none
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall-data'
      !insertmacro paldockWaitClosed "$INSTDIR" 0
      RMDir /r "$TEMP\paldock-uninstall"
    ${endIf}
  ${endIf}
!macroend
