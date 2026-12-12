# Cash Track Pro Android Release

This folder contains the Bubblewrap/TWA release configuration and repeatable build instructions.

## Identity

- App name: Cash Track Pro
- Package ID: `com.cashtrackpro.app`
- Application URL: `https://cra-ops-saas.vercel.app/`
- Release version: `1.0.1` (`versionCode` 4)
- Signing alias: `cashtrackpro`

## Security

The release keystore and signing passwords are stored outside this repository at:

- `C:\Users\retha\CashTrackProRelease\cash-track-pro-release.keystore`
- `C:\Users\retha\CashTrackProRelease\signing-secrets.json`

Never copy either file into Git or publish the password file.

## Requirements

- Node.js 20+
- JDK 17
- Android SDK 35
- Android build-tools 35.0.0
- Bubblewrap CLI

## Build

From the repository root:

```powershell
cd android-release
.\build.ps1
```

The signed APK is output to:

```text
android-release\app-release-signed.apk
```

The script generates a signed APK using the existing keystore and prompts only if signing credentials are unavailable outside the repository.

## Web update behavior

Normal website changes require only a Vercel deployment. They are loaded dynamically by the TWA and do not require rebuilding the APK.

Rebuild the APK only when wrapper configuration or assets change, or when a new Play Store/APK release number is required.

## Upgrade

Android allows installation of a newer APK only when:

1. The package ID is identical.
2. The APK is signed by the same keystore.
3. `versionCode` is higher than the installed version.

Increase `versionCode` and `versionName` before every new direct APK release.

## Installation

For a release signed for sideloading:

```text
adb install -r android-release\app-release-signed.apk
```

Or copy the APK to the phone, enable installation from the file source, and open it.

## PWA and iPhone

The web app remains installable on iPhone through Add to Home Screen. The TWA package points to the same Vercel HTTPS origin and does not change authentication or Supabase behavior.
