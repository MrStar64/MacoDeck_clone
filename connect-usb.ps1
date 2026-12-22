param(
    [int]$HttpPort = 8193,
    [int]$HttpsPort = 8194,
    [switch]$Watch
)

$ErrorActionPreference = "Stop"

function Ensure-Reverse {
    $devices = & adb devices 2>$null | Select-String -Pattern "\tdevice$"
    if (-not $devices) {
        return $false
    }
    $rev = (& adb reverse --list 2>$null) -join "`n"
    $hasHttp = $rev -match "tcp:$HttpPort\s+tcp:$HttpPort"
    $hasHttps = $rev -match "tcp:$HttpsPort\s+tcp:$HttpsPort"
    if (-not $hasHttp -or -not $hasHttps) {
        & adb shell svc usb setScreenUnlockedFunctions mtp 2>$null | Out-Null
        & adb reverse "tcp:$HttpPort" "tcp:$HttpPort" | Out-Null
        & adb reverse "tcp:$HttpsPort" "tcp:$HttpsPort" | Out-Null
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Restored adb reverse tcp:$HttpPort and tcp:$HttpsPort"
        return $true
    }
    return $true
}

Write-Host "Checking connected Android device..."
if (-not (Ensure-Reverse)) {
    if (-not $Watch) {
        throw "No authorized Android device found. Enable USB debugging and accept the prompt on your phone."
    }
    Write-Host "Waiting for Android device..."
}

Write-Host "Active reverse tunnels:"
& adb reverse --list

Write-Host "Launching Macro Deck Companion on phone..."
& adb shell am start -n "com.local.macrodeck.companion/.MainActivity" 2>$null | Out-Null
Write-Host "Done! USB mode connects to http://127.0.0.1:$HttpPort/"

if ($Watch) {
    Write-Host "Keepalive watch active (auto-restores adb reverse after sleep). Press Ctrl+C to stop."
    while ($true) {
        Start-Sleep -Seconds 3
        try {
            Ensure-Reverse | Out-Null
        } catch {
            # Device disconnected/asleep; keep polling
        }
    }
}
