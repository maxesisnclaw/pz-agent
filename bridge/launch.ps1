param([switch]$NoAgent)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'env.ps1')

New-Item -ItemType Directory -Force $LogDir | Out-Null
$env:SteamAppId = '108600'
$env:SteamGameId = '108600'

# Mirrors ProjectZomboid64.json (vmArgs, ZGC, classpath, main class); only -javaagent is added.
$jvmArgs = @()
if (-not $NoAgent) { $jvmArgs += "-javaagent:$AgentJar" }
$jvmArgs += @(
    '-Djava.awt.headless=true',
    '--enable-native-access=ALL-UNNAMED',
    '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
    '-Xmx3072m',
    '-Dzomboid.steam=1',
    '-Dzomboid.znetlog=1',
    '-Djava.library.path=win64/;.',
    '-XX:-CreateCoredumpOnCrash',
    '-XX:-OmitStackTraceInFastThrow',
    '-XX:+UseZGC',
    '-cp', '.;projectzomboid.jar',
    'zombie.gameStates.MainScreenState'
)

$process = Start-Process -FilePath $GameJava -ArgumentList $jvmArgs -WorkingDirectory $GameDir `
    -RedirectStandardOutput "$LogDir\game-stdout.log" -RedirectStandardError "$LogDir\game-stderr.log" -PassThru
$process.Id | Set-Content "$LogDir\game.pid"
"started PID $($process.Id) agent=$(-not $NoAgent)"
