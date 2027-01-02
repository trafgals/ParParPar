# DMID for Android

Watches, uploads and downloads videos and other files, straight from Usenet. One link stands for one file, or for a whole library with titles and covers. It makes and opens the same links as the [`dmid` command](../docs/dmid/README.md) and the [app for Windows and macOS](../desktop/README.md).

You need an account with a Usenet provider. It must allow posting if you want to upload.

## Using it

1. Install the APK. Android asks for permission to install apps from outside its store.
2. Tap a `magnet:?xt=urn:dmid:…` or `magnet:?xt=urn:dmid-library:…` link, share one to the app, or paste it into the app.
3. The first time, enter your own news server and login. A link does not contain them.

The app needs Android 8 or later.

### Watch

A video starts at once and goes on where you stopped. You can jump anywhere without downloading what comes before, and missing parts are rebuilt while it plays. Tap the left or right side of the picture twice to go 10 seconds back or on. Turn the phone, or tap the button in the corner, to fill the screen. If the connection drops out for a while, the video goes on by itself as soon as there is a network again.

If the video was uploaded with small versions, which is the default (`dmid post` and the Linux app need ffmpeg for it):

- **It starts with the smallest**, usually 480p. On Wi-Fi it changes to a better one when the connection can carry it. On mobile data it stays with the smallest, to save data.
- **The button at the top** shows what is playing, and lets you choose a fixed version or the original.
- **The strip of pictures** shows what happens in the video. Tap one to go there.
- **If the phone cannot play the original**, the app plays a small version instead.

**Continue watching** on the first page has what you have begun, and what comes next in a series. After an episode the next one begins by itself, unless you choose **Stay here** within ten seconds.

If a video has several sound tracks or subtitles, the button with the gear lists them. The app remembers the languages that you choose.

A library can hold TV, movies, music and other files at once. The buttons at the top go from one of these sections to the other. In a very large library, the app only reads the section that you look at.

Tap a video to watch it, or its ⓘ button to read all details, download it, or share its own link. A series is one entry, with its episodes inside. The search looks in titles and details. If the owner has changed the library, you see that when you open it again. To make a library of your own, use the app for Windows and macOS or the `dmid` command.

A library can also have whole folders, just as they are on its owner's disk, with any kind of file in them and any number of them. **Folders** shows them. Tap a video or music to play it. For any other file, or with the ⋮ button, you see its size and date, and a picture if it is one, and can download it. The search there looks for names, in all folders below the one that is open. Many small files are stored together, so they have no link of their own that you could share.

### Libraries in the phone's Files app

Turn on **Show in the Files app** on the page of a library. Then the entry **DMID** is there in the phone's own app for files, and wherever another app asks you to choose a file. It has a folder for each of these libraries. In there are TV, Movies, Music and Other, as far as the library has such files, and the folders of the owner next to them. Other apps read the files straight from Usenet, from anywhere in them, and nobody has to download them first.

- **Everything can only be read.** Nothing can be changed, moved or deleted there.
- **Some apps cannot see it**: those that do not ask Android for a file, but look through the phone's storage themselves. A real drive, which these could see too, is only possible on phones that somebody has rooted.
- **It uses your data.** Whatever another app reads comes from Usenet at that moment, also on mobile data. An app that you give a whole folder may read all of it.
- **Off again**: turn it off on the same page, or remove the library from the list, and no other app can open anything in it any more.

### Music

An album in a library is one entry, with its tracks in their order. They follow each other at once, and go on when you leave the app or turn the screen off. The notification and the lock screen have the buttons for that, and those of your headphones work too.

### The same on all of your devices

Your phones, computers and TVs can share one "Continue watching" and one list of libraries. Open **Settings > Your devices** and choose **Connect a device**: the app shows a code, which another phone scans on the same page. For a computer or a TV, copy the link there instead. The devices tell each other with small encrypted notes on Usenet, without any other server. [Only they can read them](../docs/dmid/README.md#the-same-on-all-of-your-devices), so keep the code and the link to yourself. At least one of the devices needs an account that may post.

Once your TV is connected too, **Send to my TV** puts a film or a library at the top of the DMID app there. It is below every film and song, in every library, and in the menus of the lists. Only small files in the folders of a library do not have it, because they have no link of their own: send the library. This also works when you are not at home. [More about that](../docs/dmid/README.md#send-to-my-tv)

### New versions

If whoever gave you the app posts new versions on Usenet, the app says so on the first page when there is one. It checks who signed it, downloads it when you ask for that, and Android asks before it installs anything. The link that it looks at is in the settings, under **New versions come from**. Without one, it does not look for any.

### Upload

Choose files on the **Uploads** page, or share them to the app from your gallery. The first time, the app asks for the newsgroup to post to.

- **A video also gets a small version** and a strip of still pictures. You choose the sizes. The phone's own chip makes them.
- **If the phone wrote down where a video was filmed**, the app says so and leaves it out. Picture and sound stay exactly as they are.
- **Repair data** goes with it, in steps from light to highest. Normal adds 7% to a large upload. All of it can then be brought back if up to 4% go missing here and there, or 1% in one place.
- **The link** can be copied and shared while the upload is still going on. It is the only way to the upload, and cannot be revoked.

### Download

Tap **Download** below a video or in a library, or paste a link on the **Downloads** page. The original goes to the folder `Download/DMID`. Before Android 10, or if you turn that on in the settings, the app asks where to save each one.

Uploads and downloads go on when you leave the app, and a notification shows how far they are. They wait for Wi-Fi, unless you allow mobile data. If the phone ends the app or restarts, they go on where they stopped the next time you open it, and often by themselves. One exception is a file that another app shared, rather than one you chose: after a restart, or once you have closed the app for good, it can no longer be read. The app then asks you to choose it again.

### Check and repair

Usenet loses articles over time. Every two weeks the app checks whether your uploads are still complete, and puts back what is missing: from the original file if that is still on the phone, or else from the repair data. The **Uploads** page shows what the last check found, and **Check it now** in an upload's menu starts one at once. How often is in the settings.

- **By itself** the app does that over Wi-Fi, and not while something is playing. It does not have to be open: the phone gives it time for that once a day, while the battery is not low. But Android puts apps to sleep that nobody has opened for months, and then nothing is checked.
- **If something is lost**, a notification says so. If the app only cannot find the original file any more, choose it again, and it brings everything back.
- **What you uploaded with version 2.0** is checked too, but repaired without the original file, and it does not get the extra repair data of newer uploads. The [`dmid` command](../docs/dmid/README.md#keep-an-upload-alive) can do both.
- **Off the list, off the check:** the app only looks after what is on the list of uploads.

### Good to know

- **Which videos play** depends on the phone. The app uses the phone's own decoders. MP4, MOV, MKV, WebM and TS files with H.264, H.265, VP9 or AV1 are common. Few phones can decode 8K, and the app says so when a video is too much for yours.
- **Data use:** without small versions, or if you choose the original, the app plays it at its full bitrate, also on mobile data. [`dmid preview`](../docs/dmid/README.md#a-small-version-for-slow-connections) adds small versions to an older upload.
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

Then set `DMID_KEYSTORE` (its full path) and `DMID_KEYSTORE_PASSWORD` when building. `DMID_UPDATES` builds in the link of a library with [new versions](../docs/dmid/README.md#updates).

The app contains [ZXing](https://github.com/zxing/zxing) (Apache License 2.0), which makes and reads the codes, and [AndroidX Media3](https://github.com/androidx/media) (Apache License 2.0), which plays.

## Testing it

`core/` holds the protocol and has no Android code. Its tests run on any computer. They post files with this repository's own uploader to its mock news server, so they need Node.js 22.

```bash
./gradlew :core:test :app:lintRelease
```

The app must not use anything that came after Android 8 without asking first. Lint finds most of that. This finds the rest in the finished app: casts to newer classes, which stop older phones before the question is even asked. It also makes sure that nothing calls `startForegroundService()`, after which the phone can end an app that takes too long to start.

```bash
node test/casts.js
```

With a phone or emulator connected, this goes through the whole journey, by what is to be seen on the screen. It posts videos to a mock news server and loses parts of them. Then it opens the links, enters the server, checks the pictures while they play, turns the phone, and uses a slow line, a library, a very large one, one with folders, which other apps can read too, a series, subtitles, an album, a second device, a new version of the app, uploads and downloads, in light and dark. What the app uploads is fetched with the `dmid` command's own code and compared byte for byte. **It erases the app's settings on that device.**

```bash
node test/on-device.js app/build/outputs/apk/release/app-release.apk screenshots
```

| | |
| --- | --- |
| `SLOW=3` | Gives everything three times as long, for emulators without hardware support |
| `ONLY=library,looks` | Leaves out the other parts. They are listed at the top of [`on-device.js`](test/on-device.js) |
| `ANDROID_SERIAL=…` | Which device, if there are several. `adb devices` lists them |

[GitHub does the same](../.github/workflows/android.yml) for each change, on emulated phones with Android 8, 14 and 16, and keeps the screenshots.
