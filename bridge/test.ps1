# Game-free unit tests of the bridge's decision rules (Tactics, SpinWatch, ProgressWatch, NavGuard, CalendarDay): no game jar needed.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'env.ps1')
$out = Join-Path $BridgeRoot 'build\test-classes'
Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $out | Out-Null
$src = @(
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\Tactics.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\SpinWatch.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\ProgressWatch.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\NavGuard.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\NavHazard.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\DoorCourtesy.java'),
    (Join-Path $BridgeRoot 'src\pzagent\cerebellum\StuckWatch.java'),
    (Join-Path $BridgeRoot 'src\pzagent\perception\CalendarDay.java'),
    (Join-Path $BridgeRoot 'test\pzagent\cerebellum\PureLogicTest.java')
)
cmd /c "`"$JdkBin\javac.exe`" -J-Duser.language=en --release 21 -encoding UTF-8 -Xlint:all -Werror -d `"$out`" $($src -join ' ') 2>&1"
if ($LASTEXITCODE) { throw 'javac failed' }
& "$JdkBin\java.exe" -cp $out pzagent.cerebellum.PureLogicTest
if ($LASTEXITCODE) { throw 'bridge tests failed' }
