# Code signing & publisher recognition

“Unknown publisher” on Windows and “unidentified developer” on macOS are not app bugs — they mean the build has no trusted code-signing identity behind it. No setting in LexChrono can change that. A certificate from a recognised certificate authority is required.

---

## Windows — Authenticode

### What you need

1. A **code-signing certificate** whose subject contains your organisation’s legal name.
   - **OV (Organisation Validation)** — cheaper; SmartScreen reputation builds over time.
   - **EV (Extended Validation)** — strongest/quickest SmartScreen recognition; usually hardware-token or cloud-HSM based.
   - **Azure Trusted Signing** — Microsoft’s cloud signing service; requires an eligible organisation and identity validation.
2. The certificate/private key must be usable on the release machine or CI runner (USB token, cloud HSM, or Azure Trusted Signing).
3. Timestamping so signatures remain valid after the certificate expires.

### Sign the executables

With a certificate installed in the Windows certificate store:

```powershell
signtool sign /fd SHA256 /td SHA256 ^
  /tr http://timestamp.digicert.com ^
  /a "src-tauri\target\release\lexchrono.exe"

signtool sign /fd SHA256 /td SHA256 ^
  /tr http://timestamp.digicert.com ^
  /a "release\windows\LexChrono_2.3.2_x64-setup.exe"

signtool sign /fd SHA256 /td SHA256 ^
  /tr http://timestamp.digicert.com ^
  /a "release\windows\LexChrono_2.3.2_x64_en-US.msi"
```

`/a` selects the best available certificate. If you have several, replace `/a` with `/sha1 <THUMBPRINT>`.

### Sign via Tauri

Tauri can run your signing command automatically after it builds the app and installer. In `src-tauri/tauri.conf.json`, under `bundle.windows`:

```json
{
  "bundle": {
    "windows": {
      "signCommand": "powershell -File scripts/sign-windows.ps1 %1"
    }
  }
}
```

The script receives the file to sign and can call `signtool` (or Azure Trusted Signing) with the correct certificate/HSM profile.

### Verify

```powershell
signtool verify /pa /v "release\windows\LexChrono_2.3.2_x64-setup.exe"
Get-AuthenticodeSignature "release\windows\LexChrono_2.3.2_x64-setup.exe" | Format-List
```

The `Subject` field should show your organisation. Windows Explorer → file → Properties → Digital Signatures should list your certificate.

### Important SmartScreen note

A valid signature makes the publisher name appear. **SmartScreen reputation is separate**: a brand-new certificate can still warn until Microsoft sees enough clean installs. EV certificates and Azure Trusted Signing generally reach trust faster. Self-signed certificates do not solve this for the public; they only work on machines where you manually install the root certificate.

---

## macOS — Developer ID + notarisation

### What you need

1. Apple Developer Program membership (paid).
2. A **Developer ID Application** certificate in the login keychain.
3. App-specific password (or API key) for notarisation.
4. Team ID.

### Sign the app

```bash
codesign --deep --force --options runtime \
  --sign "Developer ID Application: YOUR ORG (TEAMID)" \
  --timestamp \
  "src-tauri/target/release/bundle/macos/LexChrono.app"

codesign --verify --deep --strict --verbose=2 \
  "src-tauri/target/release/bundle/macos/LexChrono.app"
```

### Notarise and staple

```bash
ditto -c -k --keepParent \
  "src-tauri/target/release/bundle/macos/LexChrono.app" \
  /tmp/LexChrono.zip

xcrun notarytool submit /tmp/LexChrono.zip \
  --apple-id "you@example.org" \
  --team-id "TEAMID" \
  --password "app-specific-password" \
  --wait

xcrun stapler staple \
  "src-tauri/target/release/bundle/macos/LexChrono.app"
```

For the DMG, sign it, notarise it, and staple it too:

```bash
codesign --force --timestamp \
  --sign "Developer ID Application: YOUR ORG (TEAMID)" \
  "release/macos/LexChrono_2.3.2_x64.dmg"

xcrun notarytool submit "release/macos/LexChrono_2.3.2_x64.dmg" \
  --keychain-profile "lexchrono-notary" --wait

xcrun stapler staple "release/macos/LexChrono_2.3.2_x64.dmg"
```

Builds must be signed with the **hardened runtime** (the `--options runtime` flag above) to be notarised.

### Tauri environment variables

For a locally signed/notarised Tauri build, provide:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: YOUR ORG (TEAMID)"
export APPLE_ID="you@example.org"
export APPLE_PASSWORD="app-specific-password"
export APPLE_TEAM_ID="TEAMID"
npm run tauri build
```

In GitHub Actions, store these as repository secrets and expose them only to the macOS job:

```yaml
env:
  APPLE_SIGNING_IDENTITY: ${{ secrets.APPLE_SIGNING_IDENTITY }}
  APPLE_ID: ${{ secrets.APPLE_ID }}
  APPLE_PASSWORD: ${{ secrets.APPLE_PASSWORD }}
  APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
```

The certificate must be imported into a temporary keychain first, then deleted after the job.

### Verify macOS

```bash
codesign -dv --verbose=4 "LexChrono.app"
spctl --assess --type execute --verbose=4 "LexChrono.app"
xcrun stapler validate "LexChrono.app"
```

After signing + notarising + stapling, the DMG opens normally and Gatekeeper identifies your organisation instead of “unidentified developer”.

---

## What not to do

- Do not commit certificates, private keys, passwords or API keys to this repository.
- Do not use a self-signed certificate for public distribution; it does not establish publisher identity on other people’s machines.
- Do not expect a signature to bypass SmartScreen reputation immediately; that is a separate reputation system.
- Do not sign only the installer but leave the app `.exe` unsigned — Windows checks both the installer and the launched executable.

---

## Minimum practical path

- **Windows:** buy an OV/EV code-signing certificate (or set up Azure Trusted Signing) in the organisation’s legal name, sign `lexchrono.exe`, the NSIS `.exe` and the `.msi`, with RFC 3161 timestamping.
- **macOS:** join the Apple Developer Program, create a Developer ID Application certificate, sign with hardened runtime, notarise and staple the `.app` and `.dmg`.

Once you have the certificate/account, the release build can be wired to sign automatically; ask for the organisation name and certificate/CI details and the signing steps can be added to this repository’s release workflow.
