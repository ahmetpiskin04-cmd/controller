' Ajanı hiçbir konsol penceresine bağlı olmadan, gizli başlatır.
' Zamanlanmış görev bunu çalıştırır; PowerShell pencereleri kapatılsa da ajan çalışmaya devam eder.
Dim fso, here, sh
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run """C:\Program Files\nodejs\node.exe"" """ & here & "\agent.js""", 0, False
