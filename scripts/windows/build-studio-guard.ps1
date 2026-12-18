param([string]$OutputDirectory = (Join-Path $PSScriptRoot '../../dist/studio'))
$ErrorActionPreference = 'Stop'
$dest = [IO.Directory]::CreateDirectory($OutputDirectory).FullName
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /codepage:65001 /optimize+ "/out:$dest\StudioGuard.exe" /reference:System.Web.Extensions.dll /reference:System.Management.dll /reference:System.Windows.Forms.dll "$PSScriptRoot\StudioGuard.cs"
if ($LASTEXITCODE) { throw 'Studio guard build failed' }
$framework = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
& "$framework\csc.exe" /nologo /target:winexe /platform:x64 /codepage:65001 /optimize+ "/out:$dest\GuardToast.exe" "/lib:$framework\WPF" "/resource:$PSScriptRoot\guard-mark.svg,guard-mark.svg" /reference:WindowsBase.dll,PresentationCore.dll,PresentationFramework.dll,System.Xaml.dll,System.Web.Extensions.dll "$PSScriptRoot\GuardToast.cs"
if ($LASTEXITCODE) { throw 'Studio notification build failed' }
