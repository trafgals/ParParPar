# Watching huge videos on a slow connection

Status: phases 1 and 3 are built. Phase 2 is an idea for later.

## The problem

A 500 GB 8K video at 400 Mbit/s lasts about 2.8 hours. Someone with a 5 Mbit/s connection cannot watch it at any quality if the only version on Usenet is the original.

## Approach

Make small versions once, when the video is uploaded, and post them next to the original. The player picks the one that fits the connection. Nothing has to keep running afterwards, and the small versions cost almost nothing compared with the original:

| Version | Bitrate (cap) | Size for 2.8 hours | Compared with 500 GB |
| --- | --- | --- | --- |
| Original 8K | 400 Mbit/s | 500 GB | |
| 4K (on request) | 16 Mbit/s | 20 GB | 4% |
| 1080p (on request) | 5 Mbit/s | 6.3 GB | 1.3% |
| 480p | 0.75 Mbit/s | 1 GB | 0.2% |

These are upper limits. Field footage in which little moves needs less.

This also solves two other problems: most browsers cannot play 8K camera files at all, but they can play these versions. And they are usually finished long before the 500 GB are uploaded, so people can already watch them.

### Alternatives considered

| Option | Why not |
| --- | --- |
| Convert live on a well-connected server while someone watches | Every viewing downloads the original again, up to 500 GB, and needs a machine that is always on and fast enough for 8K. Phase 3 below covers older uploads better: it does this work once. |
| Layered codecs, where a slow client fetches only the base layer | Saves the extra 1 to 6% of space, but browsers and common players do not support them. |
| Fetch only part of the original, such as every tenth frame | Still far too much data at this bitrate, and awkward to watch. |

## Small versions need a different layout

Measured with a simulated 3 Mbit/s connection, the time until the first video data arrives:

| Layout | Nothing missing | First article missing |
| --- | --- | --- |
| Default: 768 kB articles | 4.3 s | must fetch 49 MB first: over 2 minutes (calculated) |
| 128 kB articles, groups of 64 + 4 | 0.7 s | 23 s |
| 128 kB articles, each with 2 repair articles (`gs=1`, `gp=2`) | 0.7 s | 0.8 s |

With groups, repairing one article means downloading the rest of its group. That is fine on a fast connection and unusable on a slow one. With groups of one, any single repair article is enough to rebuild the lost one. That stores everything three times, but for a 1.3 GB version the extra 2.6 GB are about 0.5% of the 500 GB original.

| Version | Articles | Repair |
| --- | --- | --- |
| 480p | 128 kB | groups of 1 + 2 |
| 1080p | 256 kB | groups of 8 + 3 (repair fetches 2 MB) |
| 4K | 768 kB | groups of 16 + 4 (repair fetches 12 MB) |

Protocol version 1 already allows all of these.

## Phase 1: one link, several versions (built)

`dmid post` first tries on two seconds of the video which way of converting works best. Then it runs `ffmpeg` over the whole video once, which decodes the original a single time and writes all versions and the pictures. Each version is an ordinary upload with its own random salt. A list of them is posted under the original's link; [section 7 of the protocol](PROTOCOL.md#7-small-versions-and-still-pictures) describes it. The [guide](README.md#a-small-version-for-slow-connections) covers how to use it.

**Decisions**

| Question | Decision |
| --- | --- |
| Which versions by default? | 480p only. More sizes on request. |
| A strip of still pictures? | Yes, one every 10 seconds, about 1,000 pictures or 10 MB for a 2.8-hour video. |
| How to make them? | On the graphics chip if possible, even if the files get somewhat larger: they only stand in for the original. |
| Always, or only when asked? | Always, if `ffmpeg` is installed and the file is a video. `--sizes none` or `"small": false` turns it off. |

**Choosing the encoder.** What a computer says it can do and what works are different things: it depends on the chip, the driver, how `ffmpeg` was built, and the format of the video. So `dmid` tries every way on two seconds from the middle of the video, and uses the fastest one that works. The processor is counted at two thirds of its speed, because it is needed for the upload as well. For most chips there are two ways: everything on the chip, or only part of it, for formats that the chip cannot read or scale. On Windows there is one more, if none of these works: through Windows itself. That is for cards whose last driver is too old for the ffmpeg that is installed. For a folder of videos of the same kind this is only tried once.

**Choosing the version.** The page starts with the smallest version. It moves up when the measured speed is enough for the next one, with 30% to spare. While a small version plays, too little is loaded to measure a fast line, so once playback is safe the page also tries out how fast a piece of the next version arrives. It steps down after two stalls within a minute, or one of 8 seconds. The [Android app](../../android/README.md) follows the same rules, but on mobile data it stays with the smallest version.

**Checked** in `test/e2e-dmid-small.js`: on a simulated 3 Mbit/s line, with a third of the 480p version's articles missing, a video starts within seconds with 480p and never fetches any of the original. When the line gets faster it changes to the original, and back when it slows down.

## Phase 2: switching without a pause (not built)

Cut every version at the same 4-second marks (fragmented MP4) and let the local server describe them as an HLS stream with byte ranges. The browser player then changes quality in the middle of playback, as video sites do. The files on Usenet stay single files, so this only changes how they are made and served.

Worth doing only if the pause in phase 1 turns out to be annoying.

## Phase 3: videos that are already uploaded (built)

`dmid preview <link>` runs on any machine with a good connection. It reads the original from Usenet, makes the small versions, posts them and adds the list. This is one full download per video, once. The link you already gave out then offers the small versions too.

## Costs and risks

- **Conversion time.** On the 4-core cloud machine used for development, `ffmpeg` converted a 2-second synthetic 8K H.264 clip to 1080p and 480p at about 16 frames per second. At that speed the 2.8-hour video, at 25 frames per second, takes about 4.3 hours. Real footage, and especially HEVC, can be slower. A graphics chip with video support is much faster, but no such computer was available to measure it. For comparison, uploading 549 GB at 100 Mbit/s takes 12 hours.
- **Disk space.** For the 2.8-hour video, 1 GB of temporary space for 480p, about 8 GB with 1080p, or 28 GB with 4K.
- **A new dependency.** `ffmpeg` is needed to make versions, but not to watch them.
