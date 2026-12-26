; What the installer for Windows does besides the usual.

!macro customUnInstall
	; Otherwise Windows would go on trying to start the app when somebody logs in. An update keeps that setting.
	${ifNot} ${isUpdated}
		DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "DMID"
		DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "DMID"
	${endIf}
!macroend
