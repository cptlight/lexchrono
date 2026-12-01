param(
  [string]$Version = "2.5.29.0",
  [string]$Configuration = "release"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $root "msix\staging"
$output = Join-Path $root "msix\output"
$exe = Join-Path $root "src-tauri\target\$Configuration\lexchrono.exe"

if (-not (Test-Path $exe)) {
  throw "Windows executable not found: $exe. Run: npm run tauri build -- --bundles nsis,msi"
}

Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $staging | Out-Null
New-Item -ItemType Directory -Path $output -Force | Out-Null

Copy-Item $exe (Join-Path $staging "lexchrono.exe")
Copy-Item (Join-Path $root "msix\Assets") (Join-Path $staging "Assets") -Recurse
Copy-Item (Join-Path $root "msix\Package.appxmanifest") (Join-Path $staging "AppxManifest.xml")

# WebView2Loader.dll is not needed by current Tauri builds, but copy it if a
# future build produces one beside the executable.
$loader = Join-Path $root "src-tauri\target\$Configuration\WebView2Loader.dll"
if (Test-Path $loader) { Copy-Item $loader $staging }

$makeappx = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin" -Recurse -Filter makeappx.exe -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match "\\x64\\" } |
  Sort-Object FullName -Descending |
  Select-Object -First 1
if (-not $makeappx) {
  throw "makeappx.exe not found. The Windows SDK (MakeAppx tool) is required."
}

$msix = Join-Path $output ("LexChrono_{0}_x64.msix" -f $Version)
& $makeappx.FullName pack /d $staging /p $msix /o
if ($LASTEXITCODE -ne 0) { throw "MakeAppx failed with exit code $LASTEXITCODE" }

# Self-sign with a development certificate so the package is structurally
# valid for testing. The Microsoft Store re-signs MSIX submissions with its
# own certificate before delivery.
$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject "CN=2F1689F9-D3E5-4845-8C2F-B0A3507DE697" `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -KeyUsage DigitalSignature `
  -KeyExportPolicy Exportable `
  -NotAfter (Get-Date).AddYears(3)

$passwordPlain = if ($env:LEXCHRONO_MSIX_PASSWORD) { $env:LEXCHRONO_MSIX_PASSWORD } else { "LocalTest-" + [guid]::NewGuid().ToString("N") }
$password = ConvertTo-SecureString -String $passwordPlain -Force -AsPlainText
$pfx = Join-Path $output "LexChrono-dev.pfx"
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $password | Out-Null

$signtool = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin" -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match "\\x64\\" } |
  Sort-Object FullName -Descending |
  Select-Object -First 1
if (-not $signtool) { throw "signtool.exe not found. The Windows SDK is required." }

& $signtool.FullName sign /fd SHA256 /f $pfx /p $passwordPlain $msix
if ($LASTEXITCODE -ne 0) { throw "Signtool failed with exit code $LASTEXITCODE" }

Remove-Item $pfx -Force
Remove-Item Cert:\CurrentUser\My\$($cert.Thumbprint) -Force -ErrorAction SilentlyContinue

Get-ChildItem $output -Filter *.msix | Select-Object Name, Length
