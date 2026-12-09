// ccache resolution for arduino-cli compiles.
//
// Why this exists: most platform.txt files set
//   compiler.path=<abs toolchain bin>/
//   compiler.c.cmd=avr-gcc            (bare tool basename)
// and recipes invoke {compiler.path}{compiler.c.cmd}. Naively setting
// compiler.c.cmd="ccache avr-gcc" yields "<absbin>/ccache avr-gcc" — broken.
// The Docker image solves this with a symlink farm in the real toolchain
// bin (Dockerfile.compiler): *-gcc/*-g++ entries symlink to /usr/bin/ccache
// and CCACHE_PATH points at the real tools. This module does the same thing
// WITHOUT mutating ~/.arduino15: it builds a farm dir (one symlink per file
// in the real bin; compiler drivers -> ccache binary, everything else ->
// real file), then overrides only `compiler.path` to the farm dir and sets
// CCACHE_PATH=<real bin>[...] so ccache (argv0 = e.g. avr-gcc) finds the
// real compiler. Works for every family whose platform.txt follows the
// compiler.path+cmd recipe shape (AVR, RP2040 arm+riscv, ESP32
// xtensa+riscv, STM32 xpack) because the toolchain + tool names come from
// `arduino-cli compile --show-properties` expansion, not a hardcoded table.
//
// Failure contract: ANY problem (ccache missing, show-properties fails,
// unexpected property shape, farm build fails) returns { props: [], env: {},
// active: false, reason } — i.e. today's exact argv. Compiles never break
// because of ccache. Set COMPILE_CCACHE=off to disable entirely,
// COMPILE_CCACHE_BIN=<path> to override binary discovery.

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

export const COMPILER_CMD_KEYS = ['compiler.c.cmd', 'compiler.cpp.cmd', 'compiler.S.cmd'];

// Driver basenames that should route through ccache (argv0 carries the name).
// Matches the Dockerfile.compiler farm: *-gcc and *-g++.
export function isCompilerDriverName(name) {
    return /^(?:.*-)?gcc$/.test(name) || /^(?:.*-)?g\+\+$/.test(name);
}

/** Parse `arduino-cli compile --show-properties` stdout into a Map. */
export function parseShowProperties(text) {
    const props = new Map();
    for (const line of String(text || '').split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
    return props;
}

// Find an executable by name/path. `envOverride` (COMPILE_CCACHE_BIN) wins.
export function findCcacheBin({
    env = process.env,
    fsImpl = fs,
    pathMod = path,
} = {}) {
    const override = env.COMPILE_CCACHE_BIN;
    const candidates = [];
    if (override) candidates.push(override);
    candidates.push('ccache');
    const pathDirs = String(env.PATH || '').split(pathMod.delimiter).filter(Boolean);
    for (const cand of candidates) {
        if (cand.includes('/')) {
            try {
                fsImpl.accessSync(cand, fsImpl.constants.X_OK);
                return cand;
            } catch { /* try next */ }
            continue;
        }
        for (const dir of pathDirs) {
            const full = pathMod.join(dir, cand);
            try {
                fsImpl.accessSync(full, fsImpl.constants.X_OK);
                return full;
            } catch { /* keep searching */ }
        }
    }
    return null;
}

/**
 * Pure planning step (unit-testable): given expanded properties, decide the
 * --build-property overrides. Returns one of:
 *   { mode: 'farm', props: [['compiler.path', '<farm>/']], realBin, toolNames }
 *   { mode: 'cmd-prefix', props: [[key, 'ccache <abs tool>'], ...], realBin, toolNames }
 *     (only when compiler.path is empty — recipe invokes the cmd bare)
 *   { mode: 'docker-farm', props: [] }  (toolchain drivers already -> ccache)
 *   { mode: 'none', reason }            (fall back to today's argv)
 */
export function planCcacheProps(props, { ccacheBin, fsImpl = fs, pathMod = path } = {}) {
    const compilerPath = props.get('compiler.path') || '';
    const cmds = COMPILER_CMD_KEYS
        .map((key) => [key, props.get(key) || ''])
        .filter(([, v]) => v.length > 0);
    if (cmds.length === 0) return { mode: 'none', reason: 'no compiler.*.cmd properties' };

    const toolNames = [];
    for (const [, raw] of cmds) {
        if (/\s/.test(raw)) return { mode: 'none', reason: `compiler cmd contains whitespace: ${raw}` };
        if (raw.includes('{')) return { mode: 'none', reason: `compiler cmd not fully expanded: ${raw}` };
        const base = pathMod.basename(raw);
        if (!toolNames.includes(base)) toolNames.push(base);
    }

    // Resolve each tool to a real file and detect an already-active farm.
    let realBin = null;
    for (const name of toolNames) {
        let toolPath;
        if (pathMod.isAbsolute(name) || compilerPath === '') {
            // Bare-cmd recipe (or absolute cmd): the cmd itself (or its dir)
            // must be resolvable. Abs cmds keep their own dir.
            if (pathMod.isAbsolute(cmds.find(([, v]) => pathMod.basename(v) === name)?.[1] || '')) {
                toolPath = cmds.find(([, v]) => pathMod.basename(v) === name)[1];
            } else {
                return { mode: 'none', reason: 'compiler.path empty and cmd not absolute; cannot locate real tool' };
            }
        } else {
            toolPath = pathMod.join(compilerPath, name);
        }
        const dir = pathMod.dirname(toolPath);
        if (realBin === null) realBin = dir;
        else if (realBin !== dir) return { mode: 'none', reason: `compiler tools span multiple dirs (${realBin} vs ${dir})` };
        let lst;
        try { lst = fsImpl.lstatSync(toolPath); } catch { return { mode: 'none', reason: `compiler tool not found: ${toolPath}` }; }
        if (lst.isSymbolicLink()) {
            let target = '';
            try { target = fsImpl.readlinkSync(toolPath); } catch { /* ignore */ }
            if (pathMod.basename(target) === 'ccache') return { mode: 'docker-farm', props: [] };
        }
        if (ccacheBin) {
            try {
                if (fsImpl.realpathSync(toolPath) === fsImpl.realpathSync(ccacheBin)) {
                    return { mode: 'docker-farm', props: [] };
                }
            } catch { /* ignore */ }
        }
    }

    if (!compilerPath) {
        // Recipe runs the bare cmd: "ccache <abs real tool>" is safe here.
        const propsOut = cmds.map(([key, raw]) => {
            const toolPath = pathMod.isAbsolute(raw) ? raw : pathMod.join(realBin, pathMod.basename(raw));
            return [key, `ccache ${toolPath}`];
        });
        return { mode: 'cmd-prefix', props: propsOut, realBin, toolNames };
    }
    return { mode: 'farm', props: [], realBin, toolNames };
}

/** Build (or reuse) a symlink farm dir mirroring realBin, drivers -> ccache. */
export function buildCompilerFarm(realBin, ccacheBin, { farmRoot, fsImpl = fs, pathMod = path } = {}) {
    const key = crypto.createHash('sha1').update(`${realBin}\n${ccacheBin}`).digest('hex').slice(0, 12);
    const farmDir = pathMod.join(farmRoot, key);
    const names = fsImpl.readdirSync(realBin);
    fsImpl.mkdirSync(farmDir, { recursive: true });
    for (const name of names) {
        const dest = pathMod.join(farmDir, name);
        const target = isCompilerDriverName(name) ? ccacheBin : pathMod.join(realBin, name);
        let existing = null;
        try { existing = fsImpl.readlinkSync(dest); } catch { /* not a symlink */ }
        if (existing === target) continue;
        try { fsImpl.rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ }
        fsImpl.symlinkSync(target, dest);
    }
    return farmDir;
}

const planCache = new Map(); // fqbn -> plan result (success or failure)

function defaultShowProperties(fqbn, sketchDir, arduinoCliPath) {
    return execFileSync(arduinoCliPath, ['compile', '--fqbn', fqbn, '--show-properties', sketchDir], {
        timeout: 15000,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
    });
}

/**
 * Resolve the ccache plan for one FQBN. Cached per FQBN. Never throws.
 * @returns {{active:boolean, mode:string, reason:string|null,
 *            props:string[], env:Object, realBin:string|null, toolNames:string[]}}
 */
export function resolveCcacheForCompile({
    fqbn,
    sketchDir,
    arduinoCliPath = 'arduino-cli',
    env = process.env,
    fsImpl = fs,
    execImpl = defaultShowProperties,
    farmRoot = path.join(os.tmpdir(), 'openhw-compiler-farms'),
    log = () => {},
    useCache = true,
} = {}) {
    const none = (reason) => ({ active: false, mode: 'none', reason, props: [], env: {}, realBin: null, toolNames: [] });
    try {
        if (env.COMPILE_CCACHE === 'off') return none('COMPILE_CCACHE=off');
        if (!fqbn || !sketchDir) return none('missing fqbn/sketchDir');
        if (useCache && planCache.has(fqbn)) return planCache.get(fqbn);

        const finish = (plan) => { if (useCache) planCache.set(fqbn, plan); return plan; };

        const ccacheBin = findCcacheBin({ env, fsImpl });
        if (!ccacheBin) {
            const plan = none('ccache binary not found on PATH (set COMPILE_CCACHE_BIN)');
            log(`[ccache] disabled for ${fqbn}: ${plan.reason}`);
            return finish(plan);
        }

        let propsMap;
        try {
            propsMap = parseShowProperties(execImpl(fqbn, sketchDir, arduinoCliPath));
        } catch (err) {
            const plan = none(`--show-properties failed: ${err?.message || err}`);
            log(`[ccache] disabled for ${fqbn}: ${plan.reason}`);
            return finish(plan);
        }

        const planned = planCcacheProps(propsMap, { ccacheBin, fsImpl });
        if (planned.mode === 'none') {
            const plan = none(planned.reason);
            log(`[ccache] disabled for ${fqbn}: ${plan.reason}`);
            return finish(plan);
        }
        if (planned.mode === 'docker-farm') {
            const plan = { active: true, mode: 'docker-farm', reason: null, props: [], env: {}, realBin: planned.realBin ?? null, toolNames: planned.toolNames ?? [] };
            log(`[ccache] ${fqbn}: toolchain symlink farm already routes to ccache`);
            return finish(plan);
        }

        let buildProps;
        if (planned.mode === 'farm') {
            const farmDir = buildCompilerFarm(planned.realBin, ccacheBin, { farmRoot, fsImpl });
            buildProps = [['compiler.path', `${farmDir}/`]];
        } else {
            buildProps = planned.props;
        }
        const props = [];
        for (const [k, v] of buildProps) props.push('--build-property', `${k}=${v}`);
        // CCACHE_PATH: real bin first, then any pre-existing entries (Docker
        // bin.real dirs collected by the controller) so ccache finds the
        // real driver by argv0 name.
        const existing = String(env.CCACHE_PATH || '').split(path.delimiter).filter(Boolean);
        const ccachePath = [planned.realBin, ...existing.filter((d) => d !== planned.realBin)].join(path.delimiter);
        const plan = {
            active: true,
            mode: planned.mode,
            reason: null,
            props,
            env: { CCACHE_PATH: ccachePath },
            realBin: planned.realBin,
            toolNames: planned.toolNames || [],
        };
        log(`[ccache] ${fqbn}: mode=${plan.mode} tools=${plan.toolNames.join(',')} realBin=${plan.realBin}`);
        return finish(plan);
    } catch (err) {
        return none(`resolution error: ${err?.message || err}`);
    }
}

// Test/maintenance hook: drop cached per-FQBN plans.
export function clearCcachePlanCache() { planCache.clear(); }
