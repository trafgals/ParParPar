# DMID for Samsung TVs

Plays DMID links and libraries on a Samsung TV. The TV reads from Usenet itself and repairs what is missing, so no computer has to run next to it. The links are the same as those of the [`dmid` command](../docs/dmid/README.md) and the apps for [Windows, macOS](../desktop/README.md) and [Android](../android/README.md). Upload with one of those: the TV only plays.

It is made for TVs with Tizen 6.0 or later, which is what those of 2021 have, such as the Q70A.

> **Not tried on a real TV yet.** Samsung has no TV to test on for free. The app is tested in the browser and the Node.js version that a TV of 2021 has, with a stand-in for the TV's player that behaves as Samsung documents it, bad habits included that others have reported. If something does not work on yours, see [If something goes wrong](#if-something-goes-wrong).

You need an account with a Usenet provider, and a computer once, to install the app.

## Install

A Samsung TV takes an app from outside of Samsung's store only if it was signed for that very TV. The free program [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung) does that. It is made by others, neither by Samsung nor by us, and asks you to sign in to a Samsung account. If you would rather not do that, use [Samsung's own tools](#with-samsungs-own-tools).

1. **Get `dmid-tv.wgt`**, or [build it](#build-and-test).
2. **Prepare the TV.** Connect it to the same network as your computer. Open **Apps** and enter `12345`: with the number keys of the remote, or with its **123** button and the numbers on the screen. If nothing happens, choose **App Settings** at the end of that page first. Turn **Developer mode** on, enter the IP address of your computer, and choose **OK**.
3. **Restart the TV:** hold the power button of the remote until Samsung's logo comes, or pull the plug for half a minute. Turning it off and on is not enough. The page **Apps** now says *Develop mode* at the top.
4. **Install.** Start Apps2Samsung on the computer, version 3.3.1 or later, and choose your TV. Then choose **Install a file…** and `dmid-tv.wgt`. The first time, it asks you to sign in to Samsung.
5. **Open DMID** on the TV. It is on the page **Apps**.

If the TV does not start the app any more some day, the signature has run out: Samsung's are said to last about a year. Install the app again, then.

On Windows 11, *Smart App Control* can refuse to start Apps2Samsung. It has no exception for a single program, and once turned off it may not come back without setting up Windows again. Better use another device: Apps2Samsung is also there for macOS, Linux and Android.

## Use

The first time, the TV asks for your news server and shows a code. Scan it with a phone that is on the same network, and enter address, user name and password there. **Test and save** also works with the remote, if you have no phone at hand. Later, **Add a link** shows such a code too, to paste the link of a film or a library on the phone.

**Your devices** connects the TV with your phones and computers, so that all of them know what you have watched, how far, and which libraries you have. Choose **Connect a device** in the settings of one of those, copy the link, and send it to the TV in the same way. This only goes over Usenet, and [only your own devices can read it](../docs/dmid/README.md#the-same-on-all-of-your-devices).

**Send to my TV** in the app on your computer or phone then puts a film or a library at the top of the first page here, without a code or a link to type. It is there within about a minute if the first page is open, and otherwise when you come back to it. [More about that](../docs/dmid/README.md#send-to-my-tv)

What you enter on the phone goes straight to the TV, encrypted with a key that is only in the code. It never leaves your network.

| Button | While a film is playing |
| --- | --- |
| **OK** or ⏯ | Pause, and go on |
| **Left**, **Right** | Look for a place, 10 seconds at a time, with a picture of it. Hold the button to go faster. **OK** goes there at once |
| **Down** | To the buttons: from the beginning, next, sound and subtitles, and quality |
| **Back** | Stop. The TV remembers the place |

A library with several kinds of files has a button for each of them at the top: **TV**, **Movies**, **Music** and **Other**. If its owner has put whole folders into it, **Folders** shows them as they are on the owner's disk, and the search looks in all folders below the one on show. A library shows a series or an album as one entry. After an episode the next one begins by itself, unless you choose **Not now** within ten seconds. The tracks of an album follow each other at once.

On the first page, the red button takes something off the list. TVs of 2021 show the colours with the **123** button.

## Good to know

- **An 8K original does not play on a 4K TV** such as the Q70A, which can show up to 3840 × 2160 pixels. Formats for editing such as ProRes do not play at all, only H.264, H.265, VP9 and AV1. The app then plays the best small version that your connection can carry. So give your uploads one or two larger ones, for example with `dmid post --sizes 480,1080,2160`, or in the settings of the other apps. For uploads that are there already, [`dmid preview`](../docs/dmid/README.md#a-small-version-for-slow-connections) adds them, and the link stays the same.
- **The quality** suits your connection: the TV measures that before the film starts. If the film stops too often, it goes on in a smaller version, and it can become better again when you jump to another place. The button **Automatic** lets you choose one yourself.
- **What is missing** is repaired while you watch. The TV skips a place that it cannot repair. Downloading the file with one of the other apps often still brings back all of it.
- **New versions:** if the app was [built with the link for that](../docs/dmid/README.md#updates), the first page says when there is one. A TV does not let an app install anything, so install it from a computer like the first time.
- **Your login** is kept in the app's own storage on the TV, and not encrypted there. Uninstalling the app deletes it.
- **Connections:** the TV uses as many as you enter, and never more than 20. Your provider counts them together with those of your other devices.

## If something goes wrong

- **It cannot be installed:** does the page **Apps** say *Develop mode* at the top? If not, restart the TV as in step 3. The TV only listens to the computer whose address you entered in step 2, and that address can change.
- **The phone cannot open the page:** it has to be on the same network as the TV, not on mobile data or a guest network.
- **Anything else:** choose **News server > Technical details**, and take a photo of the screen. It shows the model of the TV, the versions of its software and of the app, how much memory the app uses, how many entries your list has, and the last messages, such as what the TV's player answered. Those can name your news server and the files, but never the password or a link.

## Build and test

You need Node.js 22.2 or later, and nothing else.

```bash
node tv/build.js
```

This writes `tv/dist/dmid-tv.wgt`. If `DMID_UPDATES` holds the link of a library with new versions, the app looks there. Whoever gets the `.wgt` can read that link in it, so use a library that has nothing else in it. There are three test files. Only the last one needs Chrome or Chromium:

```bash
node tv/test/unit.js
```

```bash
node tv/test/service.js
```

```bash
node tv/test/app.js
```

`DMID_TV_BROWSER` and `DMID_TV_NODE` name the old versions to use for that. [`tv.yml`](../.github/workflows/tv.yml) shows where to get them, and tests with them and with current ones.

### With Samsung's own tools

1. Make a *Samsung* certificate for your TV, with Samsung's [extension for VS Code](https://developer.samsung.com/smarttv/develop/tools/additional-tools/vscode/creating-certificates.html) or with [Tizen Studio](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html). It needs the ID of the TV, which is under **Support > Contact Samsung > Unique Device ID**.
2. Unpack `dmid-tv.wgt`, which is a ZIP archive, into an empty folder.
3. Sign it. The command prints the name of the file that it has made.

```bash
tizen package -t wgt -s NAME_OF_THE_CERTIFICATE -- FOLDER
```

4. Connect to the TV, after steps 2 and 3 of [Install](#install), and send it there. The name is the one from step 3 here, and `FOLDER` is where that file is.

```bash
sdb connect ADDRESS_OF_THE_TV
```

```bash
tizen install -n NAME_OF_THE_FILE.wgt -- FOLDER
```

## How it works

The app has two parts, because a page on a TV can neither open a connection to a news server nor hand its player anything but an address.

- **`service/`** runs in the TV's Node.js, in the background. It is the web server of the `dmid` command (`lib/dmid/server.js`), packed into one file by `build.js`, on `http://127.0.0.1:28465`. `node12.js` adds what the old version lacks. Repairs are done in small steps, so that everything else goes on meanwhile. It keeps nothing: the page tells it the news server, the links and what was watched, and starts it again if the TV has ended it. Ten minutes after the last question, it ends itself.
- **`page/`** is what you see. `video.js` plays films with Samsung's AVPlay, which knows more formats than a `<video>` and draws behind the page. `player.js` decides which version to play, and what to do when something fails. `subtitles.js` draws the subtitles, because AVPlay does not know them. `folders.js` reads the folders of a library, only as far as somebody scrolls. `seen.js` keeps what was watched.
- **`service/door.js`** and `phone.html` are the page that a phone gets. It is only there while the code is on the screen.
