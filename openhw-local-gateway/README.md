# openhw-unified-gateway

ONE gateway binary for all three OpenHW emulator boards — ESP32, STM32F4,
Pico/RP2350 — with every feature of the three legacy trees merged:

| Feature | ESP32 tree | STM32 tree | Pico tree | Unified |
|---|---|---|---|---|
| L2 hub rooms + gVisor VN + DHCP + TCP forward | yes | yes | yes | yes |
| UDP forward (CoAP-style `:5683`) | yes | — | — | yes |
| ARP fast-reply for `.4.1` | yes | — | — | yes |
| Virtual Soft-AP stations (vsta) | yes | — | — | yes |
| Handcrafted IPv6 (`fd00::1` SLAAC/echo) | yes | — | — | yes (ESP32 realm) |
| ESP-NOW hub broadcast | yes | — | — | yes |
| NDP/ICMPv6 (`fe80::1`, `fd00:4::1` + RDNSS) | — | — | yes | yes (Pico realm) |
| NAT64/DNS64 (`64:ff9b::/96`) | — | — | yes | yes |
| TLS additive listener | — | yes | — | yes |
| VN `createConfig()` profile + NAT map | — | yes | — | yes |
| `globalVNMutex` discipline | — | yes | — | yes |
| `RESET` text control | — | yes | — | yes |
| BLE `/api/ble-gateway` (`:9544`) | yes | yes | yes | yes |
| Thread `/api/thread-gateway` | yes | yes | yes | yes |
| TAP bridge mode | yes | yes | yes | yes |

## Running it

One binary serves all three boards at once — start it a single time:

```bash
cd openhw-local-gateway
go build -o openhw-gw .     # or ./start-gateway.sh
./openhw-gw                 # CLI mode (listens on 127.0.0.1:5030; GATEWAY_PORT=5099 overrides)
./openhw-gw --gui           # Same single binary, opens Dashboard GUI at http://127.0.0.1:<port>/
```

### CLI & GUI Flags (Single Binary)
Both CLI and GUI live inside the same `openhw-gw` binary:

- `--gui` (or `GATEWAY_GUI=1`): opens the built-in web dashboard (`http://127.0.0.1:<port>/` or `/gui`) in your default browser to view status, toggle Wi-Fi `gVisor NAT` / `TAP Bridge`, start/stop managed Bumble, and tail BLE logs.
- `--ble-autospawn` (default `true`; set `BLE_AUTOSPAWN=0` or `--ble-autospawn=false` to disable): automatically spawns `virtual_ble_cli.py` on `:9544` when a board connects to `/api/ble-gateway` and no external Bumble controller is listening.
- `--bumble-transport` (or `BLE_BUMBLE_TRANSPORT`, default `tcp-server:127.0.0.1:9544`; e.g. `hci-socket:0` for a real Linux USB Bluetooth dongle).
- `GET /api/status` returns live gateway & Bumble JSON status (disabled/restricted in `GATEWAY_MODE=public`).

Point every board at the same URL (default port **5030**):

- ESP32 emulator: `ws://127.0.0.1:5030/api/network-gateway`
- STM32F4 (`cli.mjs`): `--gw-url ws://127.0.0.1:5030/api/network-gateway`
- Pico (`cli.js` / web): `--gateway ws://127.0.0.1:5030/api/network-gateway`

(`GATEWAY_PORT` overrides the port; `GATEWAY_MODE=public` keeps the legacy
meaning — per-room VN, public bind, no port forwards. TLS via `TLS_PORT` /
`TLS_CERT` / `TLS_KEY` or `--tls-port/--tls-cert/--tls-key`.)

## How the merge works

- Shared core (`room.go`, `hub.go`, `dhcp.go`, `bridge.go`,
  `ble_thread.go`): rooms, gVisor VN, L2 hub loop, DHCP + TCP/UDP
  forwards, TAP bridge, BLE/Thread gateways — byte-identical logic to the
  legacy trees.
- ESP32 extras (`vsta.go`, `ipv6.go`, hub hooks): virtual Soft-AP
  stations, handcrafted IPv6, ARP fast-reply, UDP-forward, ESP-NOW.
- Pico extras (`icmpv6.go`, `nat64.go` + tests): NDP/echo, NAT64/DNS64.
  IPv6 realms are disjoint by design: ESP32 serves `fd00::1` (+ EUI-64
  link-local), Pico serves `fe80::1` / `fd00:4::1` / WKP — `snoopIPv6`
  claims only ESP32-realm destinations, the rest falls to the Pico path.
- STM32 extras (`flags.go`, `main.go`, hub RESET): TLS listener,
  `createConfig()` VN profile, `globalVNMutex`, `RESET` control.

## Testing

```bash
go vet ./...     # clean
go test ./...    # Pico NAT64/ICMPv6 suite (13 tests) + build check
```

Board-level verification (needs each emulator repo + its firmware):
DHCP + `BOARD_IP` on all three boards in one shared room, ESP32 WiFi scan,
STM32 ethernet ping, Pico WiFi + `ping6`, CoAP via UDP forward, Soft-AP
station count, ESP-NOW A↔B.

## Legacy trees (deprecated)

The three per-board trees are frozen — do not extend them:

- `openhw-studio-gateway/` (this repo, ESP32 history, `:5085`)
- `stm32 F4/openhw-local-gateway/` (`:5070`)
- `rp2350/Pico-emu/openhw-studio-gateway/` (`:5090`)

All new gateway work lands here. The legacy binaries keep working (their
ports are unchanged), but every board also works against this unified
binary on `:5030`, and CI/docs point here.

## OS Built-in BLE Bridge (`os_ble_bridge.py`)

Allows scanning real nearby BLE devices and advertising as a real BLE GATT peripheral using the laptop/PC's **built-in Bluetooth chip** without taking down OS Bluetooth:

```bash
pip install bleak bless
```

- **GUI:** Gateway Dashboard (`http://127.0.0.1:5030/`) → **BLE** tab → **OS Built-in BLE Bridge** (`Scan Real BLE Devices`, `Start OS Advertise`, `Stop Advertise`).
- **Gateway CLI:**
  - `os-ble status`
  - `os-ble scan`
  - `os-ble adv [name] [svc] [char] [hex]`
  - `os-ble stop`
- **Standalone CLI:** `python3 os_ble_bridge.py scan --timeout 4` / `python3 os_ble_bridge.py advertise --name OpenHW-BLE --service 181A --char 2A6E --hex 32352E3443`

| OS | Scan / Connect (`bleak`) | Advertise (`bless`) | Raw HCI (`hci-socket:0` Bumble) |
|---|---|---|---|
| **Linux** (BlueZ D-Bus) | Yes (built-in chip) | Yes (auto-enables `discoverable` + `pairable`) | Yes (requires `bluetoothd` release or USB dongle) |
| **Windows 10/11** (WinRT) | Yes (built-in chip) | Yes (built-in chip) | USB dongle + WinUSB only |
| **macOS** (CoreBluetooth) | Yes (built-in chip) | Yes (built-in chip) | USB dongle + libusb only |

> **Note:** `os_ble_bridge.py` bridges your **host OS Bluetooth** (so phones/tablets/real BLE sensors can interact with the gateway GUI/CLI). Direct raw-HCI bridging into ESP32/Pico firmware sketches uses Bumble (`hci-socket:0` / `usb:0`) or Virtual BLE rooms (`/api/ble-gateway?sessionId=...`).
