param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [ValidateSet('Watch','Enable','Disable','Once')][string]$Mode = 'Watch'
)

$ErrorActionPreference = 'Stop'
if (-not [IO.Path]::IsPathFullyQualified($InstallRoot) -or $InstallRoot -match '^(?i:e:|\\\\)') {
    throw '派板安装目录必须是本机绝对路径。'
}
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
$program = Join-Path $InstallRoot 'program'
$shell = Join-Path $InstallRoot 'runtime/powershell/pwsh.exe'
$launcher = Join-Path $program 'scripts/installed-launch.ps1'
$listener = Join-Path $InstallRoot 'paiban-autostart.ps1'
$settings = Get-Content -LiteralPath (Join-Path $InstallRoot 'paiban-launch.json') -Raw | ConvertFrom-Json
if ($settings.version -ne 1 -or $settings.id -cnotmatch '^[a-f0-9]{32}$' -or $settings.port -lt 1024 -or $settings.port -gt 65535) {
    throw '派板启动设置无效。'
}
$startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
$shortcut = Join-Path $startup "派板随 Codex 启动-$($settings.id).lnk"
$listenerArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $listener + '" -InstallRoot "' + $InstallRoot + '"'

if ($Mode -in 'Enable','Disable') {
    $wsh = New-Object -ComObject WScript.Shell
    $link = $wsh.CreateShortcut($shortcut)
    if ([IO.File]::Exists($shortcut) -and ($link.TargetPath -ine $shell -or $link.Arguments -cne $listenerArgs)) {
        throw '同名 Windows 启动项指向其他程序，未修改。'
    }
    if ($Mode -eq 'Disable') {
        if ([IO.File]::Exists($shortcut)) { [IO.File]::Delete($shortcut) }
        return
    }
    $currentProgram = Split-Path -Parent $PSScriptRoot
    $slots = Join-Path $InstallRoot 'versions'
    $relative = [IO.Path]::GetRelativePath($slots, $currentProgram)
    if ($currentProgram -ine $program -and $relative -notmatch '^v\d+\.\d+\.\d+[/\\]program$') {
        throw '启动项须由对应安装版启用。'
    }
    $node = Join-Path $InstallRoot 'runtime/node/node.exe'
    & $node (Join-Path $currentProgram 'scripts/check-installed.mjs') $currentProgram
    if ($LASTEXITCODE -ne 0) { throw '派板程序校验失败。' }
    if (![IO.File]::Exists($listener)) {
        [IO.File]::Copy($PSCommandPath, $listener)
    } elseif ((Get-FileHash -LiteralPath $listener).Hash -ne (Get-FileHash -LiteralPath $PSCommandPath).Hash) {
        throw '安装目录中的派板启动脚本与此版本不同。'
    }
    if (![IO.File]::Exists($shortcut)) {
        $link.TargetPath = $shell
        $link.Arguments = $listenerArgs
        $link.WorkingDirectory = $InstallRoot
        $link.Description = '打开 Codex 桌面时在后台启动派板'
        $link.IconLocation = (Join-Path $program 'assets/paiban.ico') + ',0'
        $link.Save()
    }
    Start-Process -FilePath $shell -ArgumentList $listenerArgs -WorkingDirectory $InstallRoot -WindowStyle Hidden
    return
}

function Get-CodexDesktop {
    Get-CimInstance -ClassName Win32_Process -Filter $processFilter |
        Where-Object ExecutablePath -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+__2p2nqsd0c76g0\\app\\(?:ChatGPT|Codex)\.exe$' |
        Sort-Object CreationDate |
        Select-Object -First 1
}

function Start-PaibanForDesktop($desktop) {
    $health = $null
    try {
        $health = Invoke-RestMethod "http://127.0.0.1:$($settings.port)/api/service/health" -MaximumRedirection 0 -TimeoutSec 2
    } catch {}
    if ($health.launchId -ceq $settings.id) {
        return @{codexPid=$desktop.ProcessId;reused=$true}
    }
    $fallbackData = Join-Path $InstallRoot 'userdata'
    $parameters = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $launcher + '" -DataRoot "' + $fallbackData + '"'
    $child = Start-Process -FilePath $shell -ArgumentList $parameters -WorkingDirectory $InstallRoot -WindowStyle Hidden -PassThru
    return @{codexPid=$desktop.ProcessId;launcherPid=$child.Id;reused=$false}
}

$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$processFilter = "SessionId=$session AND (Name='ChatGPT.exe' OR Name='Codex.exe')"
if ($Mode -eq 'Once') {
    $desktop = Get-CodexDesktop
    if ($desktop) { Start-PaibanForDesktop $desktop | ConvertTo-Json -Compress }
    return
}

$mutex = [Threading.Mutex]::new($false, "Local\Paiban-Codex-Start-$($settings.id)")
$owns = $false
$source = 'PaibanCodexDesktopStart'
try {
    try { $owns = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owns = $true }
    if (!$owns -or ![IO.File]::Exists($shortcut)) { return }
    $query = "SELECT * FROM __InstanceCreationEvent WITHIN 2 WHERE TargetInstance ISA 'Win32_Process' AND TargetInstance.SessionId=$session AND (TargetInstance.Name='ChatGPT.exe' OR TargetInstance.Name='Codex.exe')"
    Register-CimIndicationEvent -Namespace root/cimv2 -Query $query -SourceIdentifier $source | Out-Null
    $previous = ''
    while ([IO.File]::Exists($shortcut) -and [IO.File]::Exists($launcher)) {
        $desktop = Get-CodexDesktop
        if ($desktop) {
            $key = "$($desktop.ProcessId):$($desktop.CreationDate.Ticks)"
            if ($key -ne $previous) {
                $previous = $key
                Start-PaibanForDesktop $desktop | Out-Null
            }
        }
        $event = Wait-Event -SourceIdentifier $source -Timeout 20
        if ($event) { Remove-Event -EventIdentifier $event.EventIdentifier }
    }
} finally {
    if ($owns) {
        Unregister-Event -SourceIdentifier $source -ErrorAction SilentlyContinue
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
}
