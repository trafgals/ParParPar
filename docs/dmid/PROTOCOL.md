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
	"original": { "width": 7680, "height": 4320, "bitrate": 400000000, "duration": 10000 }
}
```

| Field | Meaning |
| --- | --- |
| `versions` | Up to 16 smaller versions. `bitrate` is the average in bits per second, sound included. |
| `stills` | Optional. The upload is a sequence of up to 5,000 JPEG files without anything in between, and `sizes` has the length of each in bytes. Picture `n` shows the video at `n * every` seconds. |
| `original` | Optional. The same facts about the original, and its `duration` in seconds. |

- The article's plaintext is this JSON as UTF-8, at most 262144 bytes. It is encrypted and authenticated like any other article (section 5), with type `m`.
- `m:0` is the first list. `m:1` to `m:7` can replace it: the highest one that can be read counts.
- No repair articles protect a list, so it is posted three times, under attempts 0 to 2. Readers should ask for attempt 0 of all eight first, which takes one round trip, and for the other attempts only if none of them can be read. A reader with several servers can use the list of the first server that has one.
- Before posting a new list, ask all servers for all attempts. A list that cannot be read counts as if it were not there. Post under the number after the highest list, and then look again: if someone else has posted one under the same number, attempt 0 is theirs, and readers see that one. Add what is in it to the new list, and post that under the next number.
- A list is untrusted input, like a link. Readers must ignore fields they do not know, and leave out entries that are malformed or whose link is not valid. They must ignore the still pictures unless `sizes` adds up to the length in their link.
- A version should be in a format that all browsers play: MP4 with H.264 and AAC, with the index first.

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
			"duration": 1834
		}
	]
}
```

| Field | Meaning | Limit |
| --- | --- | --- |
| `files` | What is in the library, in the order to show it. Required. | 10,000 |
| `title` | To show in place of a file name | 500 characters |
| `link` | Link of the file, as in section 2. The same link counts only once. | |
| `cover` | Optional. Link of an upload that is one JPEG picture. | 1 MiB |
| `details` | Optional. Pairs of a name and a value, both text, in the order to show them. A name can come more than once. | 100 per file; 100 and 10,000 characters |
| `duration` | Optional, in seconds | |
| `updated` | When this list was made, in seconds since 1970 | |

- A catalogue is untrusted input, like a link. Readers must ignore fields that they do not know, and leave out what is malformed or beyond a limit. A file without a usable title is shown under the name in its link.
- All text is plain text. Readers must not interpret it as markup, and should remove control characters and characters that change the direction of the text around them.
- Readers must check the SHA-256 before they use a catalogue. Together with the signature this proves that it comes from the owner. The files and covers in it are only as trustworthy as any other link (section 1).
- Recommended layouts are `cs=128000`, `gs=8` with `gp=4` for the catalogue and `gp=2` for a cover. Covers of up to 640 pixels are enough, and load quickly.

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

## 10. Test vectors

[`test/fixtures/dmid-vectors.json`](../../test/fixtures/dmid-vectors.json) holds a link, the file it stands for, Message-IDs, SHA-256 hashes of every article before and after encryption, a list of versions, a library with the private key that signed it, and extra rows for a second link. `test/dmid-unit.js` checks this implementation against it. The vectors were also confirmed with a separate implementation in Python.
