# Runs the Subcrew tests on the owner's Windows laptop without using GitHub Actions.
param(
  [Parameter(Position = 0)]
  [ValidateSet('run', 'install', 'uninstall', 'status')]
  [string]$Command = 'run'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repository = 'berkkarabacak/subcrew'
$RepositoryOwner = 'berkkarabacak'
$RepositoryName = 'subcrew'
$CloneUrl = 'https://github.com/berkkarabacak/subcrew.git'
$StatusContext = 'Windows tests'
$TaskName = 'Subcrew Windows tests'
$OverallMinutes = 120
$QuietWaitMinutes = 5
$QuietCpuPercent = 70
$TestFileTimeoutSeconds = 1200
$NpmTimeoutSeconds = 1800
$MaximumTries = 3

$script:StateRoot = $null
$script:Clone = $null
$script:LogDirectory = $null
$script:ResultsPath = $null
$script:LastLookPath = $null
$script:LockPath = $null
$script:LogPath = $null
$script:LockStream = $null
$script:OverallDeadline = $null
$script:OwnedProcesses = New-Object System.Collections.ArrayList
$script:Git = $null
$script:Gh = $null
$script:Node = $null
$script:Npm = $null

function Initialize-Paths {
  if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set.' }
  $script:StateRoot = Join-Path $env:LOCALAPPDATA 'SubcrewWindowsTests'
  $script:Clone = Join-Path $script:StateRoot 'clone'
  $script:LogDirectory = Join-Path $script:StateRoot 'logs'
  $script:ResultsPath = Join-Path $script:StateRoot 'results.json'
  $script:LastLookPath = Join-Path $script:StateRoot 'last-look.txt'
  $script:LockPath = Join-Path $script:StateRoot 'run.lock'
}

function Write-RunLog([string]$Text) {
  Write-Host $Text
  if ($script:LogPath) {
    Add-Content -LiteralPath $script:LogPath -Value $Text -Encoding UTF8
  }
}

function Write-LastLook([string]$Text) {
  Set-Content -LiteralPath $script:LastLookPath -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Text) -Encoding UTF8
}

function Quote-ProcessArgument([string]$Text) {
  if ($Text.Length -gt 0 -and $Text -notmatch '[\s"]') { return $Text }
  $quoted = [regex]::Replace($Text, '(\\*)"', '$1$1\"')
  $quoted = [regex]::Replace($quoted, '(\\+)$', '$1$1')
  return '"' + $quoted + '"'
}

function Get-RemainingSeconds {
  if ($null -eq $script:OverallDeadline) { return 86400 }
  return [int][Math]::Floor(($script:OverallDeadline - (Get-Date)).TotalSeconds)
}

function Assert-TimeRemaining {
  if ((Get-RemainingSeconds) -le 0) { throw 'The overall Windows test time limit was reached.' }
}

function Stop-OwnedProcess($Process) {
  if ($null -eq $Process) { return }
  try {
    if ($Process.HasExited) { return }
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    if (Test-Path -LiteralPath $taskkill) {
      & $taskkill /PID $Process.Id /T /F 2>&1 | Out-Null
      if ($Process.WaitForExit(5000)) { return }
    }
    $Process.Kill()
    $Process.WaitForExit()
  } catch {
    try { if (-not $Process.HasExited) { $Process.Kill() } } catch {}
  }
}

function Invoke-OwnedProcess {
  param(
    [string]$FilePath,
    [string[]]$ArgumentList,
    [string]$WorkingDirectory,
    [int]$TimeoutSeconds,
    [switch]$Quiet
  )

  Assert-TimeRemaining
  $allowedSeconds = [Math]::Min($TimeoutSeconds, (Get-RemainingSeconds))
  if ($allowedSeconds -lt 1) { $allowedSeconds = 1 }
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $FilePath
  $startInfo.Arguments = (($ArgumentList | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' ')
  $startInfo.WorkingDirectory = $WorkingDirectory
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.EnvironmentVariables['CI'] = '1'
  $startInfo.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  $started = $false
  $timedOut = $false
  try {
    if (-not $process.Start()) { throw "Could not start $FilePath." }
    $started = $true
    [void]$script:OwnedProcesses.Add($process)
    try { $process.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal } catch {}
    $standardOutputTask = $process.StandardOutput.ReadToEndAsync()
    $standardErrorTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($allowedSeconds * 1000)) {
      $timedOut = $true
      Stop-OwnedProcess $process
    }
    $process.WaitForExit()
    $standardOutput = $standardOutputTask.Result
    $standardError = $standardErrorTask.Result
    if (-not $Quiet) {
      if ($standardOutput) { Write-RunLog $standardOutput.TrimEnd() }
      if ($standardError) { Write-RunLog $standardError.TrimEnd() }
    }
    $exitCode = $process.ExitCode
    if ($timedOut) { $exitCode = 124 }
    return [pscustomobject]@{
      ExitCode = $exitCode
      StdOut = $standardOutput
      StdErr = $standardError
      TimedOut = $timedOut
    }
  } finally {
    if ($started -and -not $process.HasExited) { Stop-OwnedProcess $process }
    [void]$script:OwnedProcesses.Remove($process)
    $process.Dispose()
  }
}

function Resolve-Commands {
  $script:Git = @(Get-Command git.exe -CommandType Application -ErrorAction Stop)[0].Path
  $script:Gh = @(Get-Command gh.exe -CommandType Application -ErrorAction Stop)[0].Path
  $script:Node = @(Get-Command node.exe -CommandType Application -ErrorAction Stop)[0].Path
  $script:Npm = @(Get-Command npm.cmd -CommandType Application -ErrorAction Stop)[0].Path
}

function Test-Prerequisites {
  try { Resolve-Commands } catch { throw 'Git, GitHub CLI, Node.js and npm must be installed and on PATH.' }
  $auth = Invoke-OwnedProcess -FilePath $script:Gh -ArgumentList @('auth', 'status') -WorkingDirectory $script:StateRoot -TimeoutSeconds 60 -Quiet
  if ($auth.ExitCode -ne 0) { throw 'GitHub CLI is not signed in. Run gh auth login first.' }
}

function Invoke-GitChecked([string[]]$ArgumentList) {
  $result = Invoke-OwnedProcess -FilePath $script:Git -ArgumentList $ArgumentList -WorkingDirectory $script:Clone -TimeoutSeconds 300 -Quiet
  if ($result.ExitCode -ne 0) { throw "git $($ArgumentList[0]) failed with exit code $($result.ExitCode)." }
  return $result.StdOut.Trim()
}

function Invoke-GhJson([string[]]$ArgumentList) {
  $result = Invoke-OwnedProcess -FilePath $script:Gh -ArgumentList $ArgumentList -WorkingDirectory $script:StateRoot -TimeoutSeconds 120 -Quiet
  if ($result.ExitCode -ne 0) { throw "GitHub CLI $($ArgumentList[0]) failed with exit code $($result.ExitCode)." }
  try { return ($result.StdOut | ConvertFrom-Json) } catch { throw 'GitHub CLI returned invalid JSON.' }
}

function Test-TerminalState([string]$State) {
  return @('success', 'failure', 'error') -contains $State
}

function Get-TerminalCommitStatus([string]$Sha) {
  $status = Invoke-GhJson @('api', "repos/$Repository/commits/$Sha/status")
  $entries = @($status.statuses | Where-Object { $_.context -eq $StatusContext } | Sort-Object created_at -Descending)
  if ($entries.Count -gt 0 -and (Test-TerminalState $entries[0].state)) { return $entries[0].state }
  return $null
}

function Set-CommitStatus {
  param(
    [string]$Sha,
    [ValidateSet('pending', 'success', 'failure', 'error')]
    [string]$State,
    [string]$Description
  )
  if ($Description.Length -gt 140) { $Description = $Description.Substring(0, 140) }
  [void](Invoke-GhJson @('api', '--method', 'POST', "repos/$Repository/statuses/$Sha",
    '-f', "state=$State", '-f', "context=$StatusContext", '-f', "description=$Description"))
}

function Select-OwnerPullRequests {
  param(
    [object[]]$PullRequests,
    [string]$Owner,
    [string]$Name
  )
  $selected = @()
  foreach ($pullRequest in @($PullRequests)) {
    if ($pullRequest.isCrossRepository -ne $false) { continue }
    if (-not $pullRequest.author -or $pullRequest.author.login -ine $Owner) { continue }
    if (-not $pullRequest.headRepository -or $pullRequest.headRepository.name -ine $Name) { continue }
    if (-not $pullRequest.headRepositoryOwner -or $pullRequest.headRepositoryOwner.login -ine $Owner) { continue }
    $sha = [string]$pullRequest.headRefOid
    if ($sha -notmatch '^[0-9a-fA-F]{40}$') { continue }
    $selected += [pscustomobject]@{
      Kind = 'pr'
      Number = [int]$pullRequest.number
      Sha = $sha.ToLowerInvariant()
      Label = "PR #$($pullRequest.number)"
      Ref = "refs/pull/$($pullRequest.number)/head"
    }
  }
  return $selected
}

function Get-Candidates {
  $main = Invoke-GhJson @('api', "repos/$Repository/commits/main")
  $mainSha = [string]$main.sha
  if ($mainSha -notmatch '^[0-9a-fA-F]{40}$') { throw 'GitHub returned an invalid main commit.' }
  $candidates = @([pscustomobject]@{
    Kind = 'main'
    Number = 0
    Sha = $mainSha.ToLowerInvariant()
    Label = 'main'
    Ref = 'refs/heads/main'
  })
  $pullRequests = Invoke-GhJson @('pr', 'list', '--repo', $Repository, '--state', 'open', '--author', $RepositoryOwner,
    '--limit', '1000', '--json', 'number,headRefOid,headRepository,headRepositoryOwner,author,isCrossRepository')
  $candidates += @(Select-OwnerPullRequests -PullRequests @($pullRequests) -Owner $RepositoryOwner -Name $RepositoryName)
  return $candidates
}

function Get-SavedResults {
  if (-not (Test-Path -LiteralPath $script:ResultsPath)) { return @() }
  # Windows PowerShell 5.1 hands a JSON array over as one object: returning it from a variable takes it apart.
  try { $saved = Get-Content -LiteralPath $script:ResultsPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return @() }
  return $saved
}

function Save-Result($Result) {
  $results = @(Get-SavedResults)
  $results += $Result
  if ($results.Count -gt 20) { $results = @($results | Select-Object -Last 20) }
  Set-Content -LiteralPath $script:ResultsPath -Value (ConvertTo-Json -InputObject $results -Depth 5) -Encoding UTF8
}

function Remove-OldLogs {
  Get-ChildItem -LiteralPath $script:LogDirectory -Filter '*.log' -File |
    Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
}

function Get-ProcessorBusyPercent {
  try {
    $counter = Get-WmiObject -Class Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction Stop
    return [double]$counter.PercentProcessorTime
  } catch { return $null }
}

function Wait-ForQuietComputer {
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $quietSamples = 0
  Write-RunLog 'Waiting briefly for a quieter moment before testing.'
  while ($watch.Elapsed.TotalMinutes -lt $QuietWaitMinutes -and (Get-RemainingSeconds) -gt 0) {
    $busy = Get-ProcessorBusyPercent
    if ($null -eq $busy) {
      Write-RunLog 'Processor load is unavailable; continuing without more waiting.'
      return
    }
    if ($busy -lt $QuietCpuPercent) { $quietSamples++ } else { $quietSamples = 0 }
    if ($quietSamples -ge 2) {
      Write-RunLog "Processor load is below $QuietCpuPercent percent; starting tests."
      return
    }
    $seconds = [Math]::Min(15, [Math]::Max(1, (Get-RemainingSeconds)))
    Start-Sleep -Seconds $seconds
  }
  Write-RunLog 'The quiet wait reached its limit; starting tests anyway.'
}

function Install-Dependencies {
  $lockFile = Join-Path $script:Clone 'package-lock.json'
  if (-not (Test-Path -LiteralPath $lockFile)) { throw 'package-lock.json is missing.' }
  $marker = Join-Path $script:Clone 'node_modules\.windows-tests-lock-sha256'
  $wanted = (Get-FileHash -LiteralPath $lockFile -Algorithm SHA256).Hash
  $installed = ''
  if (Test-Path -LiteralPath $marker) {
    try { $installed = (Get-Content -LiteralPath $marker -Raw).Trim() } catch {}
  }
  if ($installed -eq $wanted -and (Test-Path -LiteralPath (Join-Path $script:Clone 'node_modules'))) {
    Write-RunLog 'Dependencies are unchanged; npm ci is not needed.'
    return
  }
  Write-RunLog 'Installing dependencies with npm ci.'
  $result = Invoke-OwnedProcess -FilePath $script:Npm -ArgumentList @('ci', '--no-audit', '--no-fund') -WorkingDirectory $script:Clone -TimeoutSeconds $NpmTimeoutSeconds
  if ($result.ExitCode -ne 0) {
    Assert-TimeRemaining
    throw "npm ci failed with exit code $($result.ExitCode)."
  }
  Set-Content -LiteralPath $marker -Value $wanted -Encoding ASCII
}

function Invoke-TestSuite {
  $testDirectory = Join-Path $script:Clone 'test'
  $files = @(Get-ChildItem -LiteralPath $testDirectory -Filter '*.test.js' -File | Sort-Object Name)
  if ($files.Count -eq 0) { throw 'No test files were found.' }
  $failed = @()
  $repeated = @()

  Write-RunLog "First try: $($files.Count) test files, one at a time."
  foreach ($file in $files) {
    Assert-TimeRemaining
    $relative = 'test/' + $file.Name
    $result = Invoke-OwnedProcess -FilePath $script:Node -ArgumentList @('--import', './test/fixtures/test-env.mjs', '--test', '--test-concurrency=1', $relative) -WorkingDirectory $script:Clone -TimeoutSeconds $TestFileTimeoutSeconds
    if ($result.ExitCode -eq 0) {
      Write-RunLog "PASS $relative"
    } else {
      $failed += $relative
      Write-RunLog "FAIL $relative (first try, exit code $($result.ExitCode))"
    }
  }

  $tryNumber = 2
  while ($failed.Count -gt 0 -and $tryNumber -le $MaximumTries) {
    Assert-TimeRemaining
    Write-RunLog "Try ${tryNumber}: only failed files, one at a time: $($failed -join ', ')"
    $stillFailed = @()
    foreach ($relative in $failed) {
      Assert-TimeRemaining
      $result = Invoke-OwnedProcess -FilePath $script:Node -ArgumentList @('--import', './test/fixtures/test-env.mjs', '--test', '--test-concurrency=1', $relative) -WorkingDirectory $script:Clone -TimeoutSeconds $TestFileTimeoutSeconds
      if ($result.ExitCode -eq 0) {
        $repeated += $relative
        Write-RunLog "PASS $relative (try $tryNumber)"
      } else {
        $stillFailed += $relative
        Write-RunLog "FAIL $relative (try $tryNumber, exit code $($result.ExitCode))"
      }
    }
    $failed = $stillFailed
    $tryNumber++
  }

  return [pscustomobject]@{
    Total = $files.Count
    Failed = @($failed)
    Repeated = @($repeated)
  }
}

function Initialize-Clone {
  if (-not (Test-Path -LiteralPath $script:Clone)) {
    Write-RunLog 'Creating the private test clone.'
    $result = Invoke-OwnedProcess -FilePath $script:Git -ArgumentList @('clone', '--no-checkout', $CloneUrl, $script:Clone) -WorkingDirectory $script:StateRoot -TimeoutSeconds 600
    if ($result.ExitCode -ne 0) { throw "git clone failed with exit code $($result.ExitCode)." }
  }
  $remote = Invoke-GitChecked @('remote', 'get-url', 'origin')
  if ($remote.TrimEnd('/') -ine $CloneUrl) { throw 'The test clone has an unexpected origin URL.' }
}

function Prepare-Candidate($Candidate) {
  Write-RunLog "Fetching $($Candidate.Label) at $($Candidate.Sha)."
  [void](Invoke-GitChecked @('fetch', '--no-tags', 'origin', $Candidate.Ref))
  $actual = (Invoke-GitChecked @('rev-parse', 'FETCH_HEAD')).ToLowerInvariant()
  if ($actual -ne $Candidate.Sha) {
    Write-RunLog "$($Candidate.Label) moved while it was being fetched; leaving it for the next look."
    return $false
  }
  [void](Invoke-GitChecked @('reset', '--hard'))
  [void](Invoke-GitChecked @('clean', '-fd'))
  [void](Invoke-GitChecked @('checkout', '--force', '--detach', $Candidate.Sha))
  [void](Invoke-GitChecked @('clean', '-fd'))
  $checkedOut = (Invoke-GitChecked @('rev-parse', 'HEAD')).ToLowerInvariant()
  if ($checkedOut -ne $Candidate.Sha) { throw 'The checked-out commit does not match the requested commit.' }
  return $true
}

function Test-Candidate($Candidate) {
  $pending = $false
  $statusKnown = $false
  try {
    $existingStatus = Get-TerminalCommitStatus $Candidate.Sha
    $statusKnown = $true
    if ($existingStatus) {
      Write-RunLog "$($Candidate.Label) $($Candidate.Sha.Substring(0, 7)) already has a Windows test result."
      return $null
    }
    if (-not (Prepare-Candidate $Candidate)) { return $null }
    Set-CommitStatus -Sha $Candidate.Sha -State 'pending' -Description 'Windows tests are running.'
    $pending = $true
    Install-Dependencies
    $tests = Invoke-TestSuite
    if ($tests.Failed.Count -gt 0) {
      $state = 'failure'
      $description = "$($tests.Failed.Count) test file(s) failed after $MaximumTries tries on Windows."
    } else {
      $state = 'success'
      $description = "Passed $($tests.Total) test files on Windows."
      if ($tests.Repeated.Count -gt 0) {
        $description = "Passed $($tests.Total) test files; $($tests.Repeated.Count) needed a repeat."
      }
    }
    Set-CommitStatus -Sha $Candidate.Sha -State $state -Description $description
    $result = [pscustomobject]@{
      Finished = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
      Label = $Candidate.Label
      Sha = $Candidate.Sha
      State = $state
      Summary = $description
      FailedFiles = @($tests.Failed)
      RepeatedFiles = @($tests.Repeated)
      Log = [IO.Path]::GetFileName($script:LogPath)
    }
    Save-Result $result
    Write-RunLog "$($Candidate.Label): $description"
    if ($tests.Repeated.Count -gt 0) { Write-RunLog "Passed after a repeat: $($tests.Repeated -join ', ')" }
    if ($tests.Failed.Count -gt 0) { Write-RunLog "Still failing: $($tests.Failed -join ', ')" }
    return $result
  } catch {
    Write-RunLog "ERROR testing $($Candidate.Label): $($_.Exception.Message)"
    $description = 'Windows tests could not finish; run the local status command for details.'
    if ($statusKnown) {
      try {
        Set-CommitStatus -Sha $Candidate.Sha -State 'error' -Description $description
      } catch {
        Write-RunLog 'The error status could not be sent to GitHub; this commit will be tried again.'
      }
    } else {
      Write-RunLog 'The existing status could not be read, so no commit status was changed.'
    }
    $result = [pscustomobject]@{
      Finished = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
      Label = $Candidate.Label
      Sha = $Candidate.Sha
      State = 'error'
      Summary = $description
      FailedFiles = @()
      RepeatedFiles = @()
      Log = [IO.Path]::GetFileName($script:LogPath)
    }
    Save-Result $result
    return $result
  } finally {
    if ($pending) { Write-RunLog "Finished looking at $($Candidate.Label)." }
  }
}

function Enter-RunLock {
  try {
    $script:LockStream = [System.IO.File]::Open($script:LockPath, [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    return $true
  } catch [System.IO.IOException] {
    Write-Host 'Another Windows test run is already working; nothing to do.'
    return $false
  }
}

function Invoke-RunLook {
  New-Item -ItemType Directory -Force -Path $script:StateRoot, $script:LogDirectory | Out-Null
  if (-not (Enter-RunLock)) { return }
  $script:LogPath = Join-Path $script:LogDirectory ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N') + '.log')
  $script:OverallDeadline = (Get-Date).AddMinutes($OverallMinutes)
  try {
    try { (Get-Process -Id $PID).PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal } catch {}
    Write-RunLog 'Starting one look for Subcrew commits that need Windows tests.'
    Test-Prerequisites
    Initialize-Clone
    $candidates = @(Get-Candidates)
    $seen = @{}
    $needed = @()
    foreach ($candidate in $candidates) {
      if ($seen.ContainsKey($candidate.Sha)) { continue }
      $seen[$candidate.Sha] = $true
      if (-not (Get-TerminalCommitStatus $candidate.Sha)) { $needed += $candidate }
    }
    if ($needed.Count -eq 0) {
      Write-RunLog 'Nothing new to test.'
      Write-LastLook 'Nothing new to test.'
      return
    }

    Wait-ForQuietComputer
    $outcomes = @()
    foreach ($candidate in $needed) {
      if ((Get-RemainingSeconds) -le 0) {
        Write-RunLog 'The overall time limit was reached; remaining commits stay queued for the next look.'
        break
      }
      $outcome = Test-Candidate $candidate
      if ($null -ne $outcome) { $outcomes += $outcome }
    }
    if ($outcomes.Count -eq 0) {
      Write-LastLook 'Nothing new was tested; a pull request moved or another result arrived first.'
    } else {
      $passed = @($outcomes | Where-Object { $_.State -eq 'success' }).Count
      $failed = @($outcomes | Where-Object { $_.State -eq 'failure' }).Count
      $errors = @($outcomes | Where-Object { $_.State -eq 'error' }).Count
      Write-LastLook "Checked $($outcomes.Count) commit(s): $passed passed, $failed failed, $errors could not finish."
    }
  } catch {
    Write-RunLog "ERROR: $($_.Exception.Message)"
    Write-LastLook 'The look could not finish. See the newest local log.'
    throw
  } finally {
    foreach ($process in @($script:OwnedProcesses)) { Stop-OwnedProcess $process }
    $script:OwnedProcesses.Clear()
    if ($null -ne $script:LockStream) { $script:LockStream.Dispose(); $script:LockStream = $null }
    Remove-OldLogs
  }
}

function Install-Task {
  New-Item -ItemType Directory -Force -Path $script:StateRoot | Out-Null
  Test-Prerequisites
  $installedScript = Join-Path $script:StateRoot 'windows-tests.ps1'
  if ([IO.Path]::GetFullPath($PSCommandPath) -ine [IO.Path]::GetFullPath($installedScript)) {
    Copy-Item -LiteralPath $PSCommandPath -Destination $installedScript -Force
  }
  $powerShell = Join-Path $PSHOME 'powershell.exe'
  $action = New-ScheduledTaskAction -Execute $powerShell -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $installedScript + '" run')
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
  $settings = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -DisallowStartIfOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes ($OverallMinutes + 15))
  $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Tests Subcrew main and eligible pull requests on Windows.' -Force | Out-Null
  Write-Host 'Installed: Windows tests look every 15 minutes, hidden, one at a time, and never start on battery.'
  Write-Host "The installed runner is $installedScript"
}

function Uninstall-Task {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host 'Automatic Windows tests are off. The clone and the last 20 logs remain for troubleshooting.'
}

function Test-RunActive {
  if (-not (Test-Path -LiteralPath $script:LockPath)) { return $false }
  try {
    $stream = [System.IO.File]::Open($script:LockPath, [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    $stream.Dispose()
    return $false
  } catch [System.IO.IOException] { return $true } catch { return $false }
}

function Show-Status {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $task) {
    Write-Host 'Automatic checks: not installed.'
  } else {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host 'Automatic checks: installed, every 15 minutes, hidden, never starting on battery.'
    if ($null -ne $info -and $info.NextRunTime) { Write-Host "Next look: $($info.NextRunTime)" }
  }
  if (Test-RunActive) { Write-Host 'A Windows test run is working now.' }
  if (Test-Path -LiteralPath $script:LastLookPath) {
    Write-Host "Last look: $((Get-Content -LiteralPath $script:LastLookPath -Raw -Encoding UTF8).Trim())"
  }
  $results = @(Get-SavedResults)
  if ($results.Count -eq 0) {
    Write-Host 'No Windows test results have been saved yet.'
    return
  }
  $last = $results[-1]
  Write-Host "Last result: $($last.Finished) - $($last.Label) $($last.Sha.Substring(0, 7)) - $($last.Summary)"
  if (@($last.FailedFiles).Count -gt 0) { Write-Host "Failed files: $(@($last.FailedFiles) -join ', ')" }
  if (@($last.RepeatedFiles).Count -gt 0) { Write-Host "Passed after a repeat: $(@($last.RepeatedFiles) -join ', ')" }
  Write-Host 'Recent results:'
  foreach ($result in @($results | Select-Object -Last 10)) {
    Write-Host "  $($result.Finished) $($result.Label) $($result.Sha.Substring(0, 7)): $($result.State) - $($result.Summary)"
  }
}

if ($MyInvocation.InvocationName -eq '.') { return }

try {
  if ($env:OS -ne 'Windows_NT') { throw 'This script runs on Windows PowerShell 5.1 or later.' }
  Initialize-Paths
  switch ($Command) {
    'run' { Invoke-RunLook }
    'install' { Install-Task }
    'uninstall' { Uninstall-Task }
    'status' { Show-Status }
  }
} catch {
  Write-Host "ERROR: $($_.Exception.Message)"
  exit 1
}
