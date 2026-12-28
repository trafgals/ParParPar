#!/usr/bin/env node
'use strict';

// Posts every file in a folder to Usenet with dmid (each one encrypted, with a
// link of its own) and writes the links as Markdown, for a release's notes.
// Used by .github/workflows/publish-usenet.yml. The server comes from the
// DMID_* variables, as for dmid itself.
//
//   node scripts/publish-release.js <folder> <notes.md>

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const dmid = path.join(__dirname, '..', 'bin', 'dmid.js');
const MARKER = '<!-- dmid-links -->';
const TRIES = 3;

// dmid prints the link, and nothing else, on stdout.
function post(file, env) {
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, [dmid, 'post', file], { env, stdio: ['ignore', 'pipe', 'inherit'] });
		let out = '';
		p.stdout.setEncoding('utf8').on('data', d => out += d);
		p.on('error', reject);
		p.on('close', code => {
			const link = out.trim().split('\n').pop() || '';
			if(code === 0 && link.startsWith('magnet:?xt=urn:dmid:')) resolve(link);
			else reject(new Error(`dmid post ${path.basename(file)} ended with code ${code}`));
		});
	});
}

async function publish(dir, env = process.env) {
	// A .dmid file is what dmid leaves next to an upload
	const files = fs.readdirSync(dir, { withFileTypes: true })
		.filter(e => e.isFile() && !/\.dmid(-resume)?$/.test(e.name)).map(e => e.name).sort();
	if(!files.length) throw new Error(`No files in ${dir}`);

	const links = [];
	for(const name of files) {
		for(let i = 1;; i++) {
			try {
				// an unfinished upload goes on where it stopped
				const link = await post(path.join(dir, name), env);
				// keeps it out of the log of a run
				if(env.GITHUB_ACTIONS) process.stdout.write(`::add-mask::${link}\n`);
				links.push({ name, link });
				break;
			} catch(e) {
				if(i >= TRIES) throw e;
				console.error(`${e.message}; trying again`);
			}
		}
	}
	return links;
}

function notes(links) {
	return `${MARKER}\n## Usenet\n\nEncrypted articles, one link for each file. Whoever has a link can download the file, ` +
		'with `dmid get <link>` or one of the DMID apps.\n\n' +
		links.map(l => `**${l.name}**\n\n\`\`\`\n${l.link}\n\`\`\`\n`).join('\n');
}

module.exports = { publish, notes, MARKER };

if(require.main === module) {
	const [dir, out] = process.argv.slice(2);
	if(!dir || !out) {
		console.error('usage: publish-release.js <folder> <notes.md>');
		process.exit(2);
	}
	publish(dir).then(links => fs.writeFileSync(out, notes(links))).catch(e => {
		console.error(e.message);
		process.exit(1);
	});
}
