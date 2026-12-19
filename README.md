# Macro Deck Companion (Android — USB Debugging & Wi-Fi)

A lightweight, ad-free, trial-free Android companion app for **Macro Deck 3.x** that connects to your PC over **USB debugging (`adb reverse`)** or **local Wi-Fi**, with smooth GPU-accelerated horizontal page swiping and icon caching.

## Features
- **Auto / USB / Wi-Fi Modes**
  - **USB**: Connects to `127.0.0.1:8193` (or `8194` HTTPS) via `adb reverse`.
  - **Wi-Fi**: Connects directly to your PC's LAN IP over local Wi-Fi.
  - **Auto**: Probes USB first and falls back to Wi-Fi automatically.
- **Smooth Page Swiping (Bounded)**:
  - 1-finger swipe left/right switches between folders/pages (no infinite wrap-around; rubber-band bounce at the first and last page).
  - 2-finger swipe left/right switches between profiles.
  - Pure GPU-composited `translate3d` slide transitions without fade flicker.
- **Fast Icon Caching**:
  - 24 MB in-memory `LruCache` + persistent disk cache for versioned `/api/ui/resources/...` assets, plus background icon preloading.
- **Optional HTTPS with Local CA Pinning**:
  - Fetch, inspect SHA-256 fingerprint, and pin your PC's Macro Deck Local CA certificate for port `8194`.
- **Deck Display Options**:
  - Fullscreen immersive mode, keep screen awake, orientation lock (`Auto` / `Landscape` / `Portrait`), draggable corner `USB`/`WI-FI` menu pill, and quick page/profile switcher.

## Project Structure
- `macrodeck-android/` — Native Android source (`MainActivity.java`, `MacroDeckClient.java`, `res/raw/md_nav_bridge.js`, layouts, drawables, `build.ps1`)
- `connect-usb.ps1` / `connect-usb.bat` — Sets up `adb reverse tcp:8193 tcp:8193` and `tcp:8194 tcp:8194` and launches the app on a connected phone.

## Building & Installing

### Prerequisites
- Java JDK 11+ (`javac`, `keytool`)
- Android SDK (`platforms/android-34`, `build-tools/34.0.0`) at `%LOCALAPPDATA%\Android\Sdk` (or pass `-SdkRoot`)
- `adb` (Android Platform Tools) with USB Debugging enabled on your phone

### Build APK
```powershell
powershell -ExecutionPolicy Bypass -File .\macrodeck-android\build.ps1
```
Output: `macrodeck-android/build/MacroDeckCompanion.apk`

### Install & Connect via USB
```powershell
adb install -r .\macrodeck-android\build\MacroDeckCompanion.apk
.\connect-usb.bat
```
