"use strict";

// What the app says to those who look at something else, for an event of the engine:
// { title, body, place }, or undefined if nothing. place: what to show if they come.

const DID = {
	upload: ['Uploaded', 'Could not upload'], download: ['Downloaded', 'Could not download'], publish: ['Published', 'Could not publish'],
	rows: ['Repair data added to', 'Could not add repair data to'], full: ['Checked all of', 'Could not check all of']
};

function notice(name, value) {
	if(name === 'ended') return { title: `${DID[value.kind][value.state === 'done' ? 0 : 1]} ${value.name}`, body: value.error || '' };
	// Nobody has an original of a library: it is a list and the uploads in it.
	if(name === 'lost') return { title: `Parts of ${value.name} are lost`, body: `More has gone missing than can be repaired.${value.library ? '' : ' The original file can bring it back.'}`, place: 'care' };
}

module.exports = { notice };
