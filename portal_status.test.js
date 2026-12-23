const assert = require('node:assert/strict');
const { snapshot } = require('./portal_status');
const guest = { ws: { readyState: 1, lastPong: 70000 } };
const member = () => ({ accountId: 'player', ws: { ...guest.ws } });
const room = { zone: 'city', players: [guest,member(),member(),{ws:{readyState:3,lastPong:70000}},{ws:{readyState:1,lastPong:1}}],cityRaids:[{phase:'active',until:70001}] };
assert.deepEqual(snapshot([],70000),{online:0,raid:false});
assert.deepEqual(snapshot([room,{players:[guest,member()]}],70000),{online:2,raid:true});
assert.deepEqual(snapshot([room],70001),{online:2,raid:false});
console.log('Presence and raid checks passed');
