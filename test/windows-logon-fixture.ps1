#Requires -Version 7.0
# Run in a new pwsh process without profiles. The task exists only in memory.
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows only' }
$dir = Join-Path $PSScriptRoot '..\scripts\remote'
$control = Join-Path $dir 'windows-rc.ps1'
$launcher = Join-Path $dir 'installed.mjs'
$prior = $env:LOCALAPPDATA
$homeDir = Join-Path ([IO.Path]::GetTempPath()) ('dc task ' + [guid]::NewGuid().ToString())
$work = Join-Path $homeDir 'DesktopCommanderFork'
$package = Join-Path $homeDir 'RemoteDesktopCommander\clean-install\node_modules\@wonderwhy-er\desktop-commander\dist'
$slot = Join-Path $work 'stage-rc01'
$originalScript = Join-Path $homeDir 'RemoteDesktopCommander\start-remote.ps1'
$fixture = @{
    Writes=0
    Task=@{
        Triggers=@(@{Enabled=$true;CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}})
        Principal=@{UserId=$env:USERNAME;LogonType='Interactive';RunLevel='Limited'}
        Settings=@{Enabled=$true;MultipleInstances='IgnoreNew'}
        Actions=@([ordered]@{Execute=(Join-Path $PSHOME 'pwsh.exe');Arguments=('-NoProfile -File "'+$originalScript+'"');WorkingDirectory=$homeDir})
        State='Ready'
    }
}
function Read-FixtureTask($TaskName,$TaskPath) { return $fixture.Task }
function New-FixtureAction($Execute,$Argument,$WorkingDirectory) {
    return [ordered]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}
}
function Write-FixtureTask($TaskName,$TaskPath,$Action) {
    if ($TaskName -ne 'Remote Desktop Commander' -or $TaskPath -ne '\') { throw 'Unexpected task' }
    $fixture.Writes++
    $fixture.Task.Actions=@($Action)
}
try {
    $env:LOCALAPPDATA = $homeDir
    New-Item -ItemType Directory -Path $package,(Join-Path $slot 'dist') -Force | Out-Null
    New-Item -ItemType File -Path (Join-Path $package 'index.js'),$originalScript,(Join-Path $slot 'package.json'),(Join-Path $slot 'package-lock.json') | Out-Null
    Copy-Item $launcher $work
    # Rewrite command names in the test copy so there is no path to a live task.
    $source = [IO.File]::ReadAllText($control).Replace('Get-ScheduledTask','Read-FixtureTask').Replace('New-ScheduledTaskAction','New-FixtureAction').Replace('Set-ScheduledTask','Write-FixtureTask')
    if ($source -match 'ScheduledTask|schtasks') { throw 'Unexpected scheduler access' }
    $testControl = Join-Path $work 'fixture.ps1'
    [IO.File]::WriteAllText($testControl,$source)
    $url = ([uri](Resolve-Path $launcher).Path).AbsoluteUri
    $digest = node.exe --input-type=module -e 'const m = await import(process.argv[1]); console.log(m.fingerprint(process.argv[2]))' $url $slot
    if ($LASTEXITCODE -ne 0 -or $digest -notmatch '^[a-f0-9]{64}$') { throw 'Cannot prepare fixture' }
    $revision = 'a' * 40
    @{slot='stage-rc01';revision=$revision;digest=$digest} | ConvertTo-Json | Set-Content (Join-Path $work 'prepared.json') -Encoding utf8NoBOM
    $before = $fixture.Task.Actions[0] | ConvertTo-Json -Compress
    & $testControl -Mode Enable -Revision $revision -WhatIf
    if ($fixture.Writes -or (Test-Path (Join-Path $work 'activation.json'))) { throw 'Dry run made changes' }
    & $testControl -Mode Enable -Revision $revision
    $status = & $testControl -Mode Status | ConvertFrom-Json
    if (!$status.Managed -or !$status.Backup -or $fixture.Writes -ne 1) { throw 'Selector action not applied' }
    & $testControl -Mode Enable -Revision $revision
    if ($fixture.Writes -ne 1) { throw 'Enable was not idempotent' }
    & $testControl -Mode Restore
    & $testControl -Mode Restore
    if ($fixture.Writes -ne 2 -or ($fixture.Task.Actions[0] | ConvertTo-Json -Compress) -cne $before) {
        throw 'Restore did not exactly reproduce original action'
    }
    'PASS logon task fixture, dry run, enable, backup, idempotence and restore'
} finally {
    $env:LOCALAPPDATA = $prior
    if (Test-Path -LiteralPath $homeDir) { Remove-Item -LiteralPath $homeDir -Recurse -Force }
}
