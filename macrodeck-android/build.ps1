param(
    [string]$SdkRoot = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$Platform = "android-34",
    [string]$BuildTools = "34.0.0"
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BuildDir = Join-Path $ProjectDir "build"
$GenDir = Join-Path $BuildDir "gen"
$ClassesDir = Join-Path $BuildDir "classes"
$DexDir = Join-Path $BuildDir "dex"
$ResZip = Join-Path $BuildDir "res.zip"
$UnalignedApk = Join-Path $BuildDir "app-unaligned.apk"
$AlignedApk = Join-Path $BuildDir "app-aligned.apk"
$SignedApk = Join-Path $BuildDir "MacroDeckCompanion.apk"
$Keystore = Join-Path $BuildDir "debug.keystore"

$AndroidJar = Join-Path $SdkRoot "platforms\$Platform\android.jar"
$BtDir = Join-Path $SdkRoot "build-tools\$BuildTools"
$Aapt2 = Join-Path $BtDir "aapt2.exe"
$D8 = Join-Path $BtDir "d8.bat"
$ZipAlign = Join-Path $BtDir "zipalign.exe"
$ApkSigner = Join-Path $BtDir "apksigner.bat"

foreach ($tool in @($AndroidJar, $Aapt2, $D8, $ZipAlign, $ApkSigner)) {
    if (-not (Test-Path $tool)) {
        throw "Missing required Android SDK file: $tool"
    }
}

if (Test-Path $BuildDir) {
    Get-ChildItem $BuildDir -Exclude "debug.keystore" | Remove-Item -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $GenDir, $ClassesDir, $DexDir | Out-Null

Write-Host "[1/6] Compiling resources with aapt2..."
& $Aapt2 compile --dir (Join-Path $ProjectDir "res") -o $ResZip
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

Write-Host "[2/6] Linking resources and generating R.java..."
& $Aapt2 link -I $AndroidJar `
    --manifest (Join-Path $ProjectDir "AndroidManifest.xml") `
    --java $GenDir `
    -o $UnalignedApk `
    $ResZip `
    --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[3/6] Compiling Java sources..."
$JavaFiles = @(
    Get-ChildItem (Join-Path $ProjectDir "src") -Recurse -Filter "*.java" | ForEach-Object { $_.FullName }
    Get-ChildItem $GenDir -Recurse -Filter "*.java" | ForEach-Object { $_.FullName }
)
& javac -encoding UTF-8 --release 11 -cp $AndroidJar -d $ClassesDir @JavaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "[4/6] Converting bytecode to DEX with d8..."
$ClassFiles = Get-ChildItem $ClassesDir -Recurse -Filter "*.class" | ForEach-Object { $_.FullName }
& $D8 --lib $AndroidJar --min-api 24 --output $DexDir @ClassFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

Write-Host "[5/6] Packaging classes.dex and aligning APK..."
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($UnalignedApk, [System.IO.Compression.ZipArchiveMode]::Update)
$dexEntry = $zip.GetEntry("classes.dex")
if ($dexEntry) { $dexEntry.Delete() }
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $DexDir "classes.dex"), "classes.dex", [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
$zip.Dispose()

& $ZipAlign -f 4 $UnalignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] Signing APK..."
if (-not (Test-Path $Keystore)) {
    & keytool -genkeypair -v -keystore $Keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=MacroDeck Companion,O=Local,C=US" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "keytool failed" }
}
& $ApkSigner sign --ks $Keystore --ks-pass pass:android --key-pass pass:android --out $SignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }

& $ApkSigner verify --print-certs $SignedApk | Out-Null
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

$sizeKB = [math]::Round((Get-Item $SignedApk).Length / 1KB, 1)
Write-Host "SUCCESS: Built $SignedApk ($sizeKB KB)"
