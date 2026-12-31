"use strict";

// The whole journey on a phone or emulator: posts videos to a mock news server, loses and damages articles, and then
// uses the app like a person would, by what is to be seen on its screen. Needs a device with "adb" that has nothing of
// value in the app: its settings are erased.
//
// Usage: node on-device.js <app.apk> [folder for screenshots]
//   SLOW=3                 gives everything three times as long, for emulators without hardware support
//   ONLY=library,looks     leaves out the other parts, see below
//
// If a part fails, the others are still run, and at the end it says which ones failed.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dmid = require('../../lib/dmid');
const { MockNntp } = require('../../test/support/mock-nntp');
const { APP, SLOW, log, adb, shell, quote, front, start, keepScreenshots, screenshot, evidence, until, reach, place, stand, tap, isText, turn, networks } = require('./support/phone');
const { VIDEO, COLOURS, NO_PICTURE, STILLS, padded } = require('./support/film');
const watching = require('./parts/watching'), watched = require('./parts/watched'), { wish, steps: transfers } = require('./parts/transfers');

// In this order, but the server is always set up before "watch". From then on, each begins and ends with the list of what
// was opened before.
const PARTS = {
	wish, watch: watching.watch, damage: watching.damage, picture: watching.picture, small: watching.small, better: watching.better,
	library: require('./parts/library'), sections: require('./parts/sections'), folders: require('./parts/folders'), series: watched.series, tracks: watched.tracks, devices: watched.devices, music: require('./parts/music'), ...transfers, looks: require('./parts/looks'), update: watched.update, outage: watching.outage
};
const [apk, shots] = process.argv.slice(2);
// "transfers" stands for all that has to do with uploads and downloads.
const only = process.env.ONLY ? process.env.ONLY.split(',').flatMap(name => name === 'transfers' ? Object.keys(transfers) : name) : Object.keys(PARTS);
if(only.some(name => name in transfers)) only.push('uploads'); // the others need it
if(only.includes('devices')) only.push('series'); // and this one that
const login = { user: 'viewer', pass: 'S3cret_pass' }, posting = { from: 'a@b.invalid', groups: ['alt.binaries.test'] };
assert.ok(apk && only.every(name => name in PARTS), `usage: node on-device.js <app.apk> [folder]. The parts are ${Object.keys(PARTS)}`);

/** Posts what most parts use: videos, and a library with one of them. */
async function post(mock, dir) {
	const pool = new dmid.Pool(mock.config(login));
	const upload = (file, how) => dmid.upload(Object.assign({ file, post: pool, read: [pool], cs: 4096, gs: 12, gp: 4, posting, verifyDelays: [5, 10] }, how));
	const file = name => path.join(dir, name);
	fs.copyFileSync(VIDEO, file('colours.mp4'));
	fs.copyFileSync(NO_PICTURE, file('nopicture.mkv'));

	/**
	 * A video that comes with a small version, which here is the same video, and still pictures. The bitrate of the
	 * original is made up, so that the speed of the line matters.
	 */
	async function withSmall(name, bitrate, extra = 0) {
		padded(file(name + '.mp4'), extra);
		fs.copyFileSync(VIDEO, file(name + '-480p.mp4'));
		fs.copyFileSync(STILLS, file(name + '-stills.jpgs'));
		const how = extra ? { cs: 65536 } : {}, original = await upload(file(name + '.mp4'), how);
		const small = await upload(file(name + '-480p.mp4'), how), stills = await upload(file(name + '-stills.jpgs'), how);
		const at = [0], all = fs.readFileSync(STILLS);
		for(let i = 0; (i = all.indexOf('ffd9ffd8', i + 1, 'hex')) >= 0;) at.push(i + 2);
		at.push(all.length);
		assert.strictEqual(at.length - 1, COLOURS.length);
		await dmid.versions.postList(new dmid.Placer(original.link, { post: pool, read: [pool], posting, verifyDelays: [5, 10] }), dmid.versions.formatList({
			versions: [{ width: 854, height: 480, bitrate: 100000, link: small.link }],
			stills: { every: 2, width: 160, height: 90, at, link: stills.link },
			original: { width: 1920, height: 1080, bitrate, duration: 20 }
		}));
		const ids = ({ link }) => new Set(Array.from({ length: new dmid.Layout(link).chunks }, (_, i) => new dmid.Sealer(link).messageId('d', i, 0)));
		return { text: original.text, ids: ids(original), stills: ids(stills) };
	}

	const { link, text } = await upload(file('colours.mp4'));
	const layout = new dmid.Layout(link), sealer = new dmid.Sealer(link), key = dmid.library.createKey();
	await dmid.library.postCatalogue(key, dmid.library.formatCatalogue({ title: 'Outer reef', updated: 1798000000, details: [], files: [{ title: 'Drop-off', link, details: [] }] }), 0,
		{ post: pool, read: [pool], posting, verifyDelays: [5, 10] });
	const all = { colours: { text, layout, sealer, lost: 0 }, shelf: dmid.link.formatLibrary(dmid.library.linkOf(key, 'Outer reef')), noPicture: (await upload(file('nopicture.mkv'))).text, reef: await withSmall('reef', 50000000), meadow: await withSmall('meadow', 500000, 8 << 20) };
	pool.close();
	for(let g = 0; g < layout.groups; g++) {
		for(let i = 0; i < Math.min(4, layout.groupCount(g)); i++, all.colours.lost++) {
			const id = sealer.messageId('d', layout.groupFirst(g) + i, 0);
			if(i === 3) mock.articles.get(id).body[1000] ^= 1;
			else mock.articles.delete(id);
		}
	}
	log(`posted, then lost or damaged ${all.colours.lost} of ${layout.chunks} parts`);
	return all;
}

(async () => {
	if(shots) keepScreenshots(shots);
	const mock = await new MockNntp(Object.assign({ maxConnections: 4 }, login)).start();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-device-'));
	let undo = async () => {};
	try {
		const posted = await post(mock, dir);
		await adb('install', '-r', '-t', apk);
		await adb('reverse', `tcp:${mock.port}`, `tcp:${mock.port}`);
		await shell(`cmd package compile -m speed -f ${APP}`);
		if(SLOW > 1) await shell('settings put global hide_error_dialogs 1'); // "not responding", on an emulator that cannot keep up
		// Test images ("ATD") come with drawing switched off.
		await shell('setprop debug.hwui.drawing_enabled 1 || true');
		// The keyboard of Android 8 asks for the contacts at some moment, and is in the way then. Only as long as this test runs:
		// cubic reviews 5058916794 and 5058916797.
		const keyboard = (await shell('settings get secure default_input_method')).split('/')[0].trim(), contacts = 'android.permission.READ_CONTACTS';
		if(/^[\w.]+$/.test(keyboard) && !new RegExp(`${contacts}: granted=true`).test(await shell(`dumpsys package ${keyboard}`)))
			undo = await shell(`pm grant ${keyboard} ${contacts}`).then(() => () => shell(`pm revoke ${keyboard} ${contacts}`), () => undo); // not every keyboard wants them
		const before = undo, move = await stand();
		undo = () => move().finally(before);
		/** As if it was new. */
		const fresh = async () => {
			await shell(`pm clear ${APP}`);
			await shell(`pm grant ${APP} android.permission.POST_NOTIFICATIONS`).catch(() => {}); // older phones do not know it
		};
		await fresh();
		await shell('settings put system accelerometer_rotation 0; settings put system user_rotation 0; cmd uimode night no');
		await shell('settings put secure immersive_mode_confirmations confirmed'); // that people know how to leave the full screen
		await until('the log is empty', 10, () => shell('logcat -c').then(() => true, () => false)); // older phones fail at that now and then
		log('installed');

		// Other magnet links belong to other apps.
		const view = link => `-a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d ${quote(link)}`;
		const handlers = link => shell(`cmd package query-activities ${view(link)}`);
		assert.ok((await handlers(posted.colours.text)).includes(APP));
		assert.ok((await handlers(posted.colours.text.replace('urn:dmid:', 'urn:dmid-library:'))).includes(APP));
		assert.ok((await handlers(posted.colours.text.replace('urn:dmid:', 'urn:dmid-sync:'))).includes(APP));
		assert.ok(!(await handlers('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567')).includes(APP));
		// Whatever is shared, the app is there once: review 6490821420.
		const takes = async (type, action = 'SEND') => (await shell(`cmd package query-activities --brief -a android.intent.action.${action} -c android.intent.category.DEFAULT -t ${type}`))
			.split('\n').filter(l => l.includes(APP + '/')).map(l => l.trim().split('/')[1]);
		for(const type of ['video/mp4', 'image/jpeg', 'audio/flac', 'application/zip', 'application/octet-stream', 'text/csv', 'text/html']) assert.deepStrictEqual(await takes(type), ['.Upload'], type);
		assert.deepStrictEqual(await takes('text/plain'), ['.HomeActivity']);
		for(const type of ['text/plain', 'video/mp4']) assert.deepStrictEqual(await takes(type, 'SEND_MULTIPLE'), ['.Upload'], type);

		const test = Object.assign({ mock, dir, login, posting, apk,
			open: link => start(`${view(link)} ${APP}`),
			/** Waits until a title is in the list of what was opened before. */
			opened: title => reach(`"${title}" in the list`, isText(title)),
			/** This test's own way to the server. The account only allows so many connections, and the app keeps its own for a while: 45 seconds without work (Pool in Nntp.kt). */
			connect: async () => {
				await until('the app has closed its connections', 90, () => !mock.sockets.size);
				return new dmid.Pool(mock.config(Object.assign({ connections: 1 }, login)));
			}
		}, posted);
		const failed = [], calm = Object.assign({}, mock.opts);
		const run = async name => {
			log(`--- ${name}`);
			try {
				if(name !== 'wish') { // wherever the one before stopped, all others begin with the list of what was opened
					await front();
					await tap(await until('the first page is there', 20, () => place('tab_watch')));
				}
				await PARTS[name](test);
			} catch(e) {
				failed.push(name);
				log(`FAILED: ${name}`);
				console.error(e);
				await screenshot(`failed-${name}`);
				await evidence(`failed-${name}`);
				// Everything as it was, for the next one.
				for(const o in mock.opts) if(!(o in calm)) delete mock.opts[o];
				Object.assign(mock.opts, calm);
				mock.onbody = null;
				await networks(true);
				await turn(false);
				await shell(`cmd uimode night no; am force-stop ${APP}`);
			}
		};
		if(only.includes('wish')) {
			await run('wish');
			await fresh();
		}
		await watching.server(test);
		for(const name in PARTS) if(name !== 'wish' && only.includes(name)) await run(name);
		const record = await shell('logcat -d'), crash = record.split('\n').filter(l => l.includes('AndroidRuntime') && / E |E\//.test(l));
		assert.ok(!/FATAL EXCEPTION/.test(record), `nothing crashed\n${crash.join('\n')}`);
		if(SLOW <= 2) assert.ok(!record.includes(`ANR in ${APP}`), 'the app always responded');
		assert.deepStrictEqual(failed, [], 'every part has passed');
		log('passed');
	} finally {
		await undo().catch(() => {}); // the phone may be gone
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
})().catch(async e => {
	console.error(e);
	await screenshot('failed').catch(() => {});
	process.exit(1);
});
