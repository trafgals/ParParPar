# Plan: watching huge videos on a slow connection

Status: proposal, nothing here is built yet, except where it says "works today".

## The problem

A 500 GB 8K video at 400 Mbit/s lasts about 2.8 hours. Someone with a 5 Mbit/s connection cannot watch it at any quality, because the only version on Usenet is the original.

## Recommendation

Make small versions once, when the video is uploaded, and post them next to the original. The player picks the one that fits the connection. Nothing has to keep running afterwards, and the small versions cost almost nothing compared with the original:

| Version | Bitrate (cap) | Size for 2.8 hours | Compared with 500 GB |
| --- | --- | --- | --- |
| Original 8K | 400 Mbit/s | 500 GB | |
| 4K (optional) | 16 Mbit/s | 20 GB | 4% |
| 1080p | 5 Mbit/s | 6.3 GB | 1.3% |
| 480p | 1 Mbit/s | 1.3 GB | 0.3% |

These are upper limits. Field footage in which little moves needs less.

This also solves two other problems: most browsers cannot play 8K camera files at all, but they can play these versions. And the small versions can be posted first, so people can watch while the 500 GB is still uploading.

### Alternatives considered

| Option | Why not |
| --- | --- |
| Convert live on a well-connected server while someone watches | Every viewing downloads the original again, up to 500 GB, and needs a machine that is always on and fast enough for 8K. Phase 3 below covers older uploads better: it does this work once. |
| Layered codecs, where a slow client fetches only the base layer | Saves the extra 1 to 6% of space, but browsers and common players do not support them. |
| Fetch only part of the original, such as every tenth frame | Still far too much data at this bitrate, and awkward to watch. |

## Works today

A small version is just another file, so you can make and post one by hand now. You then share two links.

```bash
ffmpeg -i original.mp4 -map 0:v:0 -map 0:a:0? -map_metadata -1 -vf scale=-2:480 -c:v libx264 -preset veryfast -crf 25 -maxrate 1M -bufsize 2M -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart small.mp4
```

```bash
dmid post small.mp4 --chunk-size 128000 --group-size 1 --parity 2
```

The second command's options matter on slow connections, as the next section shows.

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

## Phase 1: one link, several versions

**Uploading.** `dmid post --previews video.mp4`:

1. Runs `ffmpeg` once, decoding the original a single time and writing all versions.
2. Posts the smallest version first and the original last. Each version is an ordinary upload with its own random salt.
3. Posts a list of the versions, so that the link to the original leads to all of them.

Location data is removed from the small versions unless you ask to keep it.

**The list of versions** is one new article type, `m`. It is addressed and encrypted like any other article of the original upload, so only people with the link can find it:

```json
{ "versions": [ { "label": "480p", "height": 480, "bitrate": 1000000, "type": "video/mp4", "link": "magnet:?xt=urn:dmid:..." } ] }
```

- Article `m:0` is the first list, and `m:1` to `m:7` can replace it. The player asks for all eight at once and uses the highest that exists. Versions can therefore be added later without changing the link.
- Each list is posted three times, under attempts 0 to 2, because nothing else protects it.
- Links stay the same. Current players ignore the list and play the original.
- You can also hand out only the link to a small version. It does not reveal the original.

**Watching.** The page gets a quality menu. "Auto" compares the measured download speed with each version's bitrate and picks the best one that needs less than 70% of it. If playback stalls twice, it steps down. Switching reloads the video at the same time position, with a short pause. The command line gets `dmid play --quality 480p`, and `dmid get --quality 480p` for downloads.

**Done when:** in a simulated 3 Mbit/s test, a link to an 8K upload starts playing 480p within 5 seconds, never stalls in 5 minutes, and never fetches any of the original.

## Phase 2: switching without a pause

Cut every version at the same 4-second marks (fragmented MP4) and let the local server describe them as an HLS stream with byte ranges. The browser player then changes quality in the middle of playback, as video sites do. The files on Usenet stay single files, so this only changes how they are made and served.

Worth doing only if the pause in phase 1 turns out to be annoying.

## Phase 3: videos that are already uploaded

`dmid preview <link>` runs on any machine with a good connection. It reads the original from Usenet, makes the small versions, posts them and adds the list. This is one full download per video, once. The link you already gave out then offers the small versions too.

## Optional: a picture index

Hours of field footage often show nothing. One small picture every 10 seconds is about 1,000 pictures or 10 MB for a 2.8-hour video. Shown as a strip under the player, it lets someone on a very slow connection find the interesting minutes before loading any video.

## Costs and risks

- **Conversion time.** On the 4-core cloud machine used for development, `ffmpeg` converted a 2-second synthetic 8K H.264 clip to 1080p and 480p at about 16 frames per second. At that speed the 2.8-hour video, at 25 frames per second, takes about 4.3 hours. Real footage, and especially HEVC, can be slower. A graphics card with video support is much faster. For comparison, uploading 549 GB at 100 Mbit/s takes 12 hours.
- **Disk space.** About 8 GB of temporary space for 1080p and 480p, or 28 GB with 4K.
- **A new dependency.** `ffmpeg` is needed to make versions, but not to watch them.

## Decisions for you

1. **Which versions by default?** I suggest 1080p and 480p, with 4K as an option.
2. **Should `dmid post` make them automatically** for videos above some size, or only when asked? I suggest only when asked, because conversion takes hours.
3. **Is the picture index useful** for how your viewers work?
