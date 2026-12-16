# TeleDrive

**Back up your phone's photos and videos to your own private Telegram channel, automatically.**

TeleDrive is an Android app that uploads the photos and videos from the folders you choose to Telegram channels you own. Telegram becomes your free, private cloud storage. You can run a backup by hand or let it run every day at a time you pick, and you can restore everything to your phone later.

| | |
|---|---|
| **App name** | TeleDrive |
| **Package** | `app.teledrive` |
| **Version** | 1.3 (build 5) |
| **Needs** | Android 7.0 (API 24) or newer, a Telegram account, internet |

---

## Features

- **Folder rules:** choose which phone folders go to which Telegram channel. Use an existing channel or create a new one from inside the app.
- **Photos, videos, or both:** pick what to upload.
- **Two upload styles:**
  - *Files* keeps the full original quality.
  - *Photos and videos* is easier to browse in Telegram, but photos are compressed.
- **Automatic daily backup:** pick a time. The app schedules itself and keeps working after a phone restart.
- **Wi-Fi only or Wi-Fi + mobile data:** if the chosen network isn't available, the backup waits for it.
- **No duplicates:** files that were already uploaded are recognised and skipped.
- **Retry failed files:** anything that failed is listed, and one tap retries only those files.
- **Restore:** download a channel's files back to the phone. Existing files are never overwritten.
- **Progress notification:** long backups keep running in the background with a progress notification.
- **Light, dark or system theme.**

---

## Download and install

1. On your phone, open the **[Releases page](../../releases)** and download the latest `TeleDrive-vX.X.apk`.
2. Open the downloaded file. If Android blocks it, allow **Install unknown apps** for your browser or file manager when asked, then go back and tap **Install**.
3. If Google Play Protect shows a warning, choose **Install anyway**. This happens with any app that isn't from the Play Store.
4. Open **TeleDrive**.

> **Updating:** a new version installs over the old one and keeps your login, rules and backup history, as long as it is signed with the same key (see [Signing key](#signing-key)).

---

## First-time setup

### Step 1: Get your Telegram API ID and API hash (one time)

TeleDrive logs in as *you*, so Telegram requires a personal API key. It's free and takes about two minutes.

1. In the app, tap **Open my.telegram.org** (or open https://my.telegram.org in any browser).
2. Log in with your phone number. Telegram sends a code to your Telegram app.
3. Choose **API development tools**.
4. Fill in the form: any **App title** and **Short name** (for example `TeleDrive`), and pick any platform. Click **Create application**.
5. Copy the two values shown: **App api_id** (numbers) and **App api_hash** (letters and numbers).

> Keep these private. They work like a password for your account. Never post them publicly.

### Step 2: Log in

1. Paste the **API ID** and **API hash** into TeleDrive and tap **Continue**.
2. Enter your **phone number with country code**, for example `+94771234567`.
3. Enter the **login code** that Telegram sends to your Telegram app (not an SMS).
4. If you use two-step verification, enter your **Telegram password**.

### Step 3: Allow permissions

- **Allow access:** TeleDrive needs access to **all** photos and videos so it can see your folders. Tap **Allow access** and grant it.
- **Allow background running:** turn on **Automatic backup**, then tap **Allow background running**. This stops Android from cutting off long backups. On some phones (Xiaomi, Huawei, Oppo, Vivo, Samsung), also set TeleDrive to **No restrictions** or **Unrestricted** under the phone's battery settings.
- **Notifications:** allow them so you can see progress and results.

### Step 4: Create a backup rule

A rule connects a Telegram channel to one or more phone folders.

1. Under **Backup rules**, tap **Add rule**.
2. Pick an existing channel, **or** type a name to create a new one.
3. Tick the **folders** you want backed up (for example `Camera`, `Screenshots`, `WhatsApp Images`).
4. Tap **Save rule**.

You can add several rules. For example, `Camera` to one channel and `WhatsApp` to another.

### Step 5: Choose what to upload

Under **What to upload**:
- Tick **Photos**, **Videos**, or both.
- Choose how they appear in Telegram:
  - **Files (full original quality):** best for real backups.
  - **Photos and videos:** easier to view, but photos are compressed.

---

## Using the app

### Back up now
Tap **Back up now**. The screen shows the count (`X backed up · Y waiting`) and a progress bar. Tap **Stop** to pause. A later run continues where it stopped.

### Automatic daily backup
1. Under **Automatic backup**, turn on **Back up every day**.
2. Tap **Change time** and pick the time.
3. Choose **Wi-Fi only** or **Wi-Fi and mobile data**.

The network choice also applies to **Back up now** and to restore. If the network isn't available at the chosen time, the backup waits until it is.

### Failed files
If some files fail (for example, a dropped connection), a **Failed files** card appears with the reason for each. Tap **Retry failed files** to try only those again.

### Restore from a channel
1. Tap **Restore from a channel**.
2. Choose the channel. TeleDrive scans it and shows what it found.
3. Tap **Download all**.

Files are saved to **`DCIM/TeleDrive`** on your phone. Files that already exist are never overwritten.

### Log out
Tap **Log out of Telegram** twice to confirm. This ends the Telegram session and removes the saved login from the phone, and it turns off automatic backup. Your rules and upload records are kept, so logging in again picks up where you left off. Your channels and the files in them are not touched.

---

## Tips and troubleshooting

| Problem | What to try |
|---|---|
| Backup doesn't run at the scheduled time | Turn on **Allow background running** and set the app to **Unrestricted** in your phone's battery settings. Check that the network choice (Wi-Fi only) matches what's available. |
| "Waiting for Wi-Fi." | You chose **Wi-Fi only** and there's no Wi-Fi. Connect to Wi-Fi, or switch to **Wi-Fi and mobile data**. |
| "Allow access to photos and videos first." | Tap **Allow access** and grant access to **all** photos and videos. |
| "Add a backup rule with at least one folder." | Add a rule and tick at least one folder. |
| Login code doesn't arrive | The code is sent inside your Telegram app (a message from "Telegram"), not by SMS. |
| Login fails with an API error | Re-check the API ID and API hash from my.telegram.org. Copy them again without extra spaces. |
| Some files fail to upload | Tap **Retry failed files**. Very large files are limited by Telegram's own file size limit. |
| Phone says the APK can't be installed over the old app | The new APK was signed with a different key. Uninstall the old app first (this clears its local settings), then install. |

---

## Privacy and security

- Your photos and videos go **only to Telegram**, into channels you own. There is no other server.
- Your API ID, API hash and Telegram session are stored on your phone only.
- Treat the API ID, API hash and login as secrets. Log out of unused sessions in **Telegram → Settings → Devices** if you lose your phone.
- The app asks for network, notification, background-running and photo/video access. These are used only for backups and restore.

---

## For developers

### Project layout

```
TeleDrive/
├── app/                      Android app (Java, WebView shell)
│   └── src/main/
│       ├── java/app/teledrive/   Activity, background service, scheduler, media access
│       ├── assets/               index.html + app.js (the app screens and Telegram logic)
│       └── res/                  icons and colours
├── web-source/               Source of app.js (Telegram client, backup/restore engine)
├── .github/workflows/        GitHub Actions: build and release the APK
├── gradle/ gradlew           Gradle wrapper
├── teledrive.keystore        Signing key (see below)
└── keystore-password.txt     Password for the signing key
```

The interface and the Telegram logic run in a WebView (`app/src/main/assets/`). `app.js` is a ready-made bundle built from `web-source/`. The Android code provides access to files, scheduling, notifications and background running.

### Build the APK on GitHub (recommended)

The workflow in `.github/workflows/release.yml` builds and signs the APK for you.

**Publish a release**

1. Raise `versionCode` and `versionName` in `app/build.gradle`.
2. Commit and push.
3. Push a version tag that matches the version name:
   ```
   git tag v1.4
   git push origin v1.4
   ```
4. Wait about 3–5 minutes. The APK appears on the **Releases** page as `TeleDrive-v1.4.apk`.

**Test build only (no release):** open **Actions → Build and Release APK → Run workflow**. The APK is under **Artifacts → TeleDrive-APK** at the bottom of the finished run.

**If a build fails:** open the red step in the **Actions** tab and read the lines starting at `What went wrong` or `Error`.

### Build the APK on your computer

Requirements: **JDK 17 or newer**, and an internet connection for the first build.

```
# Windows
gradlew.bat assembleDebug

# macOS / Linux
chmod +x gradlew
./gradlew assembleDebug
```

The APK is created at `app/build/outputs/apk/debug/app-debug.apk`.

### Signing key

Android only installs an update over an existing app if both APKs are signed with the **same key**. This project signs every build with `teledrive.keystore` (alias `teledrive`).

- **Back up `teledrive.keystore` and `keystore-password.txt` somewhere safe.** If you lose them, users must uninstall the app before installing a new build.
- **Keep this repository private.** The key and its password are stored in the repo. If you ever make the repo public, first remove both files from it, store them as GitHub Secrets instead, and change the workflow to read them from there. Anyone with the key could sign apps that look like yours.

### Technical notes

- `minSdk` 24, `targetSdk` 33, `compileSdk` 36.
- Built with the Android Gradle Plugin 9.4.0 and Gradle 9.6.0.
- The Telegram connection uses the open-source [`telegram`](https://www.npmjs.com/package/telegram) (GramJS) library, bundled into `app.js`.

---

## License

Personal project. Add a license here if you plan to share the source.
