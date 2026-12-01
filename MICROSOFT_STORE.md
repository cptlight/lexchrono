# Publishing LexChrono to the Microsoft Store

## Recommended path: MSIX

Microsoft Store supports two submission paths:

- **MSIX** — recommended. Microsoft hosts, re-signs and updates the package. No code-signing certificate purchase is required for Store distribution.
- **MSI/EXE installer URL** — possible, but the publisher must Authenticode-sign the installer and every executable with a CA-trusted certificate, and updates remain the app’s responsibility.

LexChrono is a Tauri/Win32 desktop app. Packaging it as MSIX wraps the existing `lexchrono.exe` as a full-trust Win32 package; the app does not need to be rewritten.

## What I need from you

Please send these values from Partner Center (do **not** send your password):

### 1. Partner Center product identity

Reserved:

- **Package/Identity Name** — `cptlight.LexChrono`
- **Publisher ID** — `CN=2F1689F9-D3E5-4845-8C2F-B0A3507DE697`
- **Publisher display name** — `cptlight`
- **Store ID** — `9PJ52Q5VT7CK`

These values are now in `msix/Package.appxmanifest`.

### 2. Product decisions

- Confirm the public app name: **LexChrono**
- Version for the first Store package: **2.3.2.0** (MSIX uses four parts)
- Price: **Free** or paid?
- Markets: all markets, or a restricted list?
- Category: **Business → Productivity** (or your preference)
- Support email and support URL
- Privacy policy URL (required for a legal-document app)
- Copyright/trademark line
- Confirm the legal publisher/entity name

### 3. Store listing assets

I can generate the package icons, but I need your approval of the branding. Microsoft Store requires:

- App icons/logo assets (300×300, 150×150, 71×71, 44×44, 50×50, etc.)
- At least **four screenshots** (1366×768 or 1920×1080 recommended)
- Short description (up to 100 characters)
- Full description and feature list
- Optional promotional artwork

If you prefer, I can produce screenshots and draft descriptions from the app.

### 4. Technical confirmation

- Is **x64 Windows 10/11** sufficient for the first release? (Recommended: yes; ARM64 Windows can run x64 under emulation, and a native ARM64 package can be added later.)
- Minimum Windows version: Windows 10 version 1809/1903 or later (recommend Windows 10 2004+ / Windows 11).
- Confirm the app is used on local/shared folders and requires full-trust desktop access (yes for LexChrono).
- Confirm whether the app should be public or **private/LOB** for a specific organisation.

## What happens after that

1. I add a `Package.appxmanifest` with the Store identity, assets and `runFullTrust` capability.
2. I add a Windows CI job using Microsoft’s `winapp` CLI:
   - build the Tauri x64 release
   - stage `lexchrono.exe`
   - package and sign an MSIX with a development certificate
   - produce `.msix`/`.msixupload` artifacts
3. We install and test the MSIX on Windows, run the Windows App Certification Kit (WACK), and verify:
   - case-folder open/scan
   - shared-folder access
   - OCR/analysis
   - timeline/custom timelines
   - presentation and second display
4. You upload the `.msixupload` in Partner Center under **Packages**.
5. Complete Pricing, Properties, Age ratings, Store listing and Submission options.
6. Submit for certification (typically up to three business days).
7. Microsoft re-signs the package; the Store handles installation and updates.

## Store compliance notes

- **Privacy policy:** required. LexChrono is offline and processes sensitive legal documents; the policy should state that case data stays local/on the user’s chosen folder, that no case content is uploaded, and what diagnostics (if any) are collected.
- **Data collection:** declare none for case content. If crash reporting/telemetry is added, declare it accurately.
- **Encryption/export:** the app includes local note encryption; complete the export-compliance questions in Partner Center.
- **Age rating:** complete the IARC questionnaire honestly; a legal/evidence productivity tool should normally receive a low age rating.
- **Permissions/capabilities:** MSIX full-trust Win32 package; the app uses normal Windows file dialogs and user-selected folders, no special broadCapabilities beyond full trust.
- **WebView2:** Windows 10/11 normally has the runtime. The package should declare/handle the WebView2 dependency and show a clear error if it is missing.
- **Single instance and updates:** Store updates replace the MSIX package; case data in user folders is untouched.

## What is *not* needed

- No rewrite to UWP/WinUI.
- No paid code-signing certificate for the MSIX Store path.
- No public SmartScreen reputation battle for the Store-installed package; Microsoft signs it.
- No change to the existing macOS release process.

## References

- [Choose a distribution path for your Windows app](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/choose-distribution-path)
- [Get started with Microsoft Store](https://learn.microsoft.com/en-us/windows/apps/publish/get-started)
- [Using winapp CLI with Tauri](https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri)

---

## `runFullTrust` restricted-capability approval

Partner Center will flag:

> The following restricted capabilities require approval before you can use them in your app: runFullTrust.

This is expected. A packaged **medium-integrity / full-trust Win32 desktop app** must declare `runFullTrust`. The capability is not asking for administrator rights, drivers, or system-wide access; it is what allows the packaged desktop `.exe` to launch as a normal desktop process.

Complete **Submission options → Restricted capabilities** with the following.

### Capability

`runFullTrust`

### How LexChrono uses it

> LexChrono is a packaged Win32 desktop application for building and presenting courtroom chronologies from a user-selected case folder. The full-trust executable is required to:
>
> - open the case folder the user explicitly selects with the Windows folder picker, including folders on local drives, shared network drives and synced cloud folders;
> - read and hash PDFs, images, emails, transcripts and other evidence files; extract embedded PDF/XMP/EXIF metadata; run local OCR and forensic date analysis;
> - create and update the case's `timeline.lex.json`, history and OCR/text index in that folder;
> - open a second jury-display window and present PDFs, images, video and annotations on the connected projector/TV.
>
> LexChrono does not request administrator elevation, install drivers or services, modify system settings, or access files outside folders the user explicitly chooses. It has no telemetry and uploads no case content. All processing is local/offline. The app does not launch at startup and does not run in the background.

### Why the capability is necessary

> The application is a normal Windows desktop executable packaged as MSIX with `EntryPoint="Windows.FullTrustApplication"`. Microsoft's packaging model requires `runFullTrust` for a medium-integrity desktop process; without it the app cannot launch its native process or access the user-selected case files. The app relies on native filesystem, PDF rendering, Windows OCR and multi-window display APIs that are not available in an AppContainer/UWP equivalent.

### Alternatives considered

> An AppContainer/UWP or web-only implementation cannot provide the required native folder access, local OCR/PDF processing, shared-folder case history, encryption and second-display presentation. A full-trust desktop package is the appropriate Windows distribution model, equivalent to the app's existing signed MSI/EXE desktop build.

### Data handling / privacy

> Case content remains in the folder chosen by the user. No case content, filenames or OCR text is transmitted. Diagnostics are not collected. The privacy policy URL in the Store listing describes this.

### Certification test notes

> No account or sign-in is required. Launch the app, choose any folder containing PDFs/images, run "Scan case folder", then "Analyze dates & metadata" and "Build timeline from everything". Open Timeline and Present to verify the desktop and second-display workflows. A sample case folder can be provided to testers if requested.

### If approval is declined

Keep the MSIX submission open for correction if Microsoft gives a specific reason. The fallback is the **MSI/EXE Store submission path**, which does not declare `runFullTrust`, but it requires the installer and all PE files to be Authenticode-signed with a CA-trusted certificate, and Store-managed updates are not available. That is a product/distribution change, not a manifest tweak.

---

## Recommended Store category

For the MSIX submission in Partner Center:

- **Category:** `Business`
- **Subcategory:** `Legal + HR`
- **Secondary category:** `Productivity`

Why: the primary audience is legal professionals, and **Business → Legal + HR** is the only Store subcategory that directly describes a courtroom chronology/evidence tool. `Productivity` as the secondary category catches general document/timeline discovery. Do not choose `Medical` even though medical records may be exhibits, and do not choose `Developer tools`.

If the app is later marketed mainly as a generic timeline/document tool, the alternative is **Productivity** primary and **Business** secondary, but the current legal focus makes Business → Legal + HR the better primary.

## Privacy policy

A ready-to-publish page is at [`store/privacy-policy.html`](store/privacy-policy.html). It reflects the app’s actual architecture: local case folders, no analytics/telemetry, no case-content upload, optional user-configured AI Assist, Microsoft Store platform processing, and local deletion/retention.

Before publishing, fill in:

- `[EFFECTIVE DATE]`
- `[LEGAL ENTITY]` — the legal publisher/entity name
- `[PRIVACY CONTACT EMAIL]`
- `[POSTAL ADDRESS]`
- `[COUNTRY]`

The Store requires a **public HTTPS page with no login** that remains available for the life of the listing. Best options:

1. The firm/organisation website, e.g. `https://example.com/lexchrono/privacy` (recommended for trust).
2. A dedicated public GitHub Pages repository, e.g. `https://cptlight.github.io/lexchrono-privacy/`.
3. Cloudflare Pages, Netlify or Vercel static hosting.

Do not use a Google Drive link, a PDF attachment or a page that requires a login. After it is live, paste the exact URL into Partner Center → Properties → Privacy policy URL, and use the same URL in the Store listing.

### Hosting via GitHub Pages

If a public repo is acceptable:

1. Create a public repository named `lexchrono-privacy` under `cptlight`.
2. Copy `store/privacy-policy.html` to the repository root as `index.html`.
3. Enable **Settings → Pages → Deploy from a branch → main / root**.
4. The policy URL becomes `https://cptlight.github.io/lexchrono-privacy/`.

This repository is private, so its own Pages site cannot be used without changing the repository visibility.
