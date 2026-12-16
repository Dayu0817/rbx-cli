param([string]$OutputDirectory = (Join-Path $PSScriptRoot '../../dist/audio/window'))
$ErrorActionPreference = 'Stop'
$dest = [IO.Directory]::CreateDirectory($OutputDirectory).FullName
$zip = Join-Path ([IO.Path]::GetTempPath()) 'rbx-webview2-1.0.2903.40.zip'
$hash = 'EF128016DD1E51C59178C827ED5B8AA3322C57AFA8675D930F8109505542AD74'
if (!(Test-Path $zip) -or (Get-FileHash $zip).Hash -ne $hash) {
    Invoke-WebRequest -UseBasicParsing 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/microsoft.web.webview2.1.0.2903.40.nupkg' -OutFile $zip
}
if ((Get-FileHash $zip).Hash -ne $hash) { throw 'WebView2 SDK checksum mismatch' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
    foreach ($name in 'lib/net462/Microsoft.Web.WebView2.Core.dll','lib/net462/Microsoft.Web.WebView2.WinForms.dll','runtimes/win-x64/native/WebView2Loader.dll','LICENSE.txt') {
        $entry = $archive.GetEntry($name)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,(Join-Path $dest $entry.Name),$true)
    }
} finally { $archive.Dispose() }
Copy-Item "$PSScriptRoot/audio/ui" $dest -Recurse -Force
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /codepage:65001 "/out:$dest\Audio.exe" "/reference:$dest\Microsoft.Web.WebView2.Core.dll" "/reference:$dest\Microsoft.Web.WebView2.WinForms.dll" "$PSScriptRoot\audio\Audio.cs"
if ($LASTEXITCODE) { throw 'Audio host build failed' }
