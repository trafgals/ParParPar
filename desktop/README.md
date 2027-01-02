# DMID for Windows and macOS

An app for uploading files to Usenet, downloading them, watching them, and putting them together in libraries. It does the same as the [`dmid` command](../docs/dmid/README.md), in a window, and makes and opens the same links.

You need an account with a Usenet provider. It must allow posting if you want to upload.

## Install

The app has no certificate from Microsoft or Apple, because those cost money every year. Both systems therefore warn you the first time you open it. Only go on if you got it from someone you trust, or built it yourself.

**Windows 10 or later.** Open `DMID-…-win-x64.exe`. If Windows says that it protected your PC, choose **More info**, then **Run anyway**. The app opens by itself once it is installed, and is in the start menu.

**macOS 13 or later.** Open `DMID-…-mac-arm64.dmg` if your Mac has an Apple chip, or `DMID-…-mac-x64.dmg` if it has one from Intel, and drag DMID to your applications. When you open it, macOS says that it could not check the app. Choose **Done**, open **System Settings > Privacy & Security**, scroll down and choose **Open Anyway**. You only have to do this once.

**Linux.** There is an AppImage too: make it executable, then start it. If nothing happens on Ubuntu 24.04 or later, start it with `--no-sandbox`. Install `ffmpeg` with your system's package manager: unlike on Windows and macOS, the app does not bring it along.

At the first start, enter your news server and choose **Test connection**. If you have used the `dmid` command on this computer, its settings are there already.

## Good to know

- **Upload:** drop files or folders on the window. By default a video also gets a 480p version for people on slow connections, a strip of still pictures, its subtitles, and, if not every device can play it, a version that does. The app uses ffmpeg for that, and the graphics chip if it can. Videos in the folders of a library get the 480p version too, and so do those that are moved in or pasted onto the drive. Left out are videos that are small enough already, and those below 4 MB in folders.
- **You can quit at any time.** Uploads and downloads go on where they stopped the next time you open the app, and also when your internet connection comes back after an outage. If you close the window while something is still going on, you can let it go on in the background.
- **It looks after what you upload.** Usenet loses articles over time. Every two weeks the app checks whether your uploads are still complete, and puts back what is missing: from the original file if that is still there, or else from the repair data. It needs to be open for that, also in the background. **Upload > Check and repair** shows how each upload is, and lets you add links of earlier ones. How often is in the settings.
- **Links are saved next to the file** you uploaded, as `….dmid`. Keep them: a link is the only way to an upload.
- **A library that you make** is kept in the app's own folder. Use **Save a copy** in the library, and keep that copy somewhere safe: without this file nobody can change the library any more.
- **TV, movies, music and other files** can be in the same library, up to 50,000 of each. With more than 5,000 files its list is divided, which versions of the apps before this one show as an empty library, so everybody needs new ones. What a file is follows from its name and whether it belongs to a series. To put it elsewhere, choose another **Section** where you edit it.
- **Whole folders.** **Add folders** in a library puts in everything that is in a folder, now and later, with its subfolders: a million files or more, of any kind. Many small files are packed into one upload. After you have changed something in the folder, publish the library again; only what is new or has changed is uploaded.
- **Libraries as a drive.** See [below](#the-drive).
- **A link for each person.** In a library, **Who can see it** gives people links of their own. You can stop each of them later: from then on they get no more updates, but what they could already open they still can.
- **The same on all of your devices.** Choose **Settings > Your devices > Connect a device**, and scan the code with the app on your phone. From then on both show the same **Continue watching** and libraries. They tell each other with encrypted notes on Usenet. [More about that](../docs/dmid/README.md#the-same-on-all-of-your-devices)
- **Send to my TV.** Once your TV is connected in this way, this button is next to every film, library and upload that it can play. What you send is at the top of the DMID app there, within about a minute if its first page is open. [More about that](../docs/dmid/README.md#send-to-my-tv)
- **New versions of the app** come from Usenet too, if the person who gave you the app offers them. The app looks once a day and tells you. It only takes what that person has signed, and installs nothing until you choose **Install** in the settings.
- **Passwords** are encrypted with a key that Windows or macOS keeps for you.
- **Uninstalling** leaves your settings, lists and libraries where they are:

| | |
| --- | --- |
| Windows | `%APPDATA%\DMID` |
| macOS | `~/Library/Application Support/DMID` |
| Linux | `~/.config/DMID` |

`log.txt` in that folder says what happened if something goes wrong.

## The drive

**Drive** shows libraries as folders on your computer, your own and those that others share with you. Every program can open the files in them. The lists of the libraries are read when the drive opens, but no file is downloaded before a program reads it. What is in a library cannot be changed there, but you can [paste into your own](#paste-into-your-own-library).

1. Choose **Add a library**, and pick one that you know or paste a link. Each library is a folder of the same drive. You can add, rename and remove them at any time, also while the drive is open.
2. On Windows, choose **Install WinFsp** the first time. The app brings this free driver along, and Windows asks for your permission once. A Mac needs nothing else. On Linux, only the administrator can open a drive, and `mount.nfs` has to be there; it is in the package `nfs-common` or `nfs-utils`.
3. Choose **Open the drive**. Windows gives it a free letter unless you choose one under **Options**. On a Mac it is the folder `DMID` in your home folder.

The drive is there for as long as the app runs, also in the background. Under **Options** it can open whenever the app starts, and the app can start in the background when you log in.

Whatever reads a file gets it from the news server. Programs that go through all files, such as virus scanners, search indexes and backups, therefore download the whole library: exclude the drive there. [More about the drive](../docs/dmid/README.md#libraries-as-a-drive)

### Paste into your own library

Choose **Allow pasting** next to your library, and cut and paste folders into it with Explorer or Finder, or files into its folders. They are uploaded in the background, read back and compared, and then deleted on this computer. After that they are only on Usenet, so use it for what you do not need badly, or have another copy of.

Until they are uploaded, they wait beside the library file or in a folder that you choose, and the list says how many there are. This also goes on while the drive is closed, and after a restart. If there is no more room, copying waits until something was uploaded. A single file has to fit into the free space; for larger ones, use **Move folders in** in the library. [Everything about it](../docs/dmid/README.md#paste-into-your-own-library)

WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos, <https://github.com/winfsp/winfsp>

## Build it

You need Node.js 22 or later. Packages for a system can only be made on that system.

```bash
cd desktop
```

```bash
npm ci
```

```bash
node node_modules/electron/install.js
```

`npm start` now starts the app. If the app should look for new versions by itself, put the link of [your library with updates](../docs/dmid/README.md#updates) into a file `updates.link` in this folder. To make a package, fetch what goes into it, ffmpeg and on Windows also WinFsp (on Linux nothing is fetched), then build. The result is in `dist/`.

```bash
npm run tools
```

```bash
npm run dist
```

To sign the app with a certificate of your own, see [electron-builder's documentation](https://www.electron.build/code-signing.html), and remove `identity` and `hardenedRuntime` from `electron-builder.yml`.

## Test it

```bash
node test/engine.js
```

```bash
node test/app.js
```

The first tests what does the work, without a window. The second goes through the whole app in its window, with a news server that only exists for the test; on Linux without a screen it needs Xvfb. `DMID_APP` names a finished app to test instead of the one in this folder. With `DMID_REQUIRE_DRIVE=1` it opens a real drive on Windows and macOS, and installs WinFsp for that on Windows.

[GitHub does the same](../.github/workflows/desktop.yml) for each change, with the finished app, installed on Windows and on both kinds of Mac (those with an Apple chip [in a run of their own](../.github/workflows/apple-chip.yml)). The packages are attached to each run.

## How it is made

| | |
| --- | --- |
| `main.js` | The window, menus and dialogs, and which requests of the page are allowed |
| `engine/` | The list of uploads and downloads, libraries, and the local web server. It runs in a process of its own and needs no Electron |
| `page/` | The parts of the window that the [web page](../lib/dmid/page/) of `dmid play` does not have |
| `scripts/icons.js` | Draws the icons |

The part that knows Usenet and the links is [`lib/dmid`](../lib/dmid/), the same as in the `dmid` command.

The packages contain [Electron](https://www.electronjs.org/) (MIT licence, and those listed in its `LICENSES.chromium.html`) and, except on Linux, [FFmpeg](https://ffmpeg.org/) (GPL version 3, as a separate program, with its licence and where its source code is). The one for Windows also contains the unmodified installer of [WinFsp](https://github.com/winfsp/winfsp) (GPL version 3 with an exception for free software). Everything else is free of copyright, as in the rest of this repository.
