# Microsoft Store MSIX package

Identity values are taken from Partner Center:

- Package/Identity/Name: `cptlight.LexChrono`
- Package/Identity/Publisher: `CN=2F1689F9-D3E5-4845-8C2F-B0A3507DE697`
- Publisher display name: `cptlight`
- Version: `2.4.0.0`
- Store ID: `9PJ52Q5VT7CK`

## Build

On a Windows 11 machine with the Windows SDK and Rust/Node installed:

```powershell
npm ci
npm run tauri build -- --bundles nsis,msi
./scripts/build-msix.ps1
```

The package is written to `msix/output/LexChrono_2.4.0.0_x64.msix`.

For the Store, upload the `.msix` in Partner Center → Packages. Microsoft re-signs
MSIX submissions, so the development self-signature is not the final Store
signature.

## Partner Center checklist

- Verify Package/Identity values match the manifest exactly.
- Add at least four screenshots and the required logo assets.
- Provide a privacy policy URL and support URL.
- Complete Pricing, Properties, Age ratings and Store listing.
- Submit for certification.

The app is a full-trust Win32 package (`runFullTrust`) because it opens
user-selected case folders and uses native filesystem/OCR/presentation APIs.
