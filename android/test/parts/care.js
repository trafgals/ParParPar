"use strict";

// What the phone test needs to know about looking after uploads: what the server has of them, and what the list says.

const dmid = require('../../../lib/dmid');
const { APP, log, shell, back, until, screen, find, reach, tap, isText, isAbout } = require('../support/phone');

/** The articles of a small upload, with its repair data. */
function parts(mock, text) {
	const link = dmid.link.parse(text), layout = new dmid.Layout(link), sealer = new dmid.Sealer(link);
	const all = Array.from({ length: layout.groups }, (_, group) => [...layout.groupArticles(group)]).flat().map(([type, i]) => [0, 1, 2, 3, 4].map(attempt => sealer.messageId(type, i, attempt)));
	return {
		/** The server loses the first few of them. */
		lose: n => all.slice(0, n).flat().forEach(id => mock.articles.delete(id)),
		whole: () => all.every(ids => ids.some(id => mock.articles.has(id)))
	};
}

/** Waits until the list says so about one of the uploads. */
const checked = (name, pattern, seconds) => until(`${name}: ${pattern}`, seconds, async () => {
	const all = await screen(), i = all.findIndex(n => n.id === 'name' && n.text === name), rest = all.slice(i + 1), next = rest.findIndex(n => n.id === 'name');
	return i >= 0 && rest.slice(0, next < 0 ? undefined : next).find(n => n.id === 'small' && pattern.test(n.text));
});
async function askFor(name) {
	await tap(await reach('its menu', isAbout(`Details of ${name}`)));
	await tap(await find('the way to check it', isText('Check it now')));
}

/**
 * Makes it look as if the last checks were long ago, while the app is closed: end() has to see to that. Returns whether that
 * was possible, and the phone would let the app check something by itself.
 */
async function everyDay(end) {
	const network = await shell('dumpsys connectivity'), id = (/Active default network: (\d+)/.exec(network) || [])[1];
	if(!network.split('\n').some(l => l.includes(`network{${id}}`) && l.includes('NOT_METERED'))) {
		log('not tested on this phone: whether it checks uploads by itself, because its network costs something');
		return false;
	}
	await end();
	// Not with "sed -i": it makes a new file, which the app may not replace.
	const list = `/data/data/${APP}/files/transfers/transfers.json`, copy = '/data/local/tmp/transfers.json';
	const done = await shell(`su 0 sh -c 'sed "s/\\"at\\":[0-9]*/\\"at\\":1/g" ${list} > ${copy} && cat ${copy} > ${list} && rm ${copy} && echo done'`).catch(() => '');
	if(/done/.test(done)) return true;
	log('not tested on this phone: whether it checks uploads by itself, because nothing can be changed in the app');
	return false;
}

/** How often that is can be changed. Then the phone is told. */
async function settings() {
	const planned = async () => /JOB [^\n]*\.CareJob/.test(await shell(`dumpsys jobscheduler ${APP}`));
	await until('the phone is to wake the app once a day', 20, planned);
	await tap(await find('the way to the settings', isAbout('Settings')));
	await tap(await reach('the choice', isText('Never')));
	await until('the phone does not wake it any more', 20, async () => !await planned());
	await find('what that means', isText('Only when you ask for it, under Uploads.'));
	await tap(await find('the other choice', isText('2 weeks')));
	await until('the phone is to wake it again', 20, planned);
	await back();
	await reach('what the list says', isText('The app checks these every 2 weeks, and puts back what is missing.'));
	log('the phone wakes the app as often as the settings say');
}

module.exports = { parts, checked, askFor, everyDay, settings };
