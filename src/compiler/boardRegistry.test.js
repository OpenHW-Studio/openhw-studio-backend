import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveBoard, isSupportedFqbn } from './boardRegistry.js';

// STM32 FQBNs as emitted by the frontend board profiles
// (STMicroelectronics:stm32:<group>:pnum=<PNUM>). The nucleo_144 /
// :genf7 / :genu5 matcher tokens on the stm32f4 entry must cover the
// F7 + U5 families, whose pnums carry none of the f40x/f41x/f42x
// substrings (NUCLEO_F767ZI / GENERIC_U585AIIXQ regressed to HTTP 400
// "Unsupported board FQBN" before those tokens landed).
const STM32_FQBN_CASES = [
    // Nucleo-144 group ('nucleo_144')
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_F767ZI', 'stm32f4'],
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_F756ZG', 'stm32f4'],
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_F746ZG', 'stm32f4'],
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_F413ZH', 'stm32f4'],
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_U575ZI_Q', 'stm32f4'],
    ['STMicroelectronics:stm32:Nucleo_144:pnum=NUCLEO_F429ZI', 'stm32f4'],
    // GenF7 group (':genf7')
    ['STMicroelectronics:stm32:GenF7:pnum=GENERIC_F765IITX', 'stm32f4'],
    // GenU5 group (':genu5')
    ['STMicroelectronics:stm32:GenU5:pnum=GENERIC_U585AIIXQ', 'stm32f4'],
    ['STMicroelectronics:stm32:GenU5:pnum=GENERIC_U575AIIXQ', 'stm32f4'],
    // Pre-existing stm32f4 coverage (regression)
    ['STMicroelectronics:stm32:GenF4:pnum=GENERIC_F411CEUX', 'stm32f4'],
    ['STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F411CE', 'stm32f4'],
    ['STMicroelectronics:stm32:Disco:pnum=DISCO_F407VG', 'stm32f4'],
];

test('stm32 nucleo_144/genf7/genu5 FQBNs resolve to the stm32f4 entry', () => {
    for (const [fqbn, expectedId] of STM32_FQBN_CASES) {
        assert.equal(resolveBoard(fqbn)?.id, expectedId, fqbn);
        assert.equal(isSupportedFqbn(fqbn), true, fqbn);
    }
});

test('unrelated FQBNs still resolve to null', () => {
    assert.equal(resolveBoard('STMicroelectronics:stm32:GenF0:pnum=GENERIC_F042F6PX'), null);
    assert.equal(resolveBoard('example:unknown:board'), null);
    assert.equal(resolveBoard(''), null);
});
