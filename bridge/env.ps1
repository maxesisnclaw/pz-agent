# Shared paths for build.ps1 / launch.ps1. Override with environment variables when the layout differs:
#   PZ_GAME_DIR  the Project Zomboid install (the folder holding projectzomboid.jar)
#   PZ_JDK_BIN   the JDK's bin folder (javac.exe); by default: JAVA_HOME, PATH, then the usual install roots
$script:BridgeRoot = $PSScriptRoot
$script:RepoRoot = Split-Path -Parent $PSScriptRoot
$script:AgentJar = Join-Path $BridgeRoot 'build\pz-agent-bridge.jar'
$script:LogDir = Join-Path $RepoRoot 'logs'

function Resolve-JdkBin {
    if ($env:PZ_JDK_BIN) { return $env:PZ_JDK_BIN }
    if ($env:JAVA_HOME -and (Test-Path (Join-Path $env:JAVA_HOME 'bin\javac.exe'))) { return (Join-Path $env:JAVA_HOME 'bin') }
    $javac = Get-Command javac.exe -ErrorAction SilentlyContinue
    if ($javac) { return (Split-Path -Parent $javac.Source) }
    $roots = @(
        (Join-Path $env:ProgramFiles 'Java'),
        (Join-Path $env:ProgramFiles 'Eclipse Adoptium'),
        (Join-Path $env:ProgramFiles 'Microsoft'),
        (Join-Path $env:ProgramFiles 'Amazon Corretto'),
        (Join-Path $env:ProgramFiles 'Zulu'),
        'C:\Java'
    )
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        $found = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path (Join-Path $_.FullName 'bin\javac.exe') } |
            Sort-Object Name -Descending | Select-Object -First 1
        if ($found) { return (Join-Path $found.FullName 'bin') }
    }
    throw 'javac not found: install a JDK 21+ and set JAVA_HOME (or PZ_JDK_BIN) to it'
}

function Resolve-GameDir {
    if ($env:PZ_GAME_DIR) { return $env:PZ_GAME_DIR }
    # every Steam library the client knows about, read from libraryfolders.vdf
    $steam = if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'Steam' } else { $null }
    $libraries = @()
    if ($steam) {
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (Test-Path $vdf) {
            $libraries += Select-String -Path $vdf -Pattern '"path"\s+"([^"]+)"' -AllMatches |
                ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value -replace '\\\\', '\' }
        }
        $libraries += $steam
    }
    foreach ($library in ($libraries | Select-Object -Unique)) {
        $candidate = Join-Path $library 'steamapps\common\ProjectZomboid'
        if (Test-Path (Join-Path $candidate 'projectzomboid.jar')) { return $candidate }
    }
    throw 'Project Zomboid not found: set PZ_GAME_DIR to the folder that holds projectzomboid.jar'
}

$script:JdkBin = Resolve-JdkBin
$script:GameDir = Resolve-GameDir
$script:GameJar = Join-Path $GameDir 'projectzomboid.jar'
# the client ships its own runtime; prefer it, fall back to the JDK when a stripped install has no jre64
$script:GameJava = Join-Path $GameDir 'jre64\bin\java.exe'
if (-not (Test-Path $script:GameJava)) { $script:GameJava = Join-Path $script:JdkBin 'java.exe' }
