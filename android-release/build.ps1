param(
  [switch]$InitializeOnly
)

$ErrorActionPreference = 'Stop'

$releaseDir = $PSScriptRoot
$secretsPath = 'C:\Users\retha\CashTrackProRelease\signing-secrets.json'

if (-not (Test-Path $secretsPath)) {
  throw "Signing secrets not found at $secretsPath"
}

$secrets = Get-Content $secretsPath -Raw | ConvertFrom-Json

$env:JAVA_HOME = 'C:\Users\retha\scoop\apps\openjdk17\current'
$env:ANDROID_HOME = 'C:\Users\retha\scoop\apps\android-clt\current'

$bubblewrap = Get-Command bubblewrap -ErrorAction Stop
Write-Host "Bubblewrap: $($bubblewrap.Source)"

Set-Location $releaseDir

if (-not (Test-Path (Join-Path $releaseDir 'twa-manifest.json'))) {
  & bubblewrap init --manifest 'https://sruthi-cra.vercel.app/manifest.webmanifest'
  if ($LASTEXITCODE -ne 0) { throw 'Bubblewrap initialization failed.' }
}

if ($InitializeOnly) {
  Write-Host 'Bubblewrap project initialized.'
  exit 0
}

& bubblewrap build --skipSigning
if ($LASTEXITCODE -ne 0) { throw 'Bubblewrap build failed.' }

$unsigned = Get-ChildItem -Path $releaseDir -Filter '*-unsigned.apk' -Recurse | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $unsigned) {
  $unsigned = Get-ChildItem -Path $releaseDir -Filter '*.apk' -Recurse | Where-Object Name -NotMatch 'signed|aligned' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
if (-not $unsigned) { throw 'Unsigned APK was not produced.' }

$aligned = Join-Path $releaseDir 'app-release-aligned.apk'
$signed = Join-Path $releaseDir 'app-release-signed.apk'
$zipalign = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0\zipalign.exe'
$apksigner = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0\apksigner.bat'

& $zipalign '-f' 4 $unsigned.FullName $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed.' }

& $apksigner sign '--ks' $secrets.keystore '--ks-key-alias' $secrets.alias '--ks-pass' ('pass:' + $secrets.storePassword) '--key-pass' ('pass:' + $secrets.keyPassword) '--out' $signed $aligned
if ($LASTEXITCODE -ne 0) { throw 'APK signing failed.' }

& $apksigner verify '--verbose' '--print-certs' $signed
Write-Host "Signed APK: $signed"
