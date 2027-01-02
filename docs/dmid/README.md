# DMID: stream large files from Usenet

`dmid` posts a file of any size to Usenet and gives you one link. Anyone with the link can start watching straight away and jump to any point, without downloading the rest. Missing articles are repaired while you watch.

This is the command line tool. The same links work in all of these, and each of them can upload, download and play:

- [The app for Windows and macOS](../../desktop/README.md)
- [The app for Android](../../android/README.md)

[The app for Samsung TVs](../../tv/README.md) plays them, but does not upload or download.

For those who want to know more:

- [Protocol](PROTOCOL.md)
- [How watching on slow connections was planned](RENDITIONS-PLAN.md)

## Set up

You need Node.js 22 or later and an account with a Usenet provider. The account must allow posting if you want to upload.

`dmid` runs straight from a copy of this repository, as `node bin/dmid.js`. To get the shorter `dmid` command used below, also run these two:

```bash
npm install --ignore-scripts
```

```bash
npm link --ignore-scripts
```

Enter your server details, then check that the server works. The check posts one test article and reads it back.

```bash
dmid setup
```

```bash
dmid test-server
```

## Upload

```bash
dmid post "reef survey.mp4"
```

This prints the link and saves it next to the file, as `reef survey.mp4.dmid`. Then:

- **Keep the link safe.** It is the only way to find and decrypt the upload.
- **Share it with care.** Whoever has it can watch, and it cannot be revoked. If you want to be able to stop somebody later, give them [a link to a library of their own](#a-link-for-each-person) instead.
- **If the upload is interrupted,** run the same command again. It continues where it stopped, with the same link.

`dmid` also tells you if a video would start slowly because its index is at the end, and if it contains GPS positions.

### Other versions, for slow connections and older devices

A video that takes 400 Mbit/s cannot be watched on a 5 Mbit/s connection. If [ffmpeg](https://ffmpeg.org/download.html) is installed, `dmid post` therefore also makes a 480p version and a strip of still pictures, and puts them in the same link. For a 500 GB video that adds about 1% to the upload. The original is uploaded unchanged at the same time. `dmid` tells you the link as soon as the small version can be watched, usually long before the original is done.

Two more things go into the same link if the video needs them:

- **A version that plays everywhere.** Many browsers, phones and TVs cannot play HEVC, AV1, MKV or DTS sound. For such a video there is one more version, in H.264 with AAC sound and up to 1080p, with all of its sound tracks. Whoever can play the original gets that.
- **Subtitles.** Those inside the video, and files next to it with the same name, such as `reef survey.en.srt` or `reef survey.fr.vtt`. Subtitles that are pictures, as on discs, cannot be shown by browsers and stay in the original.

```bash
dmid post --sizes 480,1080 "reef survey.mp4"
```

| Option | |
| --- | --- |
| `--sizes 480,1080` | Which small versions to make: 240, 360, 480, 720, 1080, 1440 or 2160. The default is 480. `none` leaves out everything in this table. |
| `--no-stills` | Leave out the strip of pictures. |
| `--no-everywhere` | Leave out the version that plays everywhere. |
| `--no-subtitles` | Leave out the subtitles. |
| `--encoder nvidia` | How to make them: `nvidia`, `intel`, `amd`, `vaapi` (Linux), `apple` or `software`. The default, `auto`, tries what the computer has on two seconds of your video and uses the fastest. |

- **Speed.** A graphics chip does this much faster than the processor. If it cannot read the video's format or stops halfway, the next best way is used.
- **Graphics cards on Windows.** AMD Radeon, NVIDIA GeForce and Intel graphics are used directly. The desktop app brings an ffmpeg that also works with the last driver for a GeForce GTX 9 or GTX 10 (580). Newer versions of ffmpeg, from 8.1.2 on, want driver 610, which does not exist for these cards: `dmid` then tries to use the card through Windows. You can also install ffmpeg 8.1.1 instead.
- **HDR videos** get small versions and pictures in ordinary colours, so that they look right on every screen. The processor does that part. An ffmpeg without the filter `zscale` cannot do it (`ffmpeg -filters` lists what yours has): then they look dull on screens without HDR. The desktop app for Windows and macOS brings one that can; on Linux it uses the one that is installed.
- **Small on purpose.** The 480p version takes about 600 kbit/s for the picture, at most 750. It is H.264, which every browser, phone and TV can play.
- **Videos get one by default**, also in [folders of a library](#whole-folders-also-with-millions-of-files), in what is moved into a library, and in what is pasted onto the drive. Left out are videos that are small enough already and, in folders, those below 4 MB. Without ffmpeg, or if a video cannot be converted, it is uploaded without one.
- **Privacy.** Small versions and pictures carry no location, camera name or other details from the original. The original itself is uploaded as it is.
- **Videos that are already uploaded** can get small versions later, under the link you already gave out. Without the file, `dmid` reads the original from Usenet once:

```bash
dmid preview "reef survey.mp4.dmid"
```

If you still have the file, that is quicker:

```bash
dmid preview "reef survey.mp4.dmid" "reef survey.mp4"
```

### How much repair data

Usenet loses articles. An upload therefore gets two kinds of repair data:

- **In each group.** By default, every group of 64 articles gets 4 repair articles, so any 4 of them can go missing. This is what repairs a video while you watch. `--group-size` and `--parity` change the two numbers.
- **Across the groups.** About 1% more is calculated across up to 400 groups at a time. It brings back what has lost more than that, even whole stretches, for `dmid get`, `dmid check` and `dmid heal`. Uploads of less than about 450 MB get none by default.

This is what a 500 GB file survives, in a simulation:

| | Adds | Loss spread by chance | Loss in one piece |
| --- | --- | --- | --- |
| By default | 37 GB (7%) | 4% | 4.9 GB |
| `--parity 8` | 68 GB (14%) | 7% | 4.9 GB |
| `--parity 16` | 131 GB (26%) | 14% | 4.9 GB |
| `--rows 2` | 42 GB (8%) | 5% | 9.8 GB |
| `--rows 0` | 31 GB (6%) | 0.2% | 3 MB |

An upload that was posted without the second kind can get it later, under the link you already gave out. Without the file, `dmid` reads the whole upload once for that.

```bash
dmid rows "reef survey.mp4.dmid" "reef survey.mp4"
```

## Watch

```bash
dmid play "magnet:?xt=urn:dmid:..."
```

Put the link in quotes, because it contains `&`. A `.dmid` file works too. The command prints two addresses: a page with a player, and a stream address for VLC, mpv or any other player that can seek over HTTP.

```bash
dmid play --player mpv "reef survey.mp4.dmid"
```

Keys on the page: space plays and pauses, J and L jump 10 seconds, the arrows left and right 5, 0 to 9 go to a tenth of the video, `,` and `.` go one picture back or on, `<` and `>` change the speed (up to 16×), M turns the sound off and on, and F fills the screen. With the video selected, the arrows up and down change the volume. Point at the line under the video to see the time there, with a still picture if the upload has a strip of them. A link or a `.dmid` file can also be dropped on the page.

**Music** plays one track after the other. While it does, the keys for music on your keyboard or headphones work too.

If the video has subtitles or several sound tracks, there are menus for them. The page remembers the languages that you choose. C turns the subtitles on and off.

**Continue watching.** `dmid` remembers how far you got in each video, on your computer only unless you [connect your devices](#the-same-on-all-of-your-devices), and shows it on the start page. In a library, what you have watched is marked. After an episode of a series the next one begins by itself, unless you stop it. `--private` remembers nothing.

**On a slow connection** the page starts with the smallest version and moves up when the connection can carry more. The menu in the player selects a fixed version, for example always 480p or always the original. The strip of pictures shows what happens in the video: click one to go there.

For another player, choose the version yourself: `dmid play --quality 480p --player mpv ...`

Browsers cannot play every format. If there is another version that yours can play, the page uses that. If there is none and you see no picture, for example with HEVC or MKV, use VLC or mpv.

To let other people on your network watch, add `--listen 0.0.0.0`. Anyone who has the address can watch. It is sent without encryption, so other people on the network could intercept it: use this only on a network you trust, and do not expose it to the internet.

To save the whole file instead, always in original quality unless you add `--quality 480p`:

```bash
dmid get "reef survey.mp4.dmid"
```

An interrupted download continues when you run the same command again.

## Share a library

A library is one link for many files. Whoever opens it sees them with titles, cover pictures and details, can search and sort them, and picks what to watch. You can change the library at any time, and its link stays the same. Every file also keeps its own link.

```bash
dmid library new reef.json --title "Reef surveys 2026" --detail "Owner=Field unit 3"
```

This makes the library file. **Keep it safe, and do not share it:** without it nobody can change the library any more, and whoever has it can.

Upload a new file and add it in one go:

```bash
dmid post --library reef.json --title "Low tide, north side" --detail "Species=Epaulette shark" "reef survey.mp4"
```

Or add files that are uploaded already, then publish the library:

```bash
dmid library add reef.json "drone 1.mp4" "drone 2.mp4"
```

```bash
dmid library publish reef.json
```

This prints the link of the library. It works everywhere that the link of a file does: `dmid play`, `dmid check` and `dmid heal`, which look after the whole library, and the apps.

### Whole folders, also with millions of files

A library can hold whole folders, just as they are on your disk. This is for collections that nobody wants to describe file by file: photos, documents, an archive. There can be any kind and any number of files in them.

```bash
dmid library folder archive.json "D:\Photos" "D:\Papers"
```

```bash
dmid library publish archive.json
```

`publish` uploads what is in the folders. Run it again later, and it uploads only what is new or has changed. You can stop it with Ctrl+C at any time: the next `publish` goes on from there.

- **Small files are packed together** into uploads of up to 1 GB, so that a million of them do not take millions of articles. Files of 64 MB and more are uploads of their own.
- **Videos of 4 MB and more get a 480p version** when they are uploaded, like with `dmid post`, if ffmpeg is installed and they are not small enough already. So they are uploads of their own too. If it cannot be made, the video is uploaded without it. The settings under `small` hold here too, and `"small": false` turns it off.
- **Deleting takes nothing back.** What you delete or change on your disk is gone from the library with the next `publish`. But whoever has opened the library before may still be able to read the old version.
- **Everything in the folder can be read by whoever has the link.** Library files are left out, because they hold the key. Look through the folder for anything else that should stay private, such as passwords.
- Files that something is writing to just now wait for the next `publish`. Links to other places on the disk are left out. `publish` says which files these are.
- To see changes in titles without looking through the folders again, use `publish --keep-folders`. To take a folder out: `dmid library remove archive.json Photos`.

`dmid library show <link>` lists the topmost folders, and `dmid library show <link> Photos/2026` one of them. The web page of `dmid play <link>` shows them too, finds files by their name, and plays or saves them. To open them with other programs, use [a drive](#libraries-as-a-drive).

### Move into the library, and free the disk

To keep files in a library without keeping them on your computer as well:

```bash
dmid library move archive.json "D:\Card"
```

It uploads the folder from where it is, publishes the library, downloads everything again and compares it byte for byte, and only then deletes the files. The entries stay in the library. Files can be moved too, not only folders. In the desktop app: **Move folders in**, in the library.

Before you do this with anything that matters, know what you give up:

- **The files are then only on Usenet.** Damage can only be repaired from the repair data that was uploaded with them, not from an original.
- **They last only as long as your news provider keeps articles.**
- **Keep a copy of the library file.** Without its key the library cannot be changed, and without the file or a link to it nobody can find the files. An older copy will do: when you publish from it, it first takes over what was added since then.
- **The small versions are ready first.** If a video [gets a 480p version](#other-versions-for-slow-connections-and-older-devices), it is deleted here only after that is uploaded as well, or could not be made.

So use it for what you do not need badly, or have another copy of.

- A file is only deleted if the published list has it, all of its upload is on the server, and what is read back is the same. What fails any of these stays, and you are told why. Run the command again later.
- Reading everything back downloads about as much as was uploaded.
- A folder that was moved in can be filled and moved again, like an inbox. Nothing leaves the library just because it is gone from the folder.
- A new file with the same name as one that was moved is not uploaded, because it would take the only copy's place. Rename it.
- To take something out: `dmid library remove archive.json "Card/2026/clip.mp4"`, then publish. Taking out a whole moved folder needs `--forget`.

#### An inbox to cut and paste into

```bash
dmid library inbox archive.json "D:\To Usenet"
```

Whatever you cut and paste into that folder, or save there, is moved into the library the same way, and then disappears from the folder. It runs until you stop it with Ctrl+C. In the desktop app: **Choose an inbox**, in the library.

- On the same disk as the files, cutting and pasting takes no time and no extra space.
- A file is taken once it has not changed for two minutes, so that one that is still being copied is left alone. Files that end in `.part`, `.tmp` or `.crdownload` are never taken.
- A second file with a name that the library has already is renamed, for example to `clip (2).mp4`.

You can also [paste straight into the library on a drive](#paste-into-your-own-library).

### A link for each person

The link of a library is the same for everybody, and nobody can take it back. So that you can stop somebody later, give each person a link of their own:

```bash
dmid library give reef.json "Anna" "Ben"
```

```bash
dmid library publish reef.json
```

The first command prints the links. They work once the library is published. If you change the library, everybody sees that, whichever link they have.

```bash
dmid library stop reef.json "Anna"
```

From now on, Anna's link gets no more updates: she sees the library as it was. The others notice nothing. **What was in it until then she can still open**, because she knows the links of those files, and what is on Usenet cannot be taken back. `dmid library stop --shared reef.json` does the same with the link that everybody shares.

### Series, dates and places

When you add a file, `dmid` looks at what is known about it: the title in the video itself, a name such as `Reef.S02E05.mkv`, and an `.nfo` file next to it, as Kodi and others write them. From these it takes the title, the series with season and episode, and the date. An `.nfo` file can add a description, the director and the genre. It asks nobody on the internet. `--no-guess` turns that off.

**Where** something was filmed stays out, because everybody who can open the library could see it. If you want it in, add `--places`, or put `"places": true` into the library file so that it applies to all new files.

A library shows a series as one entry, with its seasons and episodes inside.

### TV, movies, music and other files

One library can hold all of them. Whoever opens it sees a section for each kind that there is:

| Section | What is in it |
| --- | --- |
| **TV** | Videos that belong to a series |
| **Movies** | All other videos |
| **Music** | Sounds: albums, single songs, audio books |
| **Other** | Everything else, such as books, pictures and archives |

To put a file elsewhere, add `--category tv`, `movies`, `music` or `other`, or use the column `category` in the spreadsheet.

Libraries can be very large: there is room for 50,000 files in each section. With more than 5,000 files, or 8 MiB of titles and details, `dmid` posts the list in parts. After a change it only posts the parts that are different, and the web page and the apps only read the section that somebody opens. For 18,900 files, the whole list takes 2 MB and one new title 0.3 MB, repair data included. Versions of `dmid` and the apps that do not know these sections yet show such a divided library as empty, so everybody needs new ones.

For very many files, do not add them one by one: export the spreadsheet, put a line for each file into it with its link in the column `link`, and import it again.

### Music

Add songs like any other file: MP3, M4A, AAC, FLAC, Ogg, Opus and WAV.

```bash
dmid library add reef.json "The Herons/Low Tide"/*.mp3.dmid
```

`dmid` reads artist, album, track and disc from the files (this needs [ffmpeg](https://ffmpeg.org/download.html)), and takes the cover that is inside them, or else a picture called `cover`, `folder`, `front` or `album` in the same folder. A library shows an album as one entry, with its tracks in their order. They follow each other at once.

In the spreadsheet and in the library file, an album is a `series` whose `episode` is the track and whose `season` is the disc. The column `artist` says who plays.

The programs do not remember where you stopped in a song, but they do in anything longer than ten minutes, such as an audiobook.

### Titles, covers and details

The quickest way to edit many files is a spreadsheet:

```bash
dmid library export reef.json reef.csv
```

Each file has a line there, and each kind of detail a column. The columns `series`, `season`, `episode`, `artist`, `date`, `place` and `category` have a meaning of their own. Add whatever columns you like, such as species, site, date or camera, and change the order of the lines to change the order in the library. Then:

```bash
dmid library import reef.json reef.csv
```

```bash
dmid library publish reef.json
```

You can also edit the library file itself in a text editor. This is one entry of its list of `files`:

```json
{
	"title": "Low tide, north side",
	"link": "magnet:?xt=urn:dmid:...",
	"cover": "1:30",
	"details": { "Species": ["Epaulette shark", "Reef heron"], "Site": "Low Isles" }
}
```

`cover` is one of these:

| Cover | |
| --- | --- |
| Nothing | `dmid` picks a frame of the video |
| `1:30` | The frame at that time |
| `photo.jpg` | A picture file, seen from the folder of the library file |
| `none` | No cover |

The library itself can have a cover too, a picture file. Without one it shows the first cover of its files.

Covers are made small, and leave out what a photo says about where and when it was taken. Making them needs [ffmpeg](https://ffmpeg.org/download.html). `dmid library publish` only posts what has changed.

### Good to know

- **The link of a library is a key to every file in it.** Whoever has it can watch all of them and pass them on. You can [stop its updates](#a-link-for-each-person), but not take back what was in it. Taking a file out of the library hides it, but its own link goes on working for those who have it.
- **Viewers cannot change a library.** Every list is signed with a key that only your library file holds.
- **Viewers see a change** when they open the library the next time. An open page looks again when you come back to the list.
- A library can hold 50,000 files in each of its four sections, and be changed about 4,000 times.

## Libraries as a drive

A drive on your computer shows libraries as folders, and every program can open the files in it: video players, office programs, the file manager. No file is downloaded before something reads it.

```bash
dmid drive "magnet:?xt=urn:dmid-library:v1:..." "magnet:?xt=urn:dmid-library:v1:..."
```

Every library is a folder of its own. In it are TV, Movies, Music and Other, as far as there are files for them, and below that the series, seasons, artists and albums. Whole folders that the owner has put into the library are next to those, just as they were on the owner's disk. If two libraries have the same name, the second gets a number. `--at` says where the drive should be: a letter such as `X:` on Windows, an empty folder elsewhere. Without it, Windows takes a free letter, and macOS uses the folder `DMID` in your home folder. Ctrl+C closes the drive.

The [desktop app](../../desktop/README.md#the-drive) does the same without a command, and can open the drive whenever it starts. On Android, libraries can be shown in the [phone's Files app](../../android/README.md#libraries-in-the-phones-files-app).

What it needs:

| | |
| --- | --- |
| **Windows 10 and 11** | [WinFsp](https://github.com/winfsp/winfsp), a free driver. Install it once with `winget install WinFsp.WinFsp`, which asks for the administrator |
| **macOS** | nothing |
| **Linux** | `mount.nfs` (package `nfs-common`), and root: `sudo DMID_CONFIG="$HOME/.config/dmid/config.json" dmid drive ...`, because `sudo` alone would look for the settings of root |

WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos, <https://github.com/winfsp/winfsp>

Good to know:

- What is in a library cannot be changed through the drive. Its owner changes it with `dmid library`, and that shows up within a few minutes. The owner can also [paste files into it](#paste-into-your-own-library).
- Whatever reads a file gets it from the news server: programs that go through all files, such as virus scanners, search indexes and backups, download the whole library. Exclude the drive there. Even a few bytes of a file cost one article, up to 768 kB.
- What has gone missing is repaired while it is read. What cannot be repaired is an error, never wrong data.
- If the news server cannot be reached, programs wait for up to half a minute and then get an error. That does not mean that a file is gone.
- Files keep the names under which they were uploaded. On Windows, characters that are not allowed there, such as `:` and `?`, look like small boxes.
- A library can hold any kind of file, and so can the drive. Think twice before you start a program from somebody else's library.

### Paste into your own library

With the file of your library, instead of its link, and `--write`, you can put files into it on the drive:

```bash
dmid drive --write archive.json
```

Cut or copy files and folders, and paste them into the library's folder on the drive. In the desktop app: **Allow pasting**, next to the library under **Drive**. What you have cut disappears from where it was, as with any other drive. What you have pasted is there at once, and is [moved into the library](#move-into-the-library-and-free-the-disk) in the background: uploaded, read back, compared, and only then deleted on this computer. What is said there about files that are only on Usenet holds here too.

- **Until it is uploaded, a file waits on this computer**, in the folder `archive.json.drive` beside the library file, or in the folder that you choose with `--buffer`. So there is a complete copy at any time, also if the computer crashes or the connection is lost. The next time you open the drive with `--write`, it goes on. What was still being copied when the drive was closed is never uploaded, and you are told where it is.
- **If the disk gets full**, copying waits until something was uploaded, and then goes on by itself. 1 GB always stays free. While you cut and paste, a file is there twice for a moment, so a single file has to fit into the free space. For larger ones use `dmid library move`, which uploads them from where they are.
- Paste folders into the library, and files into its folders. Files cannot be directly in the library, next to TV and Movies.
- This works with new folders, and with those that were moved into the library before. A folder that the library gets from your disk (`dmid library folder`) cannot be changed on the drive: change it on your disk.
- Until something is uploaded, you can rename, change and delete it. Afterwards it cannot be changed any more, also not replaced by a file with the same name.
- Uploading begins half a minute after the last file was copied on Windows, and two minutes after it elsewhere, where the drive is not told that a program has finished. If you paste again soon after an upload, up to five minutes later.
- Only one program at a time can do this for a library.

## The same on all of your devices

Your computers, phones and TVs can share one "Continue watching" and one list of libraries. They tell each other with small encrypted notes on Usenet, so there is no account and no server in between. This is off until you turn it on.

On the first device:

```bash
dmid devices connect
```

This prints a link, in a terminal also as a QR code for the app on your phone. On another computer:

```bash
dmid devices connect "magnet:?xt=urn:dmid-sync:..."
```

On a TV, choose **Your devices** and send it this link with your phone.

### Send to my TV

Once your TV is connected, you never have to type a link there. Press **Send to my TV** next to a film or a library: in the desktop app, on the page of `dmid play`, or in the app on your phone. Or use the command line:

```bash
dmid devices send "magnet:?xt=urn:dmid:..."
```

It appears at the top of the first page of the app on your TV, within about a minute if that is open, and otherwise the next time you open it. This works from anywhere, because it is a note like the others: your phone does not have to be at home. Once you have opened it, it moves to **Continue watching** or **Libraries**. To take it back before that, take it off the list on any of your devices.

- **The device you send from has to be allowed to post.** It says so if it is not.
- **It does not turn the TV on**, and does not start anything there by itself.
- **All of your devices need the current version.** An older app on the TV shows a film that you have sent under **Continue watching**.
- **Small files in the folders of a library** cannot be sent, because they have no link of their own. Send the library.

### Good to know

`dmid devices` shows how things stand, and `dmid devices disconnect` leaves this computer out again. Other things to know:

- **If you have more than one TV**, all of them show what you have sent until you open it on one.
- **Keep this link to yourself.** Whoever has it sees what you watch, and gets the links of all your libraries and of the videos you have begun.
- **If you lose a device**, disconnect the others and connect them again with a new link. The lost one hears nothing more, but keeps what it knew.
- **At least one device has to be allowed to post.** The others can listen.
- **It takes a moment.** A device posts a note when you stop watching, and the others see it when they look for it: usually within a minute.
- **What outsiders can see:** that somebody posted a note of always the same kind, and when. Nobody can read it, tell that notes belong together, or see whose they are. Your provider knows which account posted them.

## Keep an upload alive

Articles disappear over time. `dmid check` finds out what is gone, and `dmid heal` rebuilds it from the rest and posts it again:

```bash
dmid check "reef survey.mp4.dmid"
```

```bash
dmid heal "reef survey.mp4.dmid"
```

If you still have the file, name it too. Then what is missing is taken from there, and even what is beyond repair can be brought back. `dmid` only reads a few articles from Usenet, to make sure that it is the right file:

```bash
dmid heal "reef survey.mp4.dmid" "reef survey.mp4"
```

- **Do it regularly**, for example every two weeks, so that losses do not add up. The apps for Windows, macOS and Android do that by themselves for what you upload with them.
- `check` exits with 0 if everything is there, 1 if something is missing but can be rebuilt, 2 if data is lost, and 70 if it could not find out, for example because the server cannot be reached.
- Both commands include the small versions and the pictures, and for a library all of its files.
- Add `--full` to download and verify the content as well.
- Each article can be posted 5 times in total.

Usenet is not an archive. Providers drop articles when they choose to, so do not make this the only copy of anything you need.

## Settings

`dmid setup` writes `~/.config/dmid/config.json`, readable only by you. If `XDG_CONFIG_HOME` is set, the file is `$XDG_CONFIG_HOME/dmid/config.json`, and on Windows it is `%APPDATA%\dmid\config.json`. You can also write it yourself:

```json
{
	"servers": [
		{ "host": "news.example.com", "user": "me", "pass": "secret", "connections": 20 },
		{ "host": "other.example.net", "user": "me", "pass": "secret", "connections": 10 }
	],
	"post": { "groups": ["alt.binaries.test"], "from": "poster <poster@example.com>" },
	"small": { "sizes": [480], "stills": true, "everywhere": true, "subtitles": true, "encoder": "auto" }
}
```

- Articles that the first server does not have are fetched from the next one.
- Posting uses the server marked `"post": true`, or else the first.
- `port` and `tls` default to 563 and `true`. The port can also be part of `host`, as in `news.example.com:443`.
- `ca` names a PEM file with an extra certificate to trust, for a server with its own certificate.
- `from` is public. Do not use a real address. Without it, `dmid` uses a neutral one, and it warns you if yours looks real.
- `small` says which other versions `dmid post` makes. `false` turns them off.

These environment variables override the first server: `DMID_HOST`, `DMID_PORT`, `DMID_TLS`, `DMID_USER`, `DMID_PASS`, `DMID_CONNECTIONS`. `DMID_GROUPS` and `DMID_FROM` override the `post` settings, `DMID_CONFIG` names another settings file, and `DMID_FFMPEG` the ffmpeg program to use.

## What to expect

| | |
| --- | --- |
| Articles for 500 GB with the defaults | 698,806, about 555 GB to upload |
| Temporary disk space while uploading | about 1% of the file, next to it |
| Checking 500 GB | one or two minutes on a good connection. This reads nothing, it only asks what is there |
| Repairing more than a group can itself | about 0.3 GB to read for each missing article of a group |
| Memory while watching | up to about 256 MB of cached video per open link, plus overhead |
| Connection needed to watch | faster than the video's own bitrate; about 1 Mbit/s for the 480p version |
| Temporary disk space for small versions | about 0.35 GB per hour of video for 480p, 2.3 GB for 1080p |
| Delay when a missing part is met | the time to fetch its group once: 49 MB with the defaults |

## Updates

If you give the apps to other people, you can also give them new versions through Usenet. This is a library like any other, whose files are the packages of the apps. Every app looks into it once a day, and takes only what is signed with the key in your library file.

```bash
dmid library new updates.json --title "DMID"
```

For each new version, post its packages and publish them. The names say what they are for and which version they have: `DMID-1.5.0-win-x64.exe`, `DMID-1.5.0-mac-arm64.dmg`, `dmid-2.4.apk`. If a name does not, as with `dmid-tv.wgt`, add `--version 1.3.0`.

```bash
dmid release updates.json DMID-1.5.0-win-x64.exe DMID-1.5.0-mac-arm64.dmg dmid-2.4.apk
```

This prints the link of the library. The apps have to know it, in one of these ways:

- **Built in.** Add it to the repository as a secret with the name `DMID_UPDATES`, next to those [below](#test-with-a-real-server). The packages that GitHub builds then have it. Do not commit it: that would tie what you post to this project for everybody to see. Whoever has a package can find it in there.
- **By hand.** Paste it into the settings of the app, under **New versions come from**.

What happens then depends on the system. On Windows, macOS, Linux and Android the app says that there is a new version, and downloads it when somebody asks for that. Windows then installs it. On macOS you drag it to your applications as the first time, and Android asks before it installs anything. The app for Samsung TVs can only say that there is a new version, because a TV does not let apps install anything.

**Keep `updates.json` safe, and keep it to yourself.** Whoever has it can offer programs to everybody who uses your apps.

## Test with a real server

```bash
npm run test:live
```

This uses your own server settings. It posts a 10-second test video with a 480p version, checks it, downloads it, and plays it with as many articles missing as can be repaired. That posts about 10 MB each time, which cannot be removed. Without ffmpeg it uses a file of random data instead, skips the 480p version, and posts about 6 MB.

GitHub runs the same test for each change to `dmid`, once it knows a server. In the repository, open Settings > Secrets and variables > Actions, and add these **repository secrets**:

| Secret | |
| --- | --- |
| `DMID_HOST` | Name of the news server, such as `news.example.com` or `news.example.com:443`. Without a port, 563 is used |
| `DMID_USER` | User name |
| `DMID_PASS` | Password |

On the Variables tab of the same page you can also set `DMID_CONNECTIONS` (4 if not set) and `DMID_GROUPS` (`alt.binaries.test`).

If the account may not post, which new accounts sometimes cannot for some days, only the connection and the login are tested, and the run says so in a warning.

GitHub encrypts secrets, hides them in logs, and does not give them to pull requests from forks. But anyone who may push to the repository can write a workflow that reads them. Use a separate, small account.

## Publish a release from GitHub Actions

[`publish-usenet.yml`](../../.github/workflows/publish-usenet.yml) is a reusable workflow. Another repository calls it with the tag of one of its releases: every file of the release is posted, encrypted and with a link of its own, and the links go into the release's notes. The head of the file shows how to call it. Anyone who can read the notes can download the files.

## Use from Node.js

```js
const dmid = require('./lib/dmid');

(async () => {
	const { servers, posting } = dmid.config.load();
	const pool = new dmid.Pool(servers[0]);

	const { text, link } = await dmid.upload({ file: 'reef.mp4', post: pool, read: [pool], posting });
	console.log(text);

	const reader = new dmid.Reader(link, [pool]);
	for await(const data of reader.stream(1e6, 1e6 + 999)) { /* 1000 bytes from position 1 MB */ }

	pool.close();
})();
```
