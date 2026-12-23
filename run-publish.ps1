# 자동 게시 래퍼: 날짜별 로그 + 중복 실행 잠금.
# 로그 마커는 인코딩 문제를 피하려고 영문으로 쓴다 (PS5.1은 BOM 없는 UTF-8 스크립트의 한글을 깨뜨린다).
param(
    # 0(기본값)이면 항상 게시(기존 6개 시간대 작업 동작 그대로).
    # 양수면 마지막 게시가 이 분(分) 안이면 건너뛴다(로그온 시 1회 작업 전용).
    [int]$MinFreshMinutes = 0
)

$date = Get-Date -Format "yyyyMMdd"
$logFile = "C:\Codeproject\Workspace\beanpick\output\auto-publish-$date.log"
$lockFile = "C:\Codeproject\Workspace\beanpick\output\auto-publish.lock.json"
$maxRunSeconds = 5400
Set-Location "C:\Codeproject\Workspace\beanpick"

function Write-Marker($text) {
    "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $text" | Out-File -FilePath $logFile -Append -Encoding utf8
}

function Get-LastPublishMinutesAgo {
    # docs/products.json의 마지막 커밋 시각을 "최근 게시 시각"으로 본다(이 저장소의 게시 방식과 동일).
    try {
        $iso = & git log -1 --format=%cI -- docs/products.json 2>$null
        if (-not $iso) { return $null }
        return ((Get-Date) - ([datetimeoffset]$iso).LocalDateTime).TotalMinutes
    } catch {
        return $null
    }
}

if ($MinFreshMinutes -gt 0) {
    $minutesAgo = Get-LastPublishMinutesAgo
    if ($minutesAgo -ne $null -and $minutesAgo -lt $MinFreshMinutes) {
        Write-Marker "SKIP: fresh within ${MinFreshMinutes}m (last publish $([int]$minutesAgo)m ago, logon check)"
        exit 0
    }
}

function Read-LockInfo {
    if (-not (Test-Path $lockFile)) { return $null }
    try {
        return Get-Content -Raw -Path $lockFile | ConvertFrom-Json
    } catch {
        return $null
    }
}

function Get-ProcessSnapshot($processId) {
    try {
        $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction Stop
        if (-not $processInfo) { return $null }
        return [ordered]@{
            createdAt = ([datetime]$processInfo.CreationDate).ToString("o")
            commandLine = [string]$processInfo.CommandLine
        }
    } catch {
        return $null
    }
}

function Write-LockInfo($childPid) {
    $wrapperSnapshot = Get-ProcessSnapshot $PID
    $childSnapshot = $null
    if ($childPid) {
        $childSnapshot = Get-ProcessSnapshot $childPid
    }

    $info = [ordered]@{
        pid = $PID
        pidCreatedAt = $wrapperSnapshot.createdAt
        pidCommandLine = $wrapperSnapshot.commandLine
        childPid = $childPid
        childCreatedAt = $childSnapshot.createdAt
        childCommandLine = $childSnapshot.commandLine
        startedAt = (Get-Date).ToString("o")
        maxRunSeconds = $maxRunSeconds
    }
    $info | ConvertTo-Json | Out-File -FilePath $lockFile -Encoding utf8
}

function Test-LockProcessIdentity($processId, $expectedCreatedAt, $expectedCommandLine, $requiredText) {
    $snapshot = Get-ProcessSnapshot $processId
    if (-not $snapshot -or -not $expectedCreatedAt -or -not $expectedCommandLine) {
        return $false
    }

    try {
        $ageDeltaSeconds = [Math]::Abs((([datetime]$snapshot.createdAt) - ([datetime]$expectedCreatedAt)).TotalSeconds)
        if ($ageDeltaSeconds -gt 5) { return $false }
    } catch {
        return $false
    }

    if ($snapshot.commandLine -ne $expectedCommandLine) { return $false }
    if ($requiredText -and $snapshot.commandLine -notlike "*$requiredText*") { return $false }
    return $true
}

function Stop-ProcessTree($processId, $reason) {
    Write-Marker "${reason}: stopping process tree pid=$processId"
    & taskkill.exe /PID $processId /T /F 2>&1 | Out-File -FilePath $logFile -Append -Encoding utf8
}

function Get-LockAgeSeconds($lockInfo) {
    if (-not $lockInfo -or -not $lockInfo.startedAt) { return 0 }
    try {
        return ((Get-Date) - ([datetime]$lockInfo.startedAt)).TotalSeconds
    } catch {
        return 0
    }
}

function Get-LiveLockProcessId($lockInfo) {
    if (-not $lockInfo) { return $null }
    if ($lockInfo.childPid -and (Test-LockProcessIdentity ([int]$lockInfo.childPid) $lockInfo.childCreatedAt $lockInfo.childCommandLine "npm.cmd run iphone:snapshot:publish")) {
        return [int]$lockInfo.childPid
    }
    if ($lockInfo.pid -and (Test-LockProcessIdentity ([int]$lockInfo.pid) $lockInfo.pidCreatedAt $lockInfo.pidCommandLine "run-publish.ps1")) {
        return [int]$lockInfo.pid
    }
    return $null
}

# 게시가 며칠씩 조용히 멈춰 있던 일을 막는다(2026-07~08에 350시간 방치). 외부로 보내지 않고 이 PC에만 알림을 띄운다.
function Show-PublishAlert($title, $text) {
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
        $lines = $xml.GetElementsByTagName("text")
        $lines.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null
        $lines.Item(1).AppendChild($xml.CreateTextNode($text)) | Out-Null
        $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
        $toast.Tag = "beanpick-publish"  # 새 알림이 이전 알림을 대신한다.
        $powershellAppId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($powershellAppId).Show($toast)
        Write-Marker "ALERT: $title / $text"
    } catch {
        Write-Marker "ALERT FAILED: $($_.Exception.Message)"
    }
}

function Get-PublishStreak {
    # 최근 2주 로그의 END 기록만으로 연속 실패 수와 마지막 성공 시각을 센다. 상태 파일은 따로 두지 않는다.
    $files = Get-ChildItem -Path (Split-Path $logFile) -Filter "auto-publish-2*.log" | Sort-Object Name | Select-Object -Last 14
    $ends = @($files | ForEach-Object { Select-String -LiteralPath $_.FullName -Encoding UTF8 -Pattern '^\[(.+?)\] END auto-publish \(exit (-?\d+)\)' })
    $failures = 0
    for ($i = $ends.Count - 1; $i -ge 0; $i--) {
        if ($ends[$i].Matches[0].Groups[2].Value -eq "0") {
            return @{ Failures = $failures; LastSuccess = $ends[$i].Matches[0].Groups[1].Value }
        }
        $failures++
    }
    return @{ Failures = $failures; LastSuccess = $null }
}

function Send-PublishAlertIfNeeded($exitCode, $outputLines) {
    if ($exitCode -ne 0) {
        $streak = Get-PublishStreak
        if ($streak.Failures -lt 2) { return }
        $lastSuccess = if ($streak.LastSuccess) { $streak.LastSuccess.Substring(5, 11) } else { "2주 안에 없음" }
        $reason = $outputLines | Where-Object { $_ -match '중단했습니다|게시 실패|초과됐습니다' } | Select-Object -Last 1
        if (-not $reason) { $reason = "종료 코드 $exitCode" }
        Show-PublishAlert "빈픽 게시 $($streak.Failures)회 연속 실패" "마지막 성공: $lastSuccess. $reason"
        return
    }
    # 7일을 넘기면 전체 게시가 멈추므로 이틀째부터 미리 알린다.
    $stale = @($outputLines | ForEach-Object {
        if ($_ -match '\[beanpick:substituted\] (.+) status=\S+ ageHours=(\d+)' -and [int]$Matches[2] -ge 48) {
            "$($Matches[1]) $([Math]::Floor([int]$Matches[2] / 24))일째"
        }
    })
    if ($stale.Count -gt 0) {
        Show-PublishAlert "빈픽 판매처 갱신 안 됨" "$($stale -join ', ') 이전 자료로 게시 중입니다. 7일을 넘으면 전체 게시가 멈춥니다."
    }
}

# PC가 꺼져 있다 켜지면 밀린 작업들이 동시에 발화한다. 두 게시가 같이 돌면
# 네이버 수집이 서로 간섭해 데이터가 나빠지므로, 이미 실행 중이면 건너뛴다.
$mutex = New-Object System.Threading.Mutex($false, "Global\BeanPickAutoPublish")
$acquired = $false
try { $acquired = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $acquired = $true }
if (-not $acquired) {
    $lockInfo = Read-LockInfo
    $lockAgeSeconds = Get-LockAgeSeconds $lockInfo

    if ($lockInfo -and $lockInfo.pid -and $lockAgeSeconds -gt $maxRunSeconds) {
        $liveLockProcessId = Get-LiveLockProcessId $lockInfo
        if ($liveLockProcessId) {
            Stop-ProcessTree $liveLockProcessId "STALE LOCK age=$([int]$lockAgeSeconds)s"
            Start-Sleep -Seconds 3
        } else {
            Write-Marker "STALE LOCK age=$([int]$lockAgeSeconds)s: recorded process is not alive"
        }

        try {
            $acquired = $mutex.WaitOne(30000)
        } catch [System.Threading.AbandonedMutexException] {
            $acquired = $true
        }
    }

    if (-not $acquired) {
        Write-Marker "SKIP: another publish is already running"
        exit 0
    }
}

$existingLockInfo = Read-LockInfo
$existingLockAgeSeconds = Get-LockAgeSeconds $existingLockInfo
$existingLockProcessId = Get-LiveLockProcessId $existingLockInfo
if ($existingLockProcessId) {
    if ($existingLockAgeSeconds -gt $maxRunSeconds) {
        Stop-ProcessTree $existingLockProcessId "STALE ORPHAN age=$([int]$existingLockAgeSeconds)s"
        Start-Sleep -Seconds 3
    } else {
        Write-Marker "SKIP: previous publish process is still running pid=$existingLockProcessId"
        $mutex.ReleaseMutex() | Out-Null
        $mutex.Dispose()
        exit 0
    }
} elseif ($existingLockInfo) {
    Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
}

$exitCode = 0
$stdoutFile = $null
$stderrFile = $null
$exitCodeFile = $null
try {
    Write-Marker "START auto-publish"
    Write-LockInfo $null

    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $stdoutFile = "C:\Codeproject\Workspace\beanpick\output\auto-publish-$stamp-$PID.out.tmp"
    $stderrFile = "C:\Codeproject\Workspace\beanpick\output\auto-publish-$stamp-$PID.err.tmp"
    $exitCodeFile = "C:\Codeproject\Workspace\beanpick\output\auto-publish-$stamp-$PID.code.tmp"
    $publishCommand = "npm.cmd run iphone:snapshot:publish > `"$stdoutFile`" 2> `"$stderrFile`" & echo !ERRORLEVEL! > `"$exitCodeFile`""
    $process = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/d", "/v:on", "/s", "/c", $publishCommand `
        -NoNewWindow `
        -PassThru
    Write-LockInfo $process.Id

    $deadline = (Get-Date).AddSeconds($maxRunSeconds)
    while (-not $process.HasExited -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 5
        $process.Refresh()
    }

    if (-not $process.HasExited) {
        Write-Marker "TIMEOUT: auto-publish exceeded ${maxRunSeconds}s"
        Stop-ProcessTree $process.Id "TIMEOUT"
        $exitCode = 124
    } else {
        if ($exitCodeFile -and (Test-Path $exitCodeFile)) {
            try {
                $exitCode = [int](Get-Content -Path $exitCodeFile -First 1)
            } catch {
                $exitCode = 1
                Write-Marker "ERROR: failed to read publish exit code"
            }
        } else {
            $exitCode = 1
            Write-Marker "ERROR: publish exit code file missing"
        }
    }

    # PS5.1은 -Encoding을 안 주면 UTF-8 출력을 cp949로 읽어 한글이 깨진다.
    $outputLines = @()
    foreach ($file in @($stdoutFile, $stderrFile)) {
        if ($file -and (Test-Path $file)) { $outputLines += @(Get-Content -Path $file -Encoding UTF8) }
    }
    $outputLines | Out-File -FilePath $logFile -Append -Encoding utf8

    Write-Marker "END auto-publish (exit $exitCode)"
    Send-PublishAlertIfNeeded $exitCode $outputLines
} finally {
    if ($stdoutFile -and (Test-Path $stdoutFile)) { Remove-Item -LiteralPath $stdoutFile -Force -ErrorAction SilentlyContinue }
    if ($stderrFile -and (Test-Path $stderrFile)) { Remove-Item -LiteralPath $stderrFile -Force -ErrorAction SilentlyContinue }
    if ($exitCodeFile -and (Test-Path $exitCodeFile)) { Remove-Item -LiteralPath $exitCodeFile -Force -ErrorAction SilentlyContinue }
    if ($acquired) {
        Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
        $mutex.ReleaseMutex() | Out-Null
    }
    $mutex.Dispose()
}

exit $exitCode
