# DMID for Android

Opens a DMID link and plays the video, straight from Usenet. The link of a library opens a list with covers to pick from. It can jump anywhere without downloading what comes before, and rebuilds missing parts while playing. Links are made with the [`dmid` command](../docs/dmid/README.md).

## Using it

1. Install the APK. Android asks for permission to install apps from outside its store.
2. Tap a `magnet:?xt=urn:dmid:…` or `magnet:?xt=urn:dmid-library:…` link, share one to the app, or paste it into the app.
3. The first time, enter your own news server and login. A link does not contain them.

The app needs Android 8 or later. It continues a video where you stopped.

In a library, tap a video to watch it, or its ⓘ button to read all details and share its own link. The search looks in titles and details. If the owner has changed the library, you see that when you open it again.

If the video was uploaded with small versions, which `dmid post` makes by default:

- **It starts with the smallest**, usually 480p. On Wi-Fi it changes to a better one when the connection can carry it. On mobile data it stays with the smallest, to save data.
- **The button at the top** shows what is playing, and lets you choose a fixed version or the original.
- **The strip of pictures** above the time line shows what happens in the video. Tap one to go there.
- **If the phone cannot play the original**, the app plays a small version instead.

- **Which videos play** depends on the phone. The app uses the phone's own decoders. MP4, MOV, MKV, WebM and TS files with H.264, H.265, VP9 or AV1 are common. Few phones can decode 8K, and the app says so when a video is too much for yours.
- **Data use:** without small versions, or if you choose the original, the app downloads it at its full bitrate, also on mobile data. [`dmid preview`](../docs/dmid/README.md#a-small-version-for-slow-connections) adds small versions to an older upload.
- **One server:** unlike the `dmid` command, the app uses only one news server.
- **Memory:** rebuilding a missing part needs its whole group in memory, 52 MB with the default upload settings. Uploads with much larger groups play, but may not be repairable on a phone.
- **Privacy:** the login and the links you opened stay in the app's private storage and are left out of backups. Anyone who has a link can watch the video. Touch and hold an entry in the list of opened links to remove it.

## Building it

You need JDK 17 or later and the Android SDK (`ANDROID_HOME`).

```bash
./gradlew :app:assembleRelease
```

The result is `app/build/outputs/apk/release/app-release.apk`. Without a key of your own it is signed with the debug key of your computer. Android only installs an update over an app signed with the same key, so for anything you hand out, make one key and keep it:

```bash
keytool -genkeypair -alias dmid -keyalg RSA -keysize 3072 -validity 10950 -storetype PKCS12 -keystore dmid.p12
```

Then set `DMID_KEYSTORE` (its full path) and `DMID_KEYSTORE_PASSWORD` when building.

## Testing it

`core/` holds the protocol and has no Android code. Its tests run on any computer. They post files with this repository's own uploader to its mock news server, so they need Node.js 22.

```bash
./gradlew :core:test :app:lintRelease
```

With a phone or emulator connected, this goes through the whole journey. It posts a video, loses parts of it, opens the link, enters the server on the screen, and checks the pictures. A second video comes with a small version and is watched over a slow line. On an unmetered network, a third one must go up from the small version to the original by itself. Then it opens a library, looks at a cover, searches, plays a video from it, and changes the library. **It erases the app's settings on that device.**

```bash
node test/on-device.js app/build/outputs/apk/release/app-release.apk screenshots
```
