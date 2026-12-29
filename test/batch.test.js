const test = require('node:test'), assert = require('node:assert');
const { fleet, sleep } = require('./helpers.js');
console.log = () => {};
const names = n => Object.fromEntries(Array.from({ length: n }, (_, i) => ['s8-00000' + i, {}]));
const use = async (f, fn) => { try { return await fn(f); } finally { f.close(); } };

test('a new phone goes from "Termux never opened" to in sync by itself', () => use(fleet({ 's8-a': {} }), async f => {
    let plan = await f.plan();
    assert.equal(plan.phones[0].state, 'planned');
    assert.equal(f.phone('s8-a').log.length, 0, 'planning changes nothing on the phone');
    f.batch.start(plan.id, 'test');
    let job = await f.finish();
    assert.equal(job.phones[0].state, 'ready', job.phones[0].result);
    assert.equal(f.stats.workers.get('s8-a').farm.status, 'in sync');
    assert.ok(job.phones[0].round >= 2 && job.phones[0].round <= 4, 'rounds: ' + job.phones[0].round);
}));

test('waits for a sshd that takes a moment to start', () => use(fleet({ 's8-a': { sshdMs: 60 } }), async f => {
    let job = await f.run();
    assert.equal(job.phones[0].state, 'ready', job.phones[0].result);
}));

test('several at a time, never more than the limit', () => use(fleet(names(9)), async f => {
    let job = await f.run();
    assert.equal(job.parallel, 4);
    assert.equal(job.counts.ready, 9, JSON.stringify(job.phones.map(p => p.result)));
    assert.equal(f.most(), 4);
}));

test('the limit is a setting', () => use(fleet(names(5), {}, {}, { setupParallel: 2 }), async f => {
    let job = await f.run();
    assert.equal(job.counts.ready, 5);
    assert.equal(f.most(), 2);
}));

test('a failing phone stops after the step failed twice, the others go on', () => use(fleet({ 's8-a': {}, 's8-bad': { broken: /set-disabled/ }, 's8-c': {} }), async f => {
    let job = await f.run(), bad = f.result('s8-bad');
    assert.equal(bad.state, 'failed');
    assert.match(bad.result, /lock screen off.*broken on purpose/);
    assert.equal(bad.round < 6, true);
    assert.equal(job.counts.ready, 2);
}));

test('SSH that refuses the key: failed with the reason, not repeated forever', () => use(fleet({ 's8-a': { keyTrusted: false } }), async f => {
    let p = (await f.run()).phones[0];
    assert.equal(p.state, 'failed');
    assert.match(p.result, /Permission denied/);
    assert.ok(p.round <= 5, 'rounds: ' + p.round);
}));

test('drift Apply never fixes (termuxSource) ends as "needs you"', () => use(fleet({ 's8-a': {} }, { termuxSource: 'github' }), async f => {
    let p = (await f.run()).phones[0];
    assert.equal(p.state, 'manual');
    assert.match(p.result, /all fdroid, want github/);
    assert.ok(p.round <= 4, 'rounds: ' + p.round);
}));

test('no Termux: says so after one round', () => use(fleet({ 's8-a': { termux: false } }), async f => {
    let p = (await f.run()).phones[0];
    assert.equal(p.state, 'manual');
    assert.match(p.result, /Install Termux/);
    assert.equal(p.round, 1);
}));

test('Termux that never unpacks: fails and says where to look', () => use(fleet({ 's8-a': { unpackMs: 1e6 } }, {}, { unpack: 30 }), async f => {
    f.phone('s8-a').open = () => {};
    let p = (await f.run()).phones[0];
    assert.equal(p.state, 'failed');
    assert.match(p.result, /has not unpacked/);
}));

test('a phone that goes offline fails, the others go on', () => use(fleet({ 's8-a': {}, 's8-b': {} }), async f => {
    let plan = await f.plan();
    f.phone('s8-a').up = false;
    f.batch.start(plan.id);
    let job = await f.finish();
    assert.equal(f.result('s8-a').state, 'failed');
    assert.match(f.result('s8-a').result, /offline/);
    assert.equal(job.counts.ready, 1);
}));

test('a phone that hangs gives up its place at the time limit and stays locked until it really ends', () => use(fleet({ 's8-a': { hang: /set-disabled/, hangMs: 1500 }, 's8-b': {} }, {}, { phoneMs: 700 }, { setupParallel: 1 }), async f => {
    let job = await f.run();
    assert.match(f.result('s8-a').result, /not ready after/);
    assert.equal(f.result('s8-b').state, 'ready', f.result('s8-b').result);
    assert.equal(job.state, 'done');
    let text = f.result('s8-a').result;
    for (let i = 0; i < 400 && f.farm.applying.size; i++) await sleep(10);
    assert.equal(f.farm.applying.size, 0, 'lock released in the end');
    assert.equal(f.result('s8-a').result, text, 'a late answer does not change the result');
}));

test('two runs on one phone at once are refused, by name and by address', () => use(fleet({ 's8-a': { hang: /set-disabled/, hangMs: 200 } }), async f => {
    let first = f.farm.apply('s8-a', false, 'one');
    await sleep(20);
    let second = await f.farm.apply('s8-a', false, 'two');
    assert.equal(second.locked, true);
    f.stats.workers.set('other-name', Object.assign({}, f.stats.workers.get('s8-a')));
    assert.equal((await f.farm.apply('other-name', false, 'three')).locked, true);
    await first;
    assert.equal(f.farm.applying.size, 0);
}));

test('one batch at a time; an old plan cannot be started', () => use(fleet(names(2)), async f => {
    let plan = await f.plan();
    assert.equal(f.batch.start('nope').ok, false);
    assert.equal(f.batch.start(plan.id).ok, true);
    assert.equal(f.batch.start(plan.id).ok, false);
    assert.equal(f.batch.plan('new').ok, false);
    await f.finish();
    f.batch.job.state = 'planned'; f.batch.job.planned = Date.now() - 2 * 3600e3;
    assert.match(f.batch.start(plan.id).error, /over an hour old/);
    assert.equal(f.batch.plan('no such tag').ok, false);
}));

test('stop: running phones finish their step, waiting ones are not started', () => use(fleet(names(6)), async f => {
    let plan = await f.plan();
    f.batch.start(plan.id);
    await sleep(5);
    assert.equal(f.batch.stop(plan.id).ok, true);
    let job = await f.finish();
    assert.equal(job.state, 'stopped');
    assert.equal(job.counts.stopped, 6);
    assert.equal(f.list.filter(p => p.log.length).length <= 4, true);
    assert.equal(f.farm.applying.size, 0);
}));

test('another phone at the known address is left alone', () => use(fleet({ 's8-a': { id: { serial: 'differentserial1' } }, 's8-b': {} }), async f => {
    let job = await f.run();
    assert.equal(f.result('s8-a').state, 'skipped');
    assert.match(f.result('s8-a').result, /another phone answers/);
    assert.equal(f.phone('s8-a').log.length, 0);
    assert.equal(job.counts.ready, 1);
}));

test('a phone in sync is not touched, and running steps that settle nothing ends after two rounds', () => use(fleet({ 's8-a': {} }), async f => {
    await f.run();
    let before = f.phone('s8-a').log.length, plan = await f.plan();
    assert.equal(plan.phones[0].state, 'ready');
    assert.equal(f.batch.start(plan.id).ok, false);
    assert.equal(f.phone('s8-a').log.length, before);
    // the CPU setting is accepted but never sticks
    f.phone('s8-a').done.delete('cpuset');
    let add = f.phone('s8-a').done.add.bind(f.phone('s8-a').done);
    f.phone('s8-a').done.add = k => (k === 'cpuset' ? null : add(k));
    let p = (await f.run()).phones[0];
    assert.equal(p.state, 'manual');
    assert.match(p.result, /cpuset/i);
    assert.equal(p.round, 2);
}));
