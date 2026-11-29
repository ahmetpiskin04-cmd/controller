# Controller Parlaklık uygulamasını derler (ek kurulum gerekmez, Windows'un kendi C# derleyicisi kullanılır).
# Çıktı: agent\desktop\KumandaParlaklik.exe
$fw = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
$wpf = "$fw\WPF"
$refs = @(
  "$wpf\PresentationFramework.dll", "$wpf\PresentationCore.dll", "$wpf\WindowsBase.dll",
  "$fw\System.Xaml.dll", "$fw\System.Windows.Forms.dll", "$fw\System.Drawing.dll", "$fw\System.Web.Extensions.dll",
  "$wpf\UIAutomationTypes.dll", "$wpf\UIAutomationProvider.dll"
) | Where-Object { Test-Path $_ } | ForEach-Object { "/reference:$_" }
$sources = Get-ChildItem $PSScriptRoot -Filter *.cs | ForEach-Object { $_.FullName }

& "$fw\csc.exe" /nologo /target:winexe /optimize+ /warn:3 `
  "/out:$PSScriptRoot\KumandaParlaklik.exe" `
  "/win32icon:$PSScriptRoot\..\brightness.ico" `
  "/resource:$PSScriptRoot\Flyout.xaml,Flyout.xaml" `
  @refs @sources
if ($LASTEXITCODE -eq 0) { "derlendi: $PSScriptRoot\KumandaParlaklik.exe" } else { "DERLEME HATASI ($LASTEXITCODE)" }
