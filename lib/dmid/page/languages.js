"use strict";

// Sound tracks and subtitles: what they are called, and which ones somebody wants. The TV
// app has this too.
const languages = (() => {
	// Which languages somebody has chosen, for the next film.
	const wish = {
		get(name) { try { return localStorage.getItem(name); } catch(e) { return null; } },
		set(name, value) { try { localStorage.setItem(name, value); } catch(e) { /* not allowed: then not */ } }
	};
	// Older browsers, such as those of TVs, do not know what languages are called.
	const KNOWN = {}, first = l => l.split('-')[0].toLowerCase();
	for(const l of ('ar Arabic|bg Bulgarian|bn Bangla|ca Catalan|cs Czech|cy Welsh|da Danish|de German|el Greek|en English|es Spanish|et Estonian|eu Basque|fa Persian|fi Finnish|fil Filipino|fr French|ga Irish|gl Galician|he Hebrew|hi Hindi|' +
		'hr Croatian|hu Hungarian|id Indonesian|is Icelandic|it Italian|ja Japanese|ko Korean|lt Lithuanian|lv Latvian|ms Malay|nb Norwegian Bokmål|nl Dutch|no Norwegian|pl Polish|pt Portuguese|ro Romanian|ru Russian|sk Slovak|sl Slovenian|' +
		'sq Albanian|sr Serbian|sv Swedish|sw Swahili|ta Tamil|te Telugu|th Thai|tr Turkish|uk Ukrainian|ur Urdu|vi Vietnamese|yue Cantonese|zh Chinese').split('|')) KNOWN[l.slice(0, l.indexOf(' '))] = l.slice(l.indexOf(' ') + 1);
	const names = (() => { try { return new Intl.DisplayNames([navigator.language, 'en'], { type: 'language' }); } catch(e) { return { of: l => KNOWN[first(l)] || l }; } })();
	function named({ language, title, forced }, n, what) {
		let name = '';
		try { name = language && names.of(language); } catch(e) { name = language; }
		name = name.slice(0, 1).toUpperCase() + name.slice(1);
		return [name || (!title && what + ' ' + (n + 1)), title, forced && 'only what is foreign'].filter(Boolean).join(', ');
	}
	// All versions have the same sound tracks, but not everything can be served with another than the first.
	const sounds = i => [i, ...i.versions].map(s => s.audio || []).reduce((a, b) => b.length > a.length ? b : a, []);
	const texts = i => i.subtitles || [];
	const same = (a, b) => first(a) === first(b);
	// What somebody wants to hear and read, going by what they have chosen before.
	function wanted(i) {
		const all = sounds(i), sound = wish.get('sound'), text = wish.get('subtitles');
		const hears = Math.max(0, sound ? all.findIndex(a => a.language && same(a.language, sound)) : 0);
		const spoken = (all[hears] || { language: '' }).language, find = (language, forced) => texts(i).findIndex(s => s.forced === forced && same(s.language, language));
		const reads = text ? find(text, false) : -1;
		// What is needed to understand the rest, such as signs.
		return [hears, reads < 0 && spoken ? find(spoken, true) : reads];
	}
	return {
		wish, named, sounds, texts, same, wanted,
		// Whether this version can be had with sound track n, and where.
		has: (source, n) => !n || (source.audio || []).length > n,
		path: (source, n) => n ? source.path.replace('/v/' + source.id + '/', '/v/' + source.id + '+' + n + '/') : source.path
	};
})();
