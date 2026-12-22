# DMID protocol, version 1

DMID stores one file as a set of encrypted Usenet articles that can be found again from a single link. There is no index file: a viewer calculates the name of every article from the link, so it can fetch any part of the file directly.

All numbers are decimal. `HMAC` is HMAC-SHA256. Text that is hashed or authenticated is ASCII.

## 1. Properties

| Someone who has | can | cannot |
| --- | --- | --- |
| Nothing but access to Usenet | see that encrypted articles exist, their size, and the posting account's `From` header | read the content, or tell which articles belong together from their names |
| The link, and access to Usenet | find and decrypt every article that still exists, and rebuild groups that have lost no more than `gp` articles | |
| The link, and an account that may post | also post replacements | withdraw anything |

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

## 7. Test vectors

[`test/fixtures/dmid-vectors.json`](../../test/fixtures/dmid-vectors.json) holds a link, the file it stands for, Message-IDs, and SHA-256 hashes of every article before and after encryption. `test/dmid-unit.js` checks this implementation against it. The vectors were also confirmed with a separate implementation in Python.
