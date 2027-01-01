#Requires -Version 7.0
# Explicitly opt in using the current user's existing, interactive logon task.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Status','Prepare','Enable','Restore')][string]$Mode = 'Status',
    [ValidatePattern('^stage-rc[0-9]{2,8}$')][string]$Slot = 'stage-rc01',
    [ValidatePattern('^[0-9a-f]{40}$')][string]$Revision
)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'DesktopCommanderFork'
$original = Join-Path $env:LOCALAPPDATA 'RemoteDesktopCommander\start-remote.ps1'
$backup = Join-Path $root 'original-action.json'
$launcher = Join-Path $PSScriptRoot 'installed.mjs'
$name = 'Remote Desktop Commander'
$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
if ($task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1 -or
    $task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or
    !$task.Triggers[0].Enabled -or !$task.Settings.Enabled -or
    $task.Principal.LogonType -ne 'Interactive' -or $task.Principal.RunLevel -ne 'Limited' -or
    $task.Settings.MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected task configuration' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$owner = $task.Principal.UserId
if ($owner -notin @($identity.Name, $identity.User.Value, $env:USERNAME)) { throw 'Unexpected task owner' }

function Test-OriginalAction($Action) {
    return ((Split-Path $Action.Execute -Leaf) -in @('pwsh.exe','powershell.exe') -and
        $Action.Arguments.EndsWith(('-File "' + $original + '"'), [StringComparison]::OrdinalIgnoreCase) -and
        (Test-Path -LiteralPath $original -PathType Leaf))
}
function Get-ActionRecord($Action) {
    return [ordered]@{Execute=[string]$Action.Execute; Arguments=[string]$Action.Arguments; WorkingDirectory=[string]$Action.WorkingDirectory}
}
function ConvertTo-TaskAction($Record) {
    $params = @{Execute=$Record.Execute; Argument=$Record.Arguments}
    if ($Record.WorkingDirectory) { $params.WorkingDirectory = $Record.WorkingDirectory }
    return New-ScheduledTaskAction @params
}
function Set-CheckedAction($Next) {
    $old = Get-ActionRecord $task.Actions[0]
    $fresh = Get-ScheduledTask -TaskName $name -TaskPath '\'
    if ($fresh.Actions.Count -ne 1 -or
        ((Get-ActionRecord $fresh.Actions[0] | ConvertTo-Json -Compress) -cne ($old | ConvertTo-Json -Compress))) {
        throw 'Task changed during preflight'
    }
    Set-ScheduledTask -TaskName $name -TaskPath '\' -Action (ConvertTo-TaskAction $Next) | Out-Null
    $after = Get-ScheduledTask -TaskName $name -TaskPath '\'
    if ((Get-ActionRecord $after.Actions[0] | ConvertTo-Json -Compress) -cne ($Next | ConvertTo-Json -Compress)) {
        Set-ScheduledTask -TaskName $name -TaskPath '\' -Action (ConvertTo-TaskAction $old) | Out-Null
        throw 'Task verification failed, restored previous action'
    }
}

$action = $task.Actions[0]
$isOriginal = Test-OriginalAction $action
$isManaged = $action.Arguments -eq ('"' + $launcher + '" run') -and $action.WorkingDirectory -eq $root -and
    (Split-Path $action.Execute -Leaf) -eq 'node.exe'
if (!$isOriginal -and !$isManaged) { throw 'Unrecognized task action, leaving it untouched' }
if ($Mode -eq 'Status') {
    [pscustomobject]@{ State=[string]$task.State; AtLogon=$true; Original=$isOriginal; Managed=$isManaged
        Prepared=(Test-Path (Join-Path $root 'prepared.json')); Backup=(Test-Path $backup) } | ConvertTo-Json -Compress
    return
}
if ($Mode -eq 'Restore') {
    if ($isOriginal) { return }
    $saved = Get-Content -Raw -LiteralPath $backup | ConvertFrom-Json -AsHashtable
    if (!(Test-OriginalAction $saved)) { throw 'Invalid original action backup' }
    if ($PSCmdlet.ShouldProcess($name, 'Restore original action for next sign-in')) { Set-CheckedAction $saved }
    return
}
if (!$Revision) { throw 'Expected a pinned revision' }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ($Mode -eq 'Prepare') {
    if ($PSCmdlet.ShouldProcess($Slot, 'Verify release and write prepared.json')) {
        & $node $launcher prepare $Slot $Revision
        if ($LASTEXITCODE -ne 0) { throw 'Preparation failed' }
    }
    return
}
$prepared = Get-Content -Raw -LiteralPath (Join-Path $root 'prepared.json') | ConvertFrom-Json
if ($prepared.slot -ne $Slot -or $prepared.revision -cne $Revision) { throw 'Prepared release changed' }
if (!$PSCmdlet.ShouldProcess($name, 'Select release for next sign-in')) { return }
if ($isOriginal) {
    $record = Get-ActionRecord $action | ConvertTo-Json -Compress
    if (!(Test-Path -LiteralPath $backup)) {
        $stream = [IO.File]::Open($backup, 'CreateNew', 'Write', 'None')
        try { $stream.Write([Text.Encoding]::UTF8.GetBytes($record)) } finally { $stream.Dispose() }
    }
    if ([IO.File]::ReadAllText($backup) -cne $record) { throw 'Existing action backup differs' }
}
& $node $launcher activate $Revision
if ($LASTEXITCODE -ne 0) { throw 'Release verification failed' }
if ($isOriginal) {
    Set-CheckedAction ([ordered]@{Execute=$node;Arguments=('"'+$launcher+'" run');WorkingDirectory=$root})
}
