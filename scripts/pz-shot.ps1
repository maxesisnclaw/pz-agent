param([string]$Out = 'shot.png')
# Native-resolution grab of the Project Zomboid client area (no focus change, no input).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left, Top, Right, Bottom; }
public struct POINT { public int X, Y; }
public static class W {
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[W]::SetProcessDPIAware() | Out-Null
$pidFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'logs\game.pid'
$procId = [int](Get-Content $pidFile -Raw).Trim()
$proc = Get-Process -Id $procId
$h = $proc.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw 'no main window handle' }
$r = New-Object RECT
[W]::GetClientRect($h, [ref]$r) | Out-Null
$p = New-Object POINT
[W]::ClientToScreen($h, [ref]$p) | Out-Null
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
$bmp = New-Object Drawing.Bitmap $w, $hh
$g = [Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($p.X, $p.Y, 0, 0, (New-Object Drawing.Size $w, $hh))
$g.Dispose()
$full = [IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force (Split-Path -Parent $full) | Out-Null
$bmp.Save($full, [Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"$full ${w}x${hh} origin=$($p.X),$($p.Y)"
