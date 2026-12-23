"use strict";

// The part that does the work, shared with the command line tool: next to this
// folder in the finished app, one level higher in the repository.

const fs = require('fs');
const path = require('path');

const packed = path.join(__dirname, '..', 'lib', 'dmid');
module.exports = require(fs.existsSync(packed) ? packed : path.join(__dirname, '..', '..', 'lib', 'dmid'));
