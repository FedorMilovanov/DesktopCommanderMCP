$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,LoadPercentage
$memory = [pscustomobject]@{
  totalBytes = [uint64]$os.TotalVisibleMemorySize * 1KB
  freeBytes = [uint64]$os.FreePhysicalMemory * 1KB
  totalCommitBytes = [uint64]$os.TotalVirtualMemorySize * 1KB
  freeCommitBytes = [uint64]$os.FreeVirtualMemory * 1KB
}
$names = @('pwsh','powershell','node','git','git-remote-https','git-credential-manager','ArenaLocalBridge','DesktopCommander','desktop-commander')
$processes = Get-Process -ErrorAction SilentlyContinue
$byName = @{}
foreach ($name in $names) {
  $group = @($processes | Where-Object { $_.ProcessName -ieq $name })
  $byName[$name] = [pscustomobject]@{ count = $group.Count; workingSetBytes = ($group | Measure-Object -Property WorkingSet64 -Sum).Sum; cpuSeconds = ($group | Measure-Object -Property CPU -Sum).Sum }
}
$network = @{}
foreach ($state in @('Listen','Established','TimeWait','CloseWait')) {
  $network[$state] = @(Get-NetTCPConnection -State $state -ErrorAction SilentlyContinue).Count
}
$volumes = @(Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter -and $_.Size -gt 0 } | Select-Object DriveLetter,@{Name='sizeBytes';Expression={$_.Size}},@{Name='freeBytes';Expression={$_.SizeRemaining}})
$temp = $env:TEMP
$tempCount = if (Test-Path $temp) { @(Get-ChildItem -LiteralPath $temp -Force -ErrorAction SilentlyContinue | Select-Object -First 10001).Count } else { $null }
$gitLocks = 0
if (Test-Path $temp) {
  $gitLocks = @(Get-ChildItem -LiteralPath $temp -Filter 'index.lock' -Recurse -Depth 3 -Force -ErrorAction SilentlyContinue | Select-Object -First 1000).Count
}
$cpuSamples = @()
try { $cpuSamples = @(Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 3 -ErrorAction Stop | ForEach-Object { [math]::Round($_.CounterSamples[0].CookedValue, 2) }) } catch { $cpuSamples = @() }
$timer = [Diagnostics.Stopwatch]::StartNew(); $last = $timer.ElapsedMilliseconds; $lags = @()
for ($i=0; $i -lt 8; $i++) { Start-Sleep -Milliseconds 100; $now=$timer.ElapsedMilliseconds; $lags += [math]::Max(0,$now-$last-100); $last=$now }
$node = Get-Command node -ErrorAction SilentlyContinue
$git = Get-Command git -ErrorAction SilentlyContinue
[pscustomobject]@{
  timestampUtc = [DateTime]::UtcNow.ToString('o')
  hostname = $env:COMPUTERNAME
  os = $os.Caption
  cpu = $cpu
  cpuPercentSamples = $cpuSamples
  memory = $memory
  pageFiles = @(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage)
  processes = $byName
  network = $network
  networkCmdletAvailable = [bool](Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)
  volumes = $volumes
  tempTopLevelCountCapped = $tempCount
  tempGitIndexLocksCapped = $gitLocks
  powershellTimerLagMs = $lags
  nodeAvailable = [bool]$node
  gitAvailable = [bool]$git
  note = 'Read-only aggregate probe. No process stopped, no profile changed, no Commander event-loop instrumentation attached; process counts include this probe shell.'
} | ConvertTo-Json -Depth 8
