param([string]$Output)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'env.ps1')
# a jar a running game holds open is built beside it (-Output), never over it
if ($Output) { $AgentJar = $Output }

$classes = Join-Path $BridgeRoot 'build\classes'
Remove-Item $classes -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $classes | Out-Null

$sources = (Get-ChildItem (Join-Path $BridgeRoot 'src') -Recurse -Filter *.java).FullName
$sourceList = Join-Path $BridgeRoot 'build\sources.txt'
$sources | Set-Content -Encoding ascii $sourceList
# cmd keeps javac's stderr out of PowerShell's error stream; the English locale avoids mojibake on a GBK console.
cmd /c "`"$JdkBin\javac.exe`" -J-Duser.language=en --release 21 -encoding UTF-8 -Xlint:all -Werror -cp `"$GameJar`" -d `"$classes`" @`"$sourceList`" 2>&1"
if ($LASTEXITCODE) { throw 'javac failed' }

$manifest = Join-Path $BridgeRoot 'build\MANIFEST.MF'
"Premain-Class: pzagent.Agent`nCan-Redefine-Classes: false`nCan-Retransform-Classes: false`n" | Set-Content -Encoding ascii $manifest
& "$JdkBin\jar.exe" cfm $AgentJar $manifest -C $classes .
if ($LASTEXITCODE) { throw 'jar failed' }
Get-Item $AgentJar | Select-Object Name, Length
