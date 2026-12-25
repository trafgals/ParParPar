"use strict";

// Text to show: nothing that could change how other text on the screen reads.
const clean = s => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
const oneLine = s => clean(s).replace(/\s+/g, ' ');
// Whether these are subtitles in the format of the web (WebVTT), with at least one line to show.
const isSubtitles = text => /^\ufeff?WEBVTT(?=[ \t\r\n])/.test(text) && text.includes('-->');

module.exports = { clean, oneLine, isSubtitles };
