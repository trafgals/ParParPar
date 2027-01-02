# DMID protocol, version 1

DMID stores one file as a set of encrypted Usenet articles that can be found again from a single link. There is no index file: a viewer calculates the name of every article from the link, so it can fetch any part of the file directly.

All numbers are decimal. `HMAC` is HMAC-SHA256. Text that is hashed or authenticated is ASCII.

## 1. Properties

| Someone who has | can | cannot |
| --- | --- | --- |
| Nothing but access to Usenet | see that encrypted articles exist, their size, and the posting account's `From` header | read the content, or tell which articles belong together from their names |
| The link, and access to Usenet | find and decrypt every article that still exists, and rebuild groups that have lost no more than `gp` articles, or more with the help of extra rows (section 9) | |
| The link, and an account that may post | also post replacements, a new list of small versions (section 7), and extra rows (section 9) | withdraw anything |
| The link of a library (section 8) | see its list, and everything that the links in it give access to | change the list |

- Everything is derived from the link, so nothing proves who posted an article. Someone with the link cannot change an article that exists, but they can fill in one that is lost, post a list that points to small versions of something else, or post repair data that is made from something else, where there is none yet.
- There is no way to revoke a link, and no way to recover an upload whose link is lost.
- Articles posted together from one account at one time can still be linked by their timing and size.

## 2. Link

```
magnet:?xt=urn:dmid:<salt>&xl=<bytes>&cs=<chunk size>&gs=<group data>&gp=<group repair>&v=1&dn=<name>
```

| Field | Meaning | Allowed |
| --- | --- | --- |
| `xt` | `urn:dmid:` and the salt: 32 random bytes as base64url without padding (43 characters) | exactly 32 bytes |
| `xl` | exact file length in bytes | 1 to 2^53 - 1 |
| `cs` | file bytes per data article | multiple of 8, 1024 to 4194304 |
| `gs` | data articles per group | 1 to 256 |
| `gp` | repair articles per group | 0 to 64 |
| `v` | protocol version | 1 |
| `dn` | file name for display, percent-encoded UTF-8, optional | |

- `(gs + gp) * cs` must not exceed 268435456. A link is untrusted input, and this bounds the memory it can make a reader use. Rebuilding needs up to twice the size of a group. Readers on small devices may set a lower limit.
- Defaults for new uploads: `cs=768000`, `gs=64`, `gp=4`.
- Readers must reject a link in which one of these fields is repeated, malformed or out of range, or whose version they do not know. They must ignore fields they do not know.
- `dn` is the exception: it is only for display, so a malformed one must not make the link unusable. It is untrusted: never use it as a path without cleaning it.
- **A salt must be used for one upload only.** A second upload under the same salt would need the same Message-IDs.

## 3. Layout

- The file is cut into `chunks = ceil(xl / cs)` data chunks, numbered from 0. All are `cs` bytes long except the last, which has whatever is left.
- Data chunks `g * gs` to `g * gs + gs - 1` form group `g`. The last group may have fewer.
- Each group has `gp` repair blocks, numbered `g * gp + r` for `r` from 0 to `gp - 1`.
- Data chunk `i` is article `d:i`. Repair block `i` is article `p:i`.

The byte at position `n` is in chunk `floor(n / cs)`, at position `n mod cs`.

## 4. Keys and Message-IDs

Three 32-byte keys come from the salt with HKDF-SHA256, using an empty HKDF salt and these `info` labels. The salt itself is never used as a key.

| Key | `info` |
| --- | --- |
| addressing | `dmid-addressing-v1` |
| encryption | `dmid-encryption-v1` |
| nonce | `dmid-nonce-v1` |

The address of an article is `HMAC(addressing key, "<type>:<index>:<attempt>")` in lower-case hex. Its Message-ID is:

```
<{first 32 hex digits}@{last 32 hex digits}.invalid>
```

`.invalid` is reserved (RFC 2606), so these IDs can never clash with a domain that belongs to someone.

`attempt` runs from 0 to 4. A server never accepts the same Message-ID twice, even after losing the article, so replacements go out under the next number. Readers must try attempt 0 first and then the others.

## 5. Articles

The body of an article is one single-part yEnc block that contains:

```
nonce (12 bytes) | AES-256-GCM ciphertext | tag (16 bytes)
```

- Additional authenticated data: `dmid-v1:<type>:<index>:<xl>:<cs>:<gs>:<gp>`. An article in the wrong position, or a link with altered numbers, fails authentication.
- Nonce: the first 12 bytes of `HMAC(nonce key, additional data | 0x00 | plaintext)`. Posting the same content again produces the same bytes. If the source file changed under a resumed upload, the nonce changes with it, so one nonce never covers two contents.
- The plaintext of a data article is the chunk. The plaintext of a repair article is the repair block.
- Readers must treat an article that fails authentication, or has the wrong length, as missing.

Headers: `From` and `Newsgroups` as configured, `Message-ID` as above, and `Subject` set to the first 32 hex digits of the address. The yEnc name is the same 32 digits. Nothing in the article reveals the file name.

yEnc details: lines of 128 encoded characters. A line that would start with `.` starts with the escape `=n` instead, so no dot-stuffing is needed. Readers must still undo dot-stuffing.

## 6. Repair

Repair works on blocks of `b` bytes, where `b` is the length of the group's first chunk rounded up to a multiple of 8. Shorter chunks are padded with zeros. Blocks are read as little-endian 64-bit words, which are elements of GF(2^64) with the polynomial `x^64 + x^4 + x^3 + x + 1` (the field and code used by PAR3).

For repair block `r` of a group whose `k` data blocks are `D[0]` to `D[k-1]`:

```
R[r] = sum over j of D[j] * inverse(j XOR (gs + r))
```

Sums are XOR. Note that it is `gs`, not `k`, also in a shorter last group. This is a Cauchy code: any `m` lost data blocks can be rebuilt from the others and any `m` repair blocks.

## 7. Small versions and still pictures

A huge video can come with smaller versions for slow connections, and with a strip of still pictures. Each is an upload of its own, with its own salt. A list of them is posted under the original's link, as article `m:0`. This is an addition to version 1: readers that do not know about it play the original.

```json
{
	"versions": [ { "width": 854, "height": 480, "bitrate": 921000, "link": "magnet:?xt=urn:dmid:..." } ],
	"stills": { "every": 10, "width": 240, "height": 136, "sizes": [9120, 8954], "link": "magnet:?xt=urn:dmid:..." },
	"subtitles": [ { "language": "en", "title": "With sounds", "forced": false, "link": "magnet:?xt=urn:dmid:..." } ],
	"original": { "width": 7680, "height": 4320, "bitrate": 400000000, "duration": 10000, "audio": [ { "language": "en" }, { "language": "de", "title": "Commentary" } ] }
}
```

| Field | Meaning |
| --- | --- |
| `versions` | Up to 16 smaller versions. `bitrate` is the average in bits per second, sound included. |
| `stills` | Optional. The upload is a sequence of up to 5,000 JPEG files without anything in between, and `sizes` has the length of each in bytes. Picture `n` shows the video at `n * every` seconds. |
| `subtitles` | Optional. Up to 64 uploads, each a WebVTT file of at most 4 MiB. `forced`: only what is needed to understand a film whose sound is in that language, such as signs. |
| `original` | Optional. The same facts about the original, and its `duration` in seconds. |
| `audio` | Optional, in `original` and in each of `versions`. Its sound tracks in the order of the file, if there is more than one, at most 16. |
| `language`, `title` | Both optional, for subtitles and sound tracks: a language tag such as `en` or `pt-BR`, and what else tells one from another (up to 200 characters). |

- The article's plaintext is this JSON as UTF-8, at most 262144 bytes. It is encrypted and authenticated like any other article (section 5), with type `m`.
- `m:0` is the first list. `m:1` to `m:7` can replace it: the highest one that can be read counts.
- No repair articles protect a list, so it is posted three times, under attempts 0 to 2. Readers should ask for attempt 0 of all eight first, which takes one round trip, and for the other attempts only if none of them can be read. A reader with several servers can use the list of the first server that has one.
- Before posting a new list, ask all servers for all attempts. A list that cannot be read counts as if it were not there. Post under the number after the highest list, and then look again: if someone else has posted one under the same number, attempt 0 is theirs, and readers see that one. Add what is in it to the new list, and post that under the next number.
- A list is untrusted input, like a link. Readers must ignore fields they do not know, and leave out entries that are malformed or whose link is not valid. They must ignore the still pictures unless `sizes` adds up to the length in their link.
- A version should be in a format that all browsers play: MP4 with H.264 and AAC, with the index first. If the original is not in such a format, one of the versions should be large enough to take its place, up to 1080p.
- Versions have the sound tracks of the original in the same order, so that a player can stay with a track when it changes the version. Every track is part of what has to be loaded, so a version can leave out those at the end. This implementation keeps the first eight.

Versions are watched on slow connections, where a repair must not need much extra data. These layouts are recommended:

| Upload | `cs` | `gs` | `gp` |
| --- | --- | --- | --- |
| Up to 480p | 128000 | 1 | 2 |
| Up to 1080p | 256000 | 8 | 3 |
| Larger | 768000 | 16 | 4 |
| Still pictures | 64000 | 1 | 2 |

## 8. Libraries

A library is one link for many files, with a title, a cover picture and any other details for each. Every file keeps its own link. The owner can change the library later, and the library's link stays the same. This too is an addition to version 1.

### Link

```
magnet:?xt=urn:dmid-library:<library key>&v=1&dn=<title>
```

The library key is 32 bytes as base64url without padding (43 characters). It is the SHA-256 of a public key: the 65 bytes of an ECDSA P-256 public key as an uncompressed point (`0x04`, X, Y). The public key itself is only ever sent encrypted, so the library key is a secret like a salt. The private key stays with the owner. `v`, `dn`, and repeated or unknown fields are treated as in section 2.

### Addresses and encryption

As in sections 4 and 5, with these differences:

- The library key takes the place of the salt, and the labels are `dmid-library-addressing-v1`, `dmid-library-encryption-v1` and `dmid-library-nonce-v1`.
- There is one type of article, `h`. Its index is the revision: 0 for the first, then one more for each change, up to 4095.
- Additional authenticated data: `dmid-library-v1:h:<revision>`.

### Article `h:<revision>`

```
public key (65 bytes) | length of the signature (1 byte) | signature | JSON
```

- The JSON is `{"catalogue":"magnet:?xt=urn:dmid:...","sha256":"<64 hex digits>"}`: the link of the catalogue, which is an upload of its own, and the SHA-256 of its content.
- The signature is ECDSA with SHA-256, in DER form, over the ASCII text `dmid-library-v1:<revision>:` followed by the JSON.
- The whole is at most 4096 bytes. Each revision is posted three times, under attempts 0 to 2.
- Readers must ignore an article unless the SHA-256 of its public key is the library key, and the signature is valid for its revision.

### Finding the newest revision

Start with `n = -1`. Ask for attempt 0 of `n + 1` to `n + 8`, and of `n + 16`, `n + 32`, and so on, doubling up to `n + 2048`. Take the highest revision among the valid answers as the new `n`, and repeat. When there is no valid answer, ask for attempts 1 to 4 of the same revisions. If there is none either, `n` is the newest. Each round at least halves the way that is left.

A reader that knows of a revision from an earlier visit may start there. If a server cannot be reached, a reader may show the newest revision that it found, but must not say that there is no library.

Before changing a library, look for the newest revision on all servers. After posting a new one, read it back: if other content turns up, someone was quicker, and the next number has to be used.

Servers drop old articles in the end. Whoever changes a library therefore also checks the revisions over which a reader gets from -1 to the newest: from each, the largest of the steps 1 to 8, 16, 32 up to 2048 that does not go beyond the newest. If one of those is gone, they post another article for it, which names the current catalogue.

### Catalogue

The content of the catalogue is this JSON as UTF-8, compressed with gzip. It may have 8 MiB compressed and 16 MiB as text.

```json
{
	"title": "Wet Tropics 2026",
	"updated": 1798000000,
	"cover": "magnet:?xt=urn:dmid:...",
	"details": [["Owner", "Field unit 3"]],
	"files": [
		{
			"title": "Cassowary with two chicks",
			"link": "magnet:?xt=urn:dmid:...",
			"cover": "magnet:?xt=urn:dmid:...",
			"details": [["Species", "Southern cassowary"], ["Site", "Daintree"]],
			"duration": 1834,
			"series": "Birds of the Daintree",
			"season": 1,
			"episode": 2,
			"date": "2026-05-03T14:22",
			"place": [-16.25, 145.4167]
		}
	]
}
```

| Field | Meaning | Limit |
| --- | --- | --- |
| `files` | What is in the library, in the order to show it. Required. Empty if there are `parts`. | 10,000 |
| `parts` | Optional. Further lists, see "Long lists" | 200 |
| `folders` | Optional. Whole folders with everything in them, see "Folders" | |
| `title` | To show in place of a file name | 500 characters |
| `link` | Link of the file, as in section 2. The same link counts only once. | |
| `cover` | Optional. Link of an upload that is one JPEG picture. | 1 MiB |
| `details` | Optional. Pairs of a name and a value, both text, in the order to show them. A name can come more than once. | 100 per file; 100 and 10,000 characters |
| `duration` | Optional, in seconds | |
| `series`, `season`, `episode` | Optional. The name of what the file is a part of, and its place in there. Season 0 is for what belongs to none. Without `series` the others mean nothing. For sounds, `series` is the album, `season` the disc and `episode` the track; an album on one disc needs no `season`. | 500 characters; 0 to 100,000 |
| `category` | Optional. The section of the library that the file is in: `tv`, `movies`, `music` or `other`. Without it, see "Sections". | |
| `artist` | Optional. Who made it, above all for music. | 500 characters |
| `date` | Optional. When it was filmed, by the clock of that place: `2026-05-03`, `2026-05-03T14:22` or `2026-05-03T14:22:05` | |
| `place` | Optional. Where it was filmed: latitude and longitude in degrees. Writers must leave it out unless the owner has asked for it. | -90 to 90, -180 to 180 |
| `release` | Optional. Says that the file is a program, see section 11 | |
| `updated` | When this list was made, in seconds since 1970 | |

- A catalogue is untrusted input, like a link. Readers must ignore fields that they do not know, and leave out what is malformed or beyond a limit. A file without a usable title is shown under the name in its link.
- All text is plain text. Readers must not interpret it as markup, and should remove control characters and characters that change the direction of the text around them.
- Readers must check the SHA-256 before they use a catalogue. Together with the signature this proves that it comes from the owner. The files and covers in it are only as trustworthy as any other link (section 1).
- Recommended layouts are `cs=128000`, `gs=8` with `gp=4` for the catalogue and `gp=2` for a cover. For a catalogue of less than 512,000 bytes, `cs` is a quarter of its size, rounded up to a multiple of 8, but at least 8192: otherwise it would mostly consist of repair data. Covers of up to 640 pixels are enough, and load quickly.

### Sections

Readers show TV, movies, music and other files apart from each other. Without a `category`, the ending of the name in the file's link decides:

- `mp3`, `m4a`, `m4b`, `aac`, `wav`, `flac`, `ogg`, `oga` and `opus` are music.
- `mp4`, `m4v`, `mov`, `webm`, `mkv`, `ts`, `mts`, `m2ts`, `avi`, `mpg`, `mpeg`, `ogv`, `mxf`, `wmv`, `asf`, `flv`, `3gp`, `dv`, `vob`, `insv`, `lrv`, `mjpg`, `mjpeg`, `h264`, `h265` and `hevc` are TV if they have a `series`, and movies if not.
- Everything else is among the other files.

Files belong to the same series if both `series` and the section are the same. So an album can have the name of a film series.

### Long lists

The list of a very large library is divided. Its catalogue has no `files` then, but says where the parts of the list are:

```json
{
	"title": "Everything",
	"updated": 1798000000,
	"parts": [
		{ "category": "tv", "files": 2140, "link": "magnet:?xt=urn:dmid:...", "sha256": "<64 hex digits>" },
		{ "category": "music", "files": 1873, "link": "magnet:?xt=urn:dmid:...", "sha256": "<64 hex digits>" }
	],
	"files": []
}
```

- A part is an upload like a catalogue, with the same limits and also compressed with gzip. Its content is `{"files":[...]}`, with entries like those above. All of them are in the section `category`, whatever their name or an own `category` says.
- `files` in the catalogue is how many there are in the part, so that a reader can say how large a section is before it has read it. There can be 50,000 files in one section, with those that the catalogue itself lists. Readers must leave out a part with which there would be more, and entries of a part beyond the number that is given for it, whatever they are.
- `sha256` is that of the part as it was uploaded, and readers must check it. Since the catalogue is signed, a part needs no signature.
- A section is the files of its parts, in the order in which the parts are listed. A file that comes more than once counts only the first time.
- Readers should only read the parts that they need, and must not read one again if they have a part with the same `sha256`. If a part is lost, they show the others, and say that some files are missing.
- Writers should post only the parts that have changed. For that, one more file at the beginning must not move the ends of all parts behind it. `dmid` divides lists of more than 5,000 files or 8 MiB. It ends a part after a file whose identifier (the first 8 hex digits of the SHA-256 of its link without `dn`, as a number) is a multiple of 1000, if there are at least 1000 files in the part, and in any case after 5000 files or 4 MiB of text.
- Readers from before there were parts show such a library without any files.

### Folders

A library can also hold folders just as they are on a disk, with any number of files. They are for collections that nobody describes file by file, and for a drive. Their list is divided into pages, so that a reader gets to any file or folder with a few of them, also among 100 million files. The catalogue says where it begins:

```json
"folders": { "link": "magnet:?xt=urn:dmid:...", "sha256": "<64 hex digits>", "entries": 1048576, "files": 1000000, "bytes": 1099511627776 }
```

`entries` counts files and folders, `files` only the former, and `bytes` is how large all files are together. Each page is an upload like a catalogue, compressed with gzip, and has to have the `sha256` that is given where its link is. It is a page of files or an index.

A page of files:

```json
{
	"links": ["magnet:?xt=urn:dmid:...", "magnet:?xt=urn:dmid:..."],
	"folders": [
		{ "path": "Photos/2026", "entries": [
			["January", null, 1767225600],
			["a.jpg", 1000000, 1767225601, 0, 52000000],
			["b.jpg", 1200000, 1767225602],
			["film.mkv", 7000000000, 1767225603, 1, 0],
			["note.txt", 0, 1767225604]
		] }
	]
}
```

- An entry is a name, the size in bytes or `null` for a folder, and when it was changed, in seconds since 1970.
- The fourth value says in which of the `links` the content is, and the fifth where in there it begins, 0 if it is left out. Without both of them, the content begins where that of the file before it in this page ends, in the same link. An empty file is nowhere.
- `path` is the folder that the entries are in, with `/` between the names, and `""` for the topmost one. Every folder is an entry of the folder above it.

An index:

```json
{ "pages": [["Photos/2026", "a.jpg", 2140, "magnet:?xt=urn:dmid:...", "<64 hex digits>"]] }
```

Each item is a page of files or another index: the path and the name of its first entry, how many entries of files and folders there are in it altogether, its link, and its SHA-256.

- **Order.** All entries of the list are sorted by the path of their folder, then by their name with A to Z changed to a to z, and then by their name as it is. Texts are compared by their UTF-16 code units. So a folder is in one piece, and a reader can look for a name whatever its capital letters are.
- **Names** have 1 to 255 bytes in UTF-8. They are not `.` or `..`, and have no `/`, no characters below U+0020, no U+007F and no unpaired surrogates. Writers should use the normalization form NFC. Names can have characters that a system does not accept, and Windows does not tell capital letters apart. Whoever makes files from them has to see to that.
- **Limits:** 10,000 entries, items or links in a page; 4 MiB of text and 2 MiB compressed; 4000 characters in a path; six indexes above a page of files.
- Readers must check all of this, also the order, that a file is not longer than what is in its link, and that a page has as many entries as it should. A page where something is wrong is an error as a whole. It must not look as if the files in it did not exist.
- **Packed files.** Many small files are one upload, one after the other. As uploads of their own, even the smallest would each take several articles and a link. `dmid` puts files of less than 64 MiB together, up to 1 GB or 20,000 of them at a time. Larger ones have uploads of their own, and so links that work without the library.
- Writers should post only the pages that have changed. `dmid` ends a page after an entry for which a hash of its path and name is a multiple of a certain number, so that a change only touches the page that it is in and the indexes above that.
- What was taken out of the folders is still in the upload that it was packed in. Whoever saw the link of that can still read it.
- Readers from before there were folders show the rest of such a library.

### A link for each person

An owner who wants to be able to stop somebody's updates gives each person a library of their own: another key, and so another link. All of these libraries name the same catalogue, so a change takes one catalogue and one new revision in each of them. Whoever is to get no more updates gets no new revisions. They can still open what they have seen, because they have the links of these files.

Nothing in such a link or its articles says that there are others. People who compare what they decrypt can tell from the link of the catalogue.

### What this does not protect against

- Whoever has the link of a library has the links of all files in it. Taking a file out of the list does not take it back from them.
- Whoever has the link and an account that may post can occupy the Message-IDs of revisions that do not exist yet. That can delay a change, but not alter what readers see.
- A server that withholds the newest revision makes readers see an older one.

## 9. Extra rows

A group can lose `gp` articles. That covers what goes missing here and there, but not a gap that takes a whole group, however much repair data all other groups have to spare. Extra rows are repair data across the groups. They are an addition to version 1: readers that do not know about them ignore them, and they can be added to an upload at any time later.

Picture the upload as a table with a row for each group: its `gs` data articles, then its `gp` repair articles. Extra rows are calculated down the columns:

```
               column 0   column 1  ...  column gs-1  |  repair 0 .. gp-1
  group 0        d:0        d:1            d:63       |   p:0 .. p:3
  group 1        d:64       d:65           d:127      |   p:4 .. p:7
  ...
  group 399      ...                                  |
  ----------------------------------------------------+------------------
  extra row 0    x:0        x:1            x:63       |   y:0 .. y:3
  extra row 1    x:64       x:65           x:127      |   y:4 .. y:7
  ...
```

With 4 extra rows for 400 groups an upload grows by 1%, and any 1% of it can go missing in one piece.

### Layout

With `G` the number of groups:

- There are `S = ceil(G / 400)` sets. Group `g` belongs to set `g mod S`, so that neighbours are in different sets, and a gap hits all of them alike. Set `s` has the groups `s + m * S`, for `m` from 0.
- `M = ceil(G / S)` is the number of groups in a set. In some sets it can be one less.
- Every set has the same number `n` of extra rows, from 1 to 16. The usual number is `ceil(M / 100)`, and none at all if that is more than a tenth of `M`, which means for less than 10 groups.
- Extra row `k` of set `s`, for `k` from 0 to `n - 1`, has the number `w = k * S + s`. It consists of the articles `x:(w * gs + c)` for each column `c` of group 0, which are `gs` unless the whole file is a single shorter group, and of the repair articles `y:(w * gp + r)` for `r` from 0 to `gp - 1`.
- All extra articles are as long as a block of group 0: its first chunk, rounded up to a multiple of 8.

### Calculation

This is the code of section 6 turned by 90 degrees, with the same field. With `D[m][c]` being chunk `c` of group `s + m * S`:

```
X[k][c] = sum over m of D[m][c] * inverse(m XOR (M + k))
```

- Chunks that are shorter than a block are padded with zeros. Where the last group has no chunk, it counts as zeros.
- Note that it is `M` also in a set with fewer groups.
- The repair articles `y` protect an extra row in the way in which `p` articles protect a group: they are calculated from its `x` articles by the formula of section 6.
- The columns of the repair articles follow the same rule: `Y[k][r]` is also the sum over `m` of the repair blocks `r` of all groups, with the same factors, a shorter block of the last group being padded with zeros. So a missing `p` article can be rebuilt down its column as well.

### Rebuilding

- Along a row: a group or an extra row that has lost no more than `gp` articles is completed as in section 6.
- Down a column: if a column of a set has lost no more than `n` articles, counting groups and extra rows, they can be rebuilt from the rest of the column.
- One makes the other possible, so repeat both until nothing is missing or nothing changes.

One article down a column needs all others in it: about 300 MB with the usual sizes, against 50 MB along a row. So this is for saving and for repairing an upload, not for while someone is watching. A reader that saves the whole file should go on without the parts that groups cannot rebuild, and calculate them in the end, when the other data is there anyway.

Extra rows that belong to other data would lead to a wrong result without any sign of it (section 1). If a column has more extra rows left than are needed, compare one of the others with the result.

### Finding them

The link does not say how many there are. Readers ask whether some articles of each extra row `k` from 0 to 15 exist, in different sets and columns. The highest `k` of which something exists, plus one, is `n`, or the usual number if that is more. If nothing exists, there are none.

### Advice for writers

- Post the extra rows after all groups, in the order of their numbers `w`. Then no gap takes the groups of a set together with all of its extra rows.
- Before adding extra rows to an upload from a file, compare some chunks of the file with what is posted.
- For the original, a video of 500 GB, the usual layout has 26 sets of up to 392 groups with 4 extra rows each: 7,072 articles, or 5.4 GB.

## 10. Notes between the devices of one person

Devices that share a secret tell each other what was watched, how far, and which libraries there are. Each note holds all that is known, so a device only has to read the newest. This is an addition to version 1 too, and nothing refers to it from outside.

### Link

```
magnet:?xt=urn:dmid-sync:<sync key>&ng=<newsgroups>&n=<number>&v=1
```

| Field | Meaning | Allowed |
| --- | --- | --- |
| `xt` | `urn:dmid-sync:` and the sync key: 32 random bytes as base64url without padding | exactly 32 bytes |
| `ng` | where the notes are posted, with commas in between, so that devices without settings of their own can do so too | 1 to 5 newsgroups with names of up to 100 characters. A `+` in a name is written as `%2B` |
| `n` | optional: the number of a note that exists, from which to look for the newest | 0 to 2^24 - 1 |
| `v` | protocol version | 1 |

Repeated, malformed and unknown fields are treated as in section 2. Whoever has this link can read all notes, and with them the links of everything in them, and can write notes. It is not meant for anybody but its owner.

### Article `n:<number>`

As in sections 4 and 5, with these differences:

- The sync key takes the place of the salt, and the labels are `dmid-sync-addressing-v1`, `dmid-sync-encryption-v1` and `dmid-sync-nonce-v1`.
- There is one type of article, `n`. Its index is the number of the note: 0 for the first, up to 2^24 - 1.
- Additional authenticated data: `dmid-sync-v1:n:<number>`.
- The plaintext is the length of what follows (4 bytes, big-endian), JSON as UTF-8 compressed with gzip, and zeros up to a multiple of 8192 bytes. It has at most 262144 bytes, and 4 MiB as text. The zeros are there so that the size says little about the content.
- Each note is posted once. If it is lost, the next one holds the same.

```json
{
	"entries": [
		{ "link": "magnet:?xt=urn:dmid:...", "title": "Low tide", "at": 754, "duration": 1834, "from": "0123456789abcdef", "cover": "magnet:?xt=urn:dmid:...", "time": 1798000000 },
		{ "link": "magnet:?xt=urn:dmid-library:...", "title": "Wet Tropics 2026", "time": 1797000000 },
		{ "id": "fedcba9876543210", "time": 1796000000 }
	]
}
```

| Field | Meaning |
| --- | --- |
| `link` | A file, or a library. |
| `time` | When this entry was last changed, in seconds since 1970. Required. |
| `title` | What to show. |
| `at`, `duration` | Optional. Where somebody has stopped in the file, and how long it is, in seconds. |
| `done` | Optional. `true`: it was watched to the end. A file with none of `at`, `done` and `sent` comes next in a series. |
| `sent` | Optional. When somebody has sent this to their TV, in seconds since 1970. It is gone once it was opened there, see below. |
| `from` | Optional. The id of the library from which the file was opened. |
| `cover` | Optional. As in section 8. |
| `id` | Instead of `link`: this was taken out of the list. |

The id of a file or library is the first 16 hex digits of the SHA-256 of its link, written exactly as in section 2 or 8 without `dn`.

- To merge a note with what a device knows, take the entry with the later `time` for each id. If both have the same `time`, that of the note counts.
- A device that changes an entry sets `time` to the current time, or to one more than before if that is later, so that a wrong clock does no harm.
- There are at most 500 entries, the latest first. What was taken out can be forgotten after 180 days.
- Notes are untrusted input. Leave out entries that make no sense. Keep fields that you do not know when you write the next note: another device may need them. If those besides `entries` take up more than 10,000 characters, only `move` has to be kept.

To find the newest note, look as in section 8, "Finding the newest revision", with steps up to 65536. To post one: read the newest, merge, and post under the number after it, if there is anything that the newest does not say. Then look again. If another device has posted at the same time, merge with that and post under the next number. If the server refuses a note because its Message-ID is taken, go on with the next number.

Notes never go away, and everybody can see when a newsgroup gets an article. So post when somebody stops watching, not while they watch, and not more than once a minute. What is sent to a TV is an exception: somebody waits for it. This implementation leaves out songs, which are sounds shorter than ten minutes: nobody goes on in the middle of one, and an album would cost a note for each.

### Sending something to a TV

Nobody wants to type a link with a remote. So a device can add `sent` to the entry of a file or library, and posts a note at once. It takes out `done`, because somebody wants to watch the file again. A TV shows such entries before everything else, the latest `sent` first. When somebody opens one there, the TV takes `sent` out again and tells the others like any other change. If there is more than one TV, all of them show it until it was opened on one.

Other devices leave `sent` as it is, also when somebody goes on with the file there. They take it out only when the file was watched to the end. Versions that do not know `sent` keep it, and show such a file like one that comes next.

### Connecting devices

A device shows its link, for example as a QR code, and another reads it. If the one that reads has no connection yet, it takes this one. If it has one, it stays there and posts a note under the link that it has read, with `"move": "<its own link>"` next to `entries`. Devices that find `move` in the newest note go on with that link instead, and never back to one that they have left in this way. So it does not matter which of two devices shows its code.

Somebody who loses a device should connect the others again under a new link.

## 11. Updates of programs

A program can look for new versions of itself in a library (section 8) of the people who make it. In this library, `release` says what a file is:

```json
{ "title": "DMID 1.2.0 for Windows", "link": "magnet:?xt=urn:dmid:...", "release": { "for": "win-x64", "version": "1.2.0", "sha256": "<64 hex digits>" } }
```

| Field | Meaning |
| --- | --- |
| `for` | The system: `win-x64`, `mac-arm64`, `mac-x64`, `linux-x64`, `android` or `tv`. Others may follow. |
| `version` | Numbers with dots in between, compared number by number. |
| `sha256` | SHA-256 of the whole file. |

- Only the owner of the library can sign its list, so the SHA-256 proves that a file comes from them. A program must check it before it does anything with the file. The link alone does not prove that, because whoever has it can post articles in place of lost ones.
- A program must only offer versions later than its own, and must ask before it installs one.

## 12. Test vectors

[`test/fixtures/dmid-vectors.json`](../../test/fixtures/dmid-vectors.json) holds a link, the file it stands for, Message-IDs, SHA-256 hashes of every article before and after encryption, a list of versions, a library with the private key that signed it, extra rows for a second link, and a note between devices. `test/dmid-unit.js` checks this implementation against it. The vectors were also confirmed with a separate implementation in Python.
