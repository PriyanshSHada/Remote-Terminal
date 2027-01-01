param(
    [switch]$Confirmed
)

$ErrorActionPreference = 'Stop'

$installerFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'RemoteTerminal-*-win-x64.exe' -File)
if ($installerFiles.Count -ne 1) {
    throw 'Place exactly one RemoteTerminal-*-win-x64.exe beside this script.'
}

if (-not $Confirmed) {
    $answer = Read-Host "Install Remote Terminal and start it minimized? Login startup follows the agent's saved setting. [y/N]"
    if ($answer -notin @('y', 'Y', 'yes', 'Yes', 'YES')) {
        Write-Host 'Installation cancelled.'
        exit 1
    }
}

$isAdministrator = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdministrator) {
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Confirmed')
    $elevatedScript = Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    if ($elevatedScript.ExitCode -ne 0) {
        throw "The elevated installer script failed with exit code $($elevatedScript.ExitCode)."
    }
    exit 0
}

$installer = $installerFiles[0].FullName
$installProcess = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
if ($installProcess.ExitCode -ne 0) {
    throw "The installer failed with exit code $($installProcess.ExitCode)."
}

$appEntry = Get-ChildItem -Path @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
) -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue } |
    Where-Object { $_.DisplayName -eq 'Remote Terminal' } |
    Select-Object -First 1

$appExecutable = $null
if ($appEntry.InstallLocation) {
    $candidate = Join-Path $appEntry.InstallLocation 'Remote Terminal.exe'
    if (Test-Path -LiteralPath $candidate) {
        $appExecutable = $candidate
    }
}
if (-not $appExecutable -and $appEntry.DisplayIcon -match '^"?(?<path>.*?\.exe)"?(?:,.*)?$') {
    if (Test-Path -LiteralPath $Matches.path) {
        $appExecutable = $Matches.path
    }
}
if (-not $appExecutable) {
    throw 'The app installed, but its executable could not be located in the uninstall registry entry.'
}

$runningAgent = Get-Process -Name 'Remote Terminal' -ErrorAction SilentlyContinue
if (-not $runningAgent) {
    Start-Process -FilePath $appExecutable -ArgumentList '--start-minimized'
}

Write-Host 'Remote Terminal is installed and starts minimized. Check its tray icon for status; login startup follows the saved setting.'
