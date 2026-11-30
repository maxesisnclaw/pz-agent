<#
.SYNOPSIS
  Writes a draft OBS scene collection with the three stream scenes (AI, take-over, standby) and their browser sources.

.DESCRIPTION
  Reads PZ_CONTROL_TOKEN (and optionally PZ_CONTROL_PORT, OBS_SCENE_AI / OBS_SCENE_HUMAN / OBS_SCENE_STANDBY) from
  runtime\.env and writes runtime\data\obs-scene-collection.json. That file holds the token inside the browser source
  addresses, so it lives in the git-ignored runtime\data folder and the token is never printed.

  Import in OBS: Scene Collection > Import, pick the file, then switch to the new collection. The game capture source
  is a starting point: open its properties once and re-select the Project Zomboid window.

  Scenes (names follow the environment variables the runtime switches by):
    PZ-AI-Live     game capture + /overlay        (AI plays)
    PZ-Human-Live  game capture + /overlay        (the owner took over; the overlay shows the slim bar)
    PZ-Standby     /standby full screen           (safe logout, disconnect, menu, anything that is not the game)

.PARAMETER BaseUrl
  Where the runtime's control server is reachable from the machine running OBS (default http://127.0.0.1:<port>).

.PARAMETER OutFile
  Default runtime\data\obs-scene-collection.json.
#>
param(
  [string]$BaseUrl,
  [string]$EnvFile,
  [string]$OutFile,
  [int]$Width = 1920,
  [int]$Height = 1080,
  [string]$CollectionName = 'PZ-Live'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $EnvFile) { $EnvFile = Join-Path $repo 'runtime\.env' }
if (-not $OutFile) { $OutFile = Join-Path $repo 'runtime\data\obs-scene-collection.json' }
if (-not (Test-Path $EnvFile)) { throw "missing $EnvFile (copy the token setup first)" }

$values = @{}
foreach ($line in Get-Content -LiteralPath $EnvFile -Encoding UTF8) {
  $trimmed = $line.Trim()
  if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
  $at = $trimmed.IndexOf('=')
  if ($at -le 0) { continue }
  $value = $trimmed.Substring($at + 1).Trim()
  if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) { $value = $value.Substring(1, $value.Length - 2) }
  $values[$trimmed.Substring(0, $at).Trim()] = $value
}
$token = $values['PZ_CONTROL_TOKEN']
if (-not $token) { throw 'PZ_CONTROL_TOKEN is not set in the env file' }
$port = if ($values['PZ_CONTROL_PORT']) { $values['PZ_CONTROL_PORT'] } else { '18899' }
if (-not $BaseUrl) { $BaseUrl = "http://127.0.0.1:$port" }
$BaseUrl = $BaseUrl.TrimEnd('/')
$sceneAi = if ($values['OBS_SCENE_AI']) { $values['OBS_SCENE_AI'] } else { 'PZ-AI-Live' }
$sceneHuman = if ($values['OBS_SCENE_HUMAN']) { $values['OBS_SCENE_HUMAN'] } else { 'PZ-Human-Live' }
$sceneStandby = if ($values['OBS_SCENE_STANDBY']) { $values['OBS_SCENE_STANDBY'] } else { 'PZ-Standby' }
$encodedToken = [Uri]::EscapeDataString($token)

function New-Source([string]$id, [string]$name, $settings) {
  [ordered]@{
    balance = 0.5; deinterlace_field_order = 0; deinterlace_mode = 0; enabled = $true; flags = 0
    hotkeys = [ordered]@{}; id = $id; mixers = 0; monitoring_type = 0; muted = $false; name = $name
    prev_ver = 536870914; private_settings = [ordered]@{}; 'push-to-mute' = $false; 'push-to-mute-delay' = 0
    'push-to-talk' = $false; 'push-to-talk-delay' = 0; settings = $settings; sync = 0; versioned_id = $id
    volume = 1.0; uuid = [string](New-Guid)
  }
}

function New-SceneItem([int]$itemId, $source, [bool]$fitToCanvas) {
  $item = [ordered]@{
    align = 5; blend_method = 'default'; blend_type = 'normal'
    bounds = [ordered]@{ x = [double]$Width; y = [double]$Height }
    bounds_align = 0; bounds_crop = $false; bounds_type = $(if ($fitToCanvas) { 2 } else { 0 })
    crop_bottom = 0; crop_left = 0; crop_right = 0; crop_top = 0; group_item_backup = $false
    hide_transition = [ordered]@{ duration = 0 }; id = $itemId; locked = $false; name = $source.name
    pos = [ordered]@{ x = 0.0; y = 0.0 }; private_settings = [ordered]@{}; rot = 0.0
    scale = [ordered]@{ x = 1.0; y = 1.0 }; scale_filter = 'disable'
    show_transition = [ordered]@{ duration = 0 }; source_uuid = $source.uuid; visible = $true
  }
  return $item
}

# one game capture and one overlay page, shared by the two game scenes; the standby page belongs to the standby scene
$game = New-Source 'game_capture' 'PZ-Game' ([ordered]@{ capture_mode = 'window'; window = 'Project Zomboid:LWJGL:ProjectZomboid64.exe'; priority = 1; capture_cursor = $false; allow_transparency = $false })
$overlay = New-Source 'browser_source' 'PZ-Overlay' ([ordered]@{ url = "$BaseUrl/overlay?token=$encodedToken"; width = $Width; height = $Height; fps = 30; css = ''; is_local_file = $false; reroute_audio = $false; restart_when_active = $false; shutdown = $false })
$standbyPage = New-Source 'browser_source' 'PZ-Standby-Page' ([ordered]@{ url = "$BaseUrl/standby?token=$encodedToken"; width = $Width; height = $Height; fps = 30; css = ''; is_local_file = $false; reroute_audio = $false; restart_when_active = $false; shutdown = $false })
# the game's own sound and nothing else (never the desktop mix: other programs' notification sounds must not reach the stream);
# application audio capture bound to the Project Zomboid window, audible, about -4 dB
$audio = New-Source 'wasapi_process_output_capture' 'PZ-Audio' ([ordered]@{ window = 'Project Zomboid:GLFW30:java.exe'; priority = 2 })
$audio.mixers = 255
$audio.volume = 0.6309573650360107

function New-Scene([string]$name, $items) {
  $scene = New-Source 'scene' $name ([ordered]@{ custom_size = $false; id_counter = @($items).Count; items = @($items) })
  $scene.hotkeys = [ordered]@{ 'OBSBasic.SelectScene' = @() }
  return $scene
}
$aiScene = New-Scene $sceneAi @((New-SceneItem 1 $game $true), (New-SceneItem 2 $overlay $false), (New-SceneItem 3 $audio $false))
$humanScene = New-Scene $sceneHuman @((New-SceneItem 1 $game $true), (New-SceneItem 2 $overlay $false))
$standbyScene = New-Scene $sceneStandby @((New-SceneItem 1 $standbyPage $false))

$collection = [ordered]@{
  current_program_scene = $sceneStandby
  current_scene = $sceneStandby
  current_transition = 'Cut'
  groups = @()
  modules = [ordered]@{}
  name = $CollectionName
  preview_locked = $false
  quick_transitions = @()
  saved_projectors = @()
  scaling_enabled = $false
  scene_order = @([ordered]@{ name = $sceneAi }, [ordered]@{ name = $sceneHuman }, [ordered]@{ name = $sceneStandby })
  sources = @($game, $overlay, $standbyPage, $audio, $aiScene, $humanScene, $standbyScene)
  transition_duration = 300
  transitions = @()
  version = 2
}

New-Item -ItemType Directory -Force (Split-Path -Parent $OutFile) | Out-Null
$json = $collection | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText($OutFile, $json, (New-Object Text.UTF8Encoding($false)))

# read it back: three scenes, the right pages, nothing but the token inside the addresses
$check = Get-Content -LiteralPath $OutFile -Raw -Encoding UTF8 | ConvertFrom-Json
$scenes = @($check.sources | Where-Object { $_.id -eq 'scene' })
if ($scenes.Count -ne 3) { throw "expected 3 scenes, found $($scenes.Count)" }
$pages = @($check.sources | Where-Object { $_.id -eq 'browser_source' } | ForEach-Object { ($_.settings.url -replace 'token=[^&]+', 'token=***') })
Write-Host "wrote $OutFile"
Write-Host ("scenes: " + (($scenes | ForEach-Object { $_.name }) -join ', '))
Write-Host ("browser sources: " + ($pages -join ' | '))
Write-Host 'The file contains the control token. It is git-ignored (runtime\data\); do not share it.'
