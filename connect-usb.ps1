param(
    [int]$HttpPort = 8193,
    [int]$HttpsPort = 8194
)

$ErrorActionPreference = "Stop"

Write-Host "Checking connected Android device..."
$devices = & adb devices | Select-String -Pattern "\tdevice$"
if (-not $devices) {
    throw "No authorized Android device found. Enable USB debugging and accept the prompt on your phone."
}

Write-Host "Setting up adb reverse tunnels (tcp:$HttpPort and tcp:$HttpsPort)..."
& adb reverse "tcp:$HttpPort" "tcp:$HttpPort"
& adb reverse "tcp:$HttpsPort" "tcp:$HttpsPort"

Write-Host "Active reverse tunnels:"
& adb reverse --list

Write-Host "Launching Macro Deck Companion on phone..."
& adb shell am start -n "com.local.macrodeck.companion/.MainActivity"
Write-Host "Done! USB mode connects to http://127.0.0.1:$HttpPort/"
