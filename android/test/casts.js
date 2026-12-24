'use strict';
// Looks into the finished app for casts to classes that the oldest phones it runs on do not have. Such a cast fails even
// if there is nothing to cast. The libraries keep them where only newer phones come by, but when R8 optimises, it merges
// classes and puts casts elsewhere: on Android 11, making a small version of a video crashed. See app/rules.pro.
//
// Usage: node android/test/casts.js [apk] [mapping], after ./gradlew :app:assembleRelease. Needs ANDROID_HOME.

const fs = require('fs'), path = require('path'), readline = require('readline');
const { spawn } = require('child_process');

const app = path.join(__dirname, '..', 'app'), built = (...a) => path.join(app, 'build', 'outputs', ...a);
const [apk = built('apk', 'release', 'app-release.apk'), mapping = built('mapping', 'release', 'mapping.txt')] = process.argv.slice(2);
const sdk = process.env.ANDROID_HOME;
const latest = (folder, file) => {
	const found = fs.readdirSync(path.join(sdk, folder)).filter(v => fs.existsSync(path.join(sdk, folder, v, file)));
	if(!found.length) throw new Error(`There is no ${file} in ${folder} of the SDK`);
	return path.join(sdk, folder, found.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop(), file);
};

(async () => {
	const oldest = Number(/minSdk = (\d+)/.exec(fs.readFileSync(path.join(app, 'build.gradle.kts'), 'utf8'))[1]);
	const since = new Map();
	for(const m of fs.readFileSync(latest('platforms', path.join('data', 'api-versions.xml')), 'utf8').matchAll(/<class name="([^"]+)"[^>]* since="(\d+)/g)) since.set(m[1], Number(m[2]));
	const names = new Map();
	for(const m of fs.readFileSync(mapping, 'utf8').matchAll(/^(\S+) -> (\S+):$/gm)) names.set(m[2], m[1]);
	const dump = spawn(latest('build-tools', process.platform === 'win32' ? 'dexdump.exe' : 'dexdump'), ['-d', apk], { stdio: ['ignore', 'pipe', 'inherit'] });
	const over = new Promise((done, failed) => dump.on('error', failed).on('close', code => code ? failed(new Error(`dexdump ended with ${code}`)) : done()));
	let holder = '', classes = 0, casts = 0;
	const wrong = new Set();
	for await (const line of readline.createInterface({ input: dump.stdout })) {
		let m;
		if((m = /Class descriptor {2}: 'L(.*);'/.exec(line))) {
			holder = m[1].replace(/\//g, '.');
			holder = names.get(holder) || holder;
			classes++;
		} else if((m = /: check-cast [^,]*, \[*L([^;]+);/.exec(line)) && since.get(m[1]) > oldest) {
			casts++;
			// R8 makes these helpers for what only newer phones have.
			if(!/\$\$ExternalSyntheticApiModelOutline\d+$/.test(holder)) wrong.add(`${holder} casts to ${m[1]}, which came with API ${since.get(m[1])}`);
		}
	}
	await over;
	if(classes < 500 || !casts || !since.size || !names.size) throw new Error(`This cannot be right: ${classes} classes, ${casts} casts, ${since.size} known classes, ${names.size} names`);
	for(const w of wrong) console.error(w);
	console.log(`${classes} classes, ${casts} casts to classes newer than API ${oldest}, ${wrong.size} of them where older phones come by`);
	process.exitCode = wrong.size ? 1 : 0;
})().catch(e => { console.error(e.message); process.exitCode = 1; });
