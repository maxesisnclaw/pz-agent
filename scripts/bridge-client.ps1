# Dot-source this file: . .\scripts\bridge-client.ps1
$script:BridgeUrl = 'http://127.0.0.1:18799'

function Invoke-Bridge {
    param(
        [Parameter(Mandatory)][ValidateSet('GET', 'POST')][string]$Method,
        [Parameter(Mandatory)][string]$Path,
        $Body
    )
    $request = [System.Net.HttpWebRequest]::Create("$BridgeUrl$Path")
    $request.Method = $Method
    $request.Timeout = 30000
    if ($Method -eq 'POST') {
        $json = if ($null -eq $Body) { '{}' } elseif ($Body -is [string]) { $Body } else { $Body | ConvertTo-Json -Depth 8 -Compress }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $request.ContentType = 'application/json; charset=utf-8'
        $request.ContentLength = $bytes.Length
        $stream = $request.GetRequestStream()
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Close()
    }
    try {
        $response = $request.GetResponse()
    } catch [System.Net.WebException] {
        if ($null -eq $_.Exception.Response) { throw }
        $response = $_.Exception.Response
    }
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $text = $reader.ReadToEnd()
    $reader.Close()
    $text | ConvertFrom-Json
}

function Get-Bridge  { param([string]$Path) Invoke-Bridge -Method GET -Path $Path }
function Post-Bridge { param([string]$Path, $Body) Invoke-Bridge -Method POST -Path $Path -Body $Body }

function Wait-BridgeState {
    param([string]$GameState, [int]$TimeoutSec = 120)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try { $health = Get-Bridge '/health'; if ($health.gameState -eq $GameState) { return $health } } catch { }
        Start-Sleep -Milliseconds 500
    }
    throw "timed out waiting for gameState=$GameState"
}
