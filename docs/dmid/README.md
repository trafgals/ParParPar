# DMID: stream large files from Usenet

`dmid` posts a file of any size to Usenet and gives you one link. Anyone with the link can start watching straight away and jump to any point, without downloading the rest. Missing articles are repaired while you watch.

- [Protocol](PROTOCOL.md)
- [Plan for watching on slow connections](RENDITIONS-PLAN.md)

## Set up

You need Node.js 22 or later and an account with a Usenet provider. The account must allow posting if you want to upload.

`dmid` runs straight from a copy of this repository, as `node bin/dmid.js`. To speed up repair and get the shorter `dmid` command used below, also run these two. They need a C++ compiler.

```bash
npm install
```

```bash
npm link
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
- **Share it with care.** Whoever has it can watch, and it cannot be revoked.
- **If the upload is interrupted,** run the same command again. It continues where it stopped, with the same link.

`dmid` also tells you if a video would start slowly because its index is at the end, and if it contains GPS positions.

### How much repair data

By default each group of 64 articles gets 4 repair articles, which adds about 6%. More repair data survives more loss. For a 500 GB file, which has about 10,000 groups, this many groups can be expected to end up beyond repair if articles go missing at random:

| Articles lost | `--parity 4` (6% extra) | `--parity 8` (13% extra) | `--parity 16` (25% extra) |
| --- | --- | --- | --- |
| 0.1% | 0.0001 | none | none |
| 0.5% | 0.3 | 0.000001 | none |
| 1% | 6 | 0.0005 | none |
| 2% | 120 | 0.1 | none |

For very large files `--parity 8` is a good choice.

## Watch

```bash
dmid play "magnet:?xt=urn:dmid:..."
```

Put the link in quotes, because it contains `&`. A `.dmid` file works too. The command prints two addresses: a page with a player, and a stream address for VLC, mpv or any other player that can seek over HTTP.

```bash
dmid play --player mpv "reef survey.mp4.dmid"
```

To watch on an Android phone, use [the app](../../android/README.md): it opens the link by itself, without a computer.

Browsers cannot play every format. If yours shows no picture, for example with HEVC or MKV, use VLC or mpv.

To let other people on your network watch, add `--listen 0.0.0.0`. Anyone who has the address can watch. It is sent without encryption, so other people on the network could intercept it: use this only on a network you trust, and do not expose it to the internet.

To save the whole file instead:

```bash
dmid get "reef survey.mp4.dmid"
```

An interrupted download continues when you run the same command again.

## Keep an upload alive

Articles disappear over time. While a group has lost no more than its repair articles can replace, `dmid heal` rebuilds what is missing and posts it again:

```bash
dmid check "reef survey.mp4.dmid"
```

```bash
dmid heal "reef survey.mp4.dmid"
```

`check` exits with 0 if everything is there, 1 if something is missing but can be rebuilt, and 2 if data is lost. Add `--full` to download and verify the content as well. Each article can be posted 5 times in total.

Usenet is not an archive. Providers drop articles when they choose to, so do not make this the only copy of anything you need.

## Settings

`dmid setup` writes `~/.config/dmid/config.json`, readable only by you. If `XDG_CONFIG_HOME` is set, the file is `$XDG_CONFIG_HOME/dmid/config.json`, and on Windows it is `%APPDATA%\dmid\config.json`. You can also write it yourself:

```json
{
	"servers": [
		{ "host": "news.example.com", "user": "me", "pass": "secret", "connections": 20 },
		{ "host": "other.example.net", "user": "me", "pass": "secret", "connections": 10 }
	],
	"post": { "groups": ["alt.binaries.test"], "from": "poster <poster@example.com>" }
}
```

- Articles that the first server does not have are fetched from the next one.
- Posting uses the server marked `"post": true`, or else the first.
- `port` and `tls` default to 563 and `true`.
- `ca` names a PEM file with an extra certificate to trust, for a server with its own certificate.
- `from` is public. Do not use a real address.

These environment variables override the first server: `DMID_HOST`, `DMID_PORT`, `DMID_TLS`, `DMID_USER`, `DMID_PASS`, `DMID_CONNECTIONS`. `DMID_GROUPS` and `DMID_FROM` override the `post` settings, and `DMID_CONFIG` names another settings file.

## What to expect

| | |
| --- | --- |
| Articles for 500 GB with the defaults | 691,734, about 549 GB to upload |
| Memory while watching | up to about 256 MB of cached video per open link, plus overhead |
| Connection needed to watch | faster than the video's own bitrate |
| Delay when a missing part is met | the time to fetch its group once: 49 MB with the defaults |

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
