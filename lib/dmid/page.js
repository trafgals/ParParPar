"use strict";

// Puts the page that the local web server shows together from its parts, in
// the folder "page". It is one answer without anything else to load, and only
// what carries the number that it was made with counts as part of it.

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'page');
const SCRIPTS = ['common.js', 'backdrop.js', 'controls.js', 'languages.js', 'tracks.js', 'series.js', 'watching.js', 'folders.js', 'main.js'];

// nonce: the number for this answer. extra: what a program that shows the page
// in a window of its own adds to it, each of them text:
//   tabs      markup for the top of the page
//   sections  markup for its main part. A <section id="…" hidden> whose name the
//             script adds to `tabs` is shown when the address ends in #…
//   style     CSS, after that of the page
//   script    runs last and sees all that the other scripts define; `app` in
//             common.js is there to be changed by it
async function build(nonce, extra) {
	const { tabs = '', sections = '', style = '', script = '' } = extra || {};
	const [html, css, mark, ...scripts] = await Promise.all(['index.html', 'style.css', 'mark.svg', ...SCRIPTS].map(f => fs.promises.readFile(path.join(DIR, f), 'utf8')));
	const parts = {
		'<!--STYLE-->': `<style nonce="${nonce}">\n${css}${style}</style>`,
		'<!--SCRIPTS-->': [...scripts, script].filter(Boolean).map(s => `<script nonce="${nonce}">\n${s}</script>`).join('\n'),
		'__ICON__': 'data:image/svg+xml,' + encodeURIComponent(mark.trim()),
		'<!--MARK-->': mark.trim(), '<!--TABS-->': tabs, '<!--SECTIONS-->': sections
	};
	return html.replace(/<!--[A-Z]+-->|__ICON__/g, name => parts[name]);
}

module.exports = { build };
