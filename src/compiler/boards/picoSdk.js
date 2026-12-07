import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

const DEFAULT_PICO_SDK_PATH = '/opt/pico-sdk';

export function resolvePicoBoard(fqbn) {
    const lower = String(fqbn || '').toLowerCase();
    if (lower.includes('rpipico2w') || lower.includes('pico2_w')) {
        return { board: 'pico2_w', familyId: 0xe48bff59 };
    }
    if (lower.includes('rpipico2') || lower.includes('rp2350') || lower.includes('pico2')) {
        return { board: 'pico2', familyId: 0xe48bff59 };
    }
    if (lower.includes('rpipicow') || lower.includes('pico_w')) {
        return { board: 'pico_w', familyId: 0xe48bff56 };
    }
    return { board: 'pico', familyId: 0xe48bff56 };
}

function execAsync(cmd, args, opts = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, opts, (error, stdout, stderr) => {
            resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function parseElfSegmentsForUf2(elf) {
    if (elf.length < 52 || elf[0] !== 0x7f || elf[1] !== 0x45 || elf[2] !== 0x4c || elf[3] !== 0x46) {
        return [];
    }
    const phoff = elf.readUInt32LE(28);
    const phentsize = elf.readUInt16LE(42);
    const phnum = elf.readUInt16LE(44);
    const segments = [];
    for (let i = 0; i < phnum; i++) {
        const off = phoff + i * phentsize;
        if (off + 32 > elf.length) break;
        const type = elf.readUInt32LE(off);
        const fileOffset = elf.readUInt32LE(off + 4);
        const paddr = elf.readUInt32LE(off + 12);
        const filesz = elf.readUInt32LE(off + 16);
        // PT_LOAD (1) in flash range (>= 0x10000000)
        if (type === 1 && filesz > 0 && paddr >= 0x10000000 && fileOffset + filesz <= elf.length) {
            segments.push({ addr: paddr, data: elf.subarray(fileOffset, fileOffset + filesz) });
        }
    }
    return segments;
}

function encodeUf2FromElf(elfBytes, familyId) {
    const segments = parseElfSegmentsForUf2(elfBytes);
    if (segments.length === 0) return null;
    const chunks = [];
    for (const seg of segments) {
        for (let off = 0; off < seg.data.length; off += 256) {
            chunks.push({ addr: seg.addr + off, slice: seg.data.subarray(off, off + 256) });
        }
    }
    const totalBlocks = chunks.length;
    const out = Buffer.alloc(totalBlocks * 512);
    for (let i = 0; i < totalBlocks; i++) {
        const block = out.subarray(i * 512, (i + 1) * 512);
        block.writeUInt32LE(0x0A324655, 0);   // magicStart0
        block.writeUInt32LE(0x9E5D5157, 4);   // magicStart1
        block.writeUInt32LE(0x00002000, 8);   // flags: familyID present
        block.writeUInt32LE(chunks[i].addr >>> 0, 12);
        block.writeUInt32LE(256, 16);         // payloadSize
        block.writeUInt32LE(i, 20);           // blockNo
        block.writeUInt32LE(totalBlocks, 24); // numBlocks
        block.writeUInt32LE(familyId >>> 0, 28);
        chunks[i].slice.copy(block, 32);
        block.writeUInt32LE(0x0AB16F30, 508); // magicEnd
    }
    return out;
}

function buildDefaultCMakeLists(sourceFiles, targetName = 'app') {
    const quoted = sourceFiles.map((f) => `"${f.replace(/"/g, '')}"`).join('\n    ');
    return `cmake_minimum_required(VERSION 3.13)
include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)
project(${targetName} C CXX ASM)
set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)
pico_sdk_init()
add_executable(${targetName}
    ${quoted}
)
target_link_libraries(${targetName}
    pico_stdlib
    hardware_gpio
    hardware_i2c
    hardware_spi
    hardware_pwm
    hardware_adc
    hardware_uart
)
pico_enable_stdio_uart(${targetName} 1)
pico_enable_stdio_usb(${targetName} 0)
pico_add_extra_outputs(${targetName})
`;
}

/**
 * Compile a Pico SDK (C/C++ CMake) project using /opt/pico-sdk and arm-none-eabi-gcc.
 */
export async function compileWithPicoSdk({ sketchDir, buildDir, fqbn, code, validFiles = [] }) {
    const picoSdkPath = String(process.env.PICO_SDK_PATH || DEFAULT_PICO_SDK_PATH).trim();
    if (!fs.existsSync(path.join(picoSdkPath, 'pico_sdk_init.cmake'))) {
        return {
            error: new Error(`pico-sdk not installed at ${picoSdkPath}`),
            stdout: '',
            stderr: `Pico SDK not found at ${picoSdkPath}. Set PICO_SDK_PATH or rebuild compiler-worker.`,
        };
    }

    const { board: picoBoard, familyId } = resolvePicoBoard(fqbn);
    const hasCMake = validFiles.some((f) => path.basename(f.name) === 'CMakeLists.txt');

    // Write all user files cleanly into sketchDir, mapping .ino -> main.c/.cpp if needed.
    const sourceNames = [];
    for (const f of validFiles) {
        const cleanName = path.basename(f.name);
        const outName = cleanName.endsWith('.ino') ? `${path.basename(cleanName, '.ino')}.cpp` : cleanName;
        fs.writeFileSync(path.join(sketchDir, outName), f.content);
        if (/\.(c|cc|cpp|cxx|s|S)$/i.test(outName)) {
            sourceNames.push(outName);
        }
    }
    if (sourceNames.length === 0) {
        const mainName = 'main.c';
        const mainBody = (typeof code === 'string' && code.trim())
            ? code
            : '#include "pico/stdlib.h"\nint main() { stdio_init_all(); while (true) tight_loop_contents(); }\n';
        fs.writeFileSync(path.join(sketchDir, mainName), mainBody);
        sourceNames.push(mainName);
    }
    if (!hasCMake) {
        fs.writeFileSync(path.join(sketchDir, 'CMakeLists.txt'), buildDefaultCMakeLists(sourceNames, 'app'));
    }

    const env = { ...process.env, PICO_SDK_PATH: picoSdkPath };
    const cfgRes = await execAsync(
        'cmake',
        ['-S', sketchDir, '-B', buildDir, `-DPICO_SDK_PATH=${picoSdkPath}`, `-DPICO_BOARD=${picoBoard}`],
        { env, maxBuffer: 10 * 1024 * 1024 },
    );
    if (cfgRes.error) {
        return {
            error: cfgRes.error,
            stdout: cfgRes.stdout,
            stderr: cfgRes.stderr || cfgRes.error.message,
        };
    }

    const buildRes = await execAsync(
        'cmake',
        ['--build', buildDir, '--parallel', '4'],
        { env, maxBuffer: 10 * 1024 * 1024 },
    );
    const combinedOut = [cfgRes.stdout, buildRes.stdout].filter(Boolean).join('\n');
    const combinedErr = [cfgRes.stderr, buildRes.stderr].filter(Boolean).join('\n');
    if (buildRes.error) {
        return {
            error: buildRes.error,
            stdout: combinedOut,
            stderr: combinedErr || buildRes.error.message,
        };
    }

    // Ensure a .uf2 exists alongside .elf even if picotool wasn't present in the image.
    const buildFiles = fs.readdirSync(buildDir);
    const elfName = buildFiles.find((n) => n.endsWith('.elf'));
    const hasUf2 = buildFiles.some((n) => n.endsWith('.uf2'));
    if (elfName && !hasUf2) {
        const elfBytes = fs.readFileSync(path.join(buildDir, elfName));
        const uf2Bytes = encodeUf2FromElf(elfBytes, familyId);
        if (uf2Bytes) {
            const uf2Name = elfName.replace(/\.elf$/i, '.uf2');
            fs.writeFileSync(path.join(buildDir, uf2Name), uf2Bytes);
        }
    }

    return { error: null, stdout: combinedOut, stderr: combinedErr };
}

