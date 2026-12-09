import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
    parseShowProperties,
    isCompilerDriverName,
    findCcacheBin,
    planCcacheProps,
    buildCompilerFarm,
    resolveCcacheForCompile,
    clearCcachePlanCache,
} from './ccacheResolver.js';

function makeFakeToolchain(t, { driverTarget = null } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccache-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bin = path.join(root, 'tools', 'avr-gcc', '7.3.0', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'avr-gcc'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'avr-g++'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'avr-objcopy'), '#!/bin/sh\n', { mode: 0o755 });
    if (driverTarget) {
        for (const n of ['avr-gcc', 'avr-g++']) {
            fs.rmSync(path.join(bin, n));
            fs.symlinkSync(driverTarget, path.join(bin, n));
        }
    }
    const ccacheBin = path.join(root, 'ccache');
    fs.writeFileSync(ccacheBin, 'fake', { mode: 0o755 });
    return { root, bin, ccacheBin };
}

const propsFor = (bin) => new Map([
    ['compiler.path', `${bin}/`],
    ['compiler.c.cmd', 'avr-gcc'],
    ['compiler.cpp.cmd', 'avr-g++'],
]);

test('parseShowProperties parses key=value lines', () => {
    const m = parseShowProperties('compiler.path=/x/bin/\ncompiler.c.cmd=avr-gcc\nnoise\nbuild.foo=a=b\n');
    assert.equal(m.get('compiler.path'), '/x/bin/');
    assert.equal(m.get('compiler.c.cmd'), 'avr-gcc');
    assert.equal(m.get('build.foo'), 'a=b');
});

test('isCompilerDriverName matches gcc/g++ drivers only', () => {
    for (const n of ['avr-gcc', 'arm-none-eabi-g++', 'xtensa-esp32-elf-gcc', 'riscv32-esp-elf-g++', 'gcc', 'g++'])
        assert.equal(isCompilerDriverName(n), true, n);
    for (const n of ['avr-objcopy', 'avr-ar', 'cc1', 'avr-gcc-ar'])
        assert.equal(isCompilerDriverName(n), false, n);
});

test('findCcacheBin: override, PATH, missing', (t) => {
    const { root, ccacheBin } = makeFakeToolchain(t);
    assert.equal(findCcacheBin({ env: { COMPILE_CCACHE_BIN: ccacheBin, PATH: '' } }), ccacheBin);
    assert.equal(findCcacheBin({ env: { PATH: root } }), ccacheBin);
    assert.equal(findCcacheBin({ env: { PATH: '/nonexistent' } }), null);
});

test('planCcacheProps: farm mode for AVR-shaped props', (t) => {
    const { bin, ccacheBin } = makeFakeToolchain(t);
    const plan = planCcacheProps(propsFor(bin), { ccacheBin });
    assert.equal(plan.mode, 'farm');
    assert.equal(plan.realBin, bin);
    assert.deepEqual(plan.toolNames, ['avr-gcc', 'avr-g++']);
});

test('planCcacheProps: docker-farm detection (drivers already -> ccache)', (t) => {
    const { root, bin, ccacheBin } = makeFakeToolchain(t, { driverTarget: '/usr/bin/ccache' });
    void root;
    const plan = planCcacheProps(propsFor(bin), { ccacheBin });
    assert.equal(plan.mode, 'docker-farm');
    assert.deepEqual(plan.props, []);
});

test('planCcacheProps: cmd-prefix mode when compiler.path empty + absolute cmds', (t) => {
    const { bin, ccacheBin } = makeFakeToolchain(t);
    const m = new Map([
        ['compiler.path', ''],
        ['compiler.c.cmd', path.join(bin, 'avr-gcc')],
    ]);
    const plan = planCcacheProps(m, { ccacheBin });
    assert.equal(plan.mode, 'cmd-prefix');
    assert.equal(plan.props[0][1], `ccache ${path.join(bin, 'avr-gcc')}`);
});

test('planCcacheProps: fallbacks (none) for unexpanded / missing tools', (t) => {
    const { bin, ccacheBin } = makeFakeToolchain(t);
    const unexpanded = new Map([
        ['compiler.path', `${bin}/`],
        ['compiler.c.cmd', '{build.crossprefix}gcc'],
    ]);
    assert.equal(planCcacheProps(unexpanded, { ccacheBin }).mode, 'none');
    const missing = new Map([
        ['compiler.path', '/no/such/bin/'],
        ['compiler.c.cmd', 'avr-gcc'],
    ]);
    assert.equal(planCcacheProps(missing, { ccacheBin }).mode, 'none');
    assert.equal(planCcacheProps(new Map(), { ccacheBin }).mode, 'none');
});

test('buildCompilerFarm: drivers -> ccache, rest -> real files, idempotent', (t) => {
    const { root, bin, ccacheBin } = makeFakeToolchain(t);
    const farmRoot = path.join(root, 'farms');
    const farm = buildCompilerFarm(bin, ccacheBin, { farmRoot });
    assert.equal(fs.readlinkSync(path.join(farm, 'avr-gcc')), ccacheBin);
    assert.equal(fs.readlinkSync(path.join(farm, 'avr-g++')), ccacheBin);
    assert.equal(fs.readlinkSync(path.join(farm, 'avr-objcopy')), path.join(bin, 'avr-objcopy'));
    assert.equal(buildCompilerFarm(bin, ccacheBin, { farmRoot }), farm);
});

test('resolveCcacheForCompile: happy path emits compiler.path override + CCACHE_PATH', (t) => {
    clearCcachePlanCache();
    const { root, bin, ccacheBin } = makeFakeToolchain(t);
    const dump = [`compiler.path=${bin}/`, 'compiler.c.cmd=avr-gcc', 'compiler.cpp.cmd=avr-g++'].join('\n');
    const plan = resolveCcacheForCompile({
        fqbn: 'arduino:avr:uno',
        sketchDir: root,
        env: { COMPILE_CCACHE_BIN: ccacheBin, PATH: '' },
        execImpl: () => dump,
        farmRoot: path.join(root, 'farms'),
    });
    assert.equal(plan.active, true);
    assert.equal(plan.mode, 'farm');
    assert.equal(plan.props.length, 2);
    assert.match(plan.props[1], /^compiler\.path=.+\/$/);
    assert.equal(plan.env.CCACHE_PATH, bin);
    // cached per FQBN
    const again = resolveCcacheForCompile({
        fqbn: 'arduino:avr:uno', sketchDir: root,
        env: { COMPILE_CCACHE_BIN: ccacheBin, PATH: '' },
        execImpl: () => { throw new Error('must not be called'); },
    });
    assert.equal(again, plan);
});

test('resolveCcacheForCompile: missing binary / COMPILE_CCACHE=off / show-properties failure = clean no-op', (t) => {
    clearCcachePlanCache();
    const { root } = makeFakeToolchain(t);
    const sketchDir = root;
    const noBin = resolveCcacheForCompile({
        fqbn: 'arduino:avr:uno', sketchDir,
        env: { PATH: '/nonexistent' },
        execImpl: () => { throw new Error('must not be called'); },
        useCache: false,
    });
    assert.deepEqual(noBin.props, []);
    assert.equal(noBin.active, false);
    assert.match(noBin.reason, /not found/);

    const off = resolveCcacheForCompile({
        fqbn: 'arduino:avr:uno', sketchDir,
        env: { COMPILE_CCACHE: 'off', PATH: '/nonexistent' },
        execImpl: () => '', useCache: false,
    });
    assert.equal(off.active, false);

    const { bin, ccacheBin } = makeFakeToolchain(t);
    void bin;
    const fail = resolveCcacheForCompile({
        fqbn: 'esp32:esp32:esp32', sketchDir,
        env: { COMPILE_CCACHE_BIN: ccacheBin, PATH: '' },
        execImpl: () => { throw new Error('boom'); },
        farmRoot: path.join(root, 'farms2'),
        useCache: false,
    });
    assert.equal(fail.active, false);
    assert.match(fail.reason, /--show-properties failed/);
});
