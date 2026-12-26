"use strict";

// Runs the service of the app in place of the TV. Started with the version of Node.js that
// TVs have: node service.js <main.js of the service>. It hears about every start that the
// page asks for as a message, a list of { key, value }.

// What the page has asked for, and when, for whoever has to find out why a test failed.
const http = require('http'), { createServer } = http;
http.createServer = (...args) => createServer(...args).on('request', (req, res) => {
	const began = Date.now(), at = new Date(began).toTimeString().slice(0, 8);
	const say = how => console.log(`${at} ${req.method} ${req.url.replace(/^\/[^/]*/, '')} ${req.headers.range || ''} ${res.statusCode} ${how} after ${Date.now() - began} ms`);
	let sent = false;
	res.on('finish', () => { sent = true; say('sent'); }).on('close', () => { if(!sent) say('was given up'); });
});

let data = [];
const end = () => {
	app.onExit();
	process.exit(0);
};
global.tizen = { application: { getCurrentApplication: () => ({
	getRequestedAppControl: () => ({ appControl: { data } }),
	exit: end
}) } };
const app = require(process.argv[2]);
app.onStart();
process.on('message', list => {
	data = list;
	app.onRequest();
});
process.on('disconnect', end);
