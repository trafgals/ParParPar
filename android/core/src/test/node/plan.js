"use strict";

// What the command line tool would make of videos, for the test that the app does
// the same. Reads a list of { width, height, duration, bitrate, sizes, stills }.

const { plan } = require('../../../../../lib/dmid/convert');
console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0, 'utf8')).map(v => plan(v, v))));
