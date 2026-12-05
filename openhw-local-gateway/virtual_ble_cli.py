#!/usr/bin/env python3
"""
virtual_ble_cli.py — Standalone Host CLI for creating one or more virtual BLE GATT devices.

Requires: pip install bumble
Examples:
  # Connect a single virtual BLE GATT peripheral to Bumble TCP controller (:9544)
  python3 virtual_ble_cli.py --name "TempSensor" --service 181A --char 2A6E --value "25.4C"

  # Multi-device virtual network from OpenHW browser-exported ble-network-*.json
  python3 virtual_ble_cli.py --transport tcp-server:127.0.0.1:9544 --config ble-network.json

  # Connect over a real Linux USB BLE adapter (hci0)
  python3 virtual_ble_cli.py --transport hci-socket:0 --name "OpenHW-Real-Bridge"
"""

import argparse
import asyncio
import json
import sys

from bumble.controller import Controller
from bumble.core import AdvertisingData
from bumble.device import Device
from bumble.gatt import Characteristic, Service
from bumble.hci import Address
from bumble.host import Host
from bumble.link import LocalLink
from bumble.transport import open_transport


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="OpenHW Host Virtual BLE GATT Device CLI")
    p.add_argument("--name", default="BLE-Sensor-1", help="Advertised BLE device name")
    p.add_argument("--mac", default="11:22:33:44:55:66", help="Static random/public BD_ADDR")
    p.add_argument("--service", default="181A", help="GATT Service UUID (16-bit or 128-bit)")
    p.add_argument("--char", default="2A6E", help="GATT Characteristic UUID (16-bit or 128-bit)")
    p.add_argument("--value", default="25.4C", help="Initial UTF-8 characteristic value")
    p.add_argument("--hex", default="", help="Initial hex value (overrides --value)")
    p.add_argument("--config", default="", help="Path to OpenHW ble-network JSON config for multi-device")
    p.add_argument(
        "--transport",
        default="tcp-client:127.0.0.1:9544",
        help="Bumble transport (e.g. tcp-client:127.0.0.1:9544, tcp-server:127.0.0.1:9544, hci-socket:0)",
    )
    return p.parse_args()


def _fmt_uuid(u) -> str:
    if isinstance(u, int):
        return f"{u:04X}"
    s = str(u or "2A6E").strip()
    if s.lower().startswith("0x"):
        s = s[2:]
    return s.upper()


def _build_services(dev_cfg: dict, fallback_gatt: list, default_service: str, default_char: str, default_bytes: bytes):
    rows = dev_cfg.get("gattDb")
    if not isinstance(rows, list) or len(rows) == 0:
        rows = fallback_gatt
    if not isinstance(rows, list) or len(rows) == 0:
        rows = [{"service": default_service, "uuid": default_char, "props": 0x1A, "value": default_bytes.hex()}]

    by_svc = {}
    chars_out = []
    for row in rows:
        svc_uuid = _fmt_uuid(row.get("service") or default_service)
        ch_uuid = _fmt_uuid(row.get("uuid") or default_char)
        val_raw = row.get("value", "")
        try:
            init_bytes = bytes.fromhex(str(val_raw)) if val_raw else default_bytes
        except ValueError:
            init_bytes = str(val_raw).encode("utf-8")
        cur = bytearray(init_bytes)
        props_raw = row.get("props", 0x0A)
        props = Characteristic.Properties.READ
        perms = Characteristic.READABLE
        if isinstance(props_raw, list):
            pstr = [str(x).lower() for x in props_raw]
            if any("write" in x or x == "w" for x in pstr):
                props |= Characteristic.Properties.WRITE
                perms |= Characteristic.WRITEABLE
            if any("notify" in x or x == "n" for x in pstr):
                props |= Characteristic.Properties.NOTIFY
        else:
            pnum = int(props_raw)
            if pnum & 0x0C:
                props |= Characteristic.Properties.WRITE
                perms |= Characteristic.WRITEABLE
            if pnum & 0x30:
                props |= Characteristic.Properties.NOTIFY

        ch = Characteristic(ch_uuid, props, perms, bytes(cur))

        def _make_handlers(buf, cuuid):
            def on_read(connection):
                print(f"[GATT READ {cuuid}] peer={connection.peer_address if connection else 'local'} -> {bytes(buf)!r}", flush=True)
                return bytes(buf)

            def on_write(connection, value: bytes):
                buf[:] = value
                print(f"[GATT WRITE {cuuid}] peer={connection.peer_address if connection else 'local'} <- {value!r} (hex={value.hex()})", flush=True)

            return on_read, on_write

        on_r, on_w = _make_handlers(cur, ch_uuid)
        ch.on("read", on_r)
        ch.on("write", on_w)
        by_svc.setdefault(svc_uuid, []).append(ch)
        chars_out.append((ch, cur))

    services = [Service(su, chs) for su, chs in by_svc.items()]
    return services, chars_out


async def _start_device_on_host(name: str, mac: str, services: list, hci_source, hci_sink) -> Device:
    device = Device(name=name, address=Address(mac), host=Host(controller_source=hci_source, controller_sink=hci_sink))
    for svc in services:
        device.add_service(svc)
    await device.power_on()
    adv_data = bytes(
        AdvertisingData(
            [
                (AdvertisingData.COMPLETE_LOCAL_NAME, name.encode("utf-8")),
                (AdvertisingData.FLAGS, bytes([0x06])),
            ]
        )
    )
    await device.start_advertising(advertising_data=adv_data, auto_restart=True)
    return device


async def run_device(args: argparse.Namespace) -> None:
    initial_bytes = bytes.fromhex(args.hex) if args.hex else args.value.encode("utf-8")

    devices_cfg = []
    fallback_gatt = []
    if args.config:
        with open(args.config, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if isinstance(cfg.get("bleVirtualDevices"), list):
            devices_cfg = cfg["bleVirtualDevices"]
        if isinstance(cfg.get("gattDb"), list):
            fallback_gatt = cfg["gattDb"]

    if not devices_cfg:
        devices_cfg = [{
            "name": args.name,
            "mac": args.mac,
            "gattDb": [{"service": args.service, "uuid": args.char, "props": 0x1A, "value": initial_bytes.hex()}],
        }]

    async with await open_transport(args.transport) as (hci_source, hci_sink):
        devices = []
        primary_char = None
        primary_buf = None

        if len(devices_cfg) > 1 and args.transport.startswith("tcp-server:"):
            link = LocalLink()
            Controller("openhw-gw", host_source=hci_source, host_sink=hci_sink, link=link)
            for idx, dcfg in enumerate(devices_cfg):
                name = str(dcfg.get("name") or f"BLE-Sensor-{idx + 1}")
                mac = str(dcfg.get("mac") or f"11:22:33:44:55:{idx + 1:02X}")
                svcs, chars_out = _build_services(dcfg, fallback_gatt, args.service, args.char, initial_bytes)
                ctrl = Controller(f"vdev-{idx}", link=link, public_address=Address(mac))
                dev = await _start_device_on_host(name, mac, svcs, ctrl, ctrl)
                devices.append((dev, name, mac, chars_out))
                print(f"[Virtual BLE] Advertising '{name}' ({mac}) with {len(chars_out)} char(s) on shared LocalLink", flush=True)
        else:
            dcfg = devices_cfg[0]
            name = str(dcfg.get("name") or args.name)
            mac = str(dcfg.get("mac") or args.mac)
            svcs, chars_out = _build_services(dcfg, fallback_gatt, args.service, args.char, initial_bytes)
            dev = await _start_device_on_host(name, mac, svcs, hci_source, hci_sink)
            devices.append((dev, name, mac, chars_out))
            print(
                f"[Virtual BLE] Advertising '{name}' ({mac}) on {args.transport} ({len(chars_out)} char(s))\n"
                f"  Commands: set <text> | sethex <hex> | status | quit",
                flush=True,
            )

        primary_dev, _, _, primary_chars = devices[0]
        if primary_chars:
            primary_char, primary_buf = primary_chars[0]

        loop = asyncio.get_running_loop()
        while True:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                await asyncio.sleep(0.2)
                continue
            cmd = line.strip()
            if cmd in ("quit", "exit"):
                break
            elif cmd == "status":
                total_conn = sum(len(d[0].connections) for d in devices)
                print(f"[Status] devices={len(devices)} connections={total_conn}", flush=True)
            elif cmd.startswith("sethex ") and primary_char is not None:
                try:
                    raw = bytes.fromhex(cmd[7:].strip())
                    primary_buf[:] = raw
                    primary_char.value = raw
                    await primary_dev.notify_subscribers(primary_char, raw)
                    print(f"[Notify] hex={raw.hex()}", flush=True)
                except Exception as exc:
                    print(f"[Error] {exc}", flush=True)
            elif cmd.startswith("set ") and primary_char is not None:
                raw = cmd[4:].encode("utf-8")
                primary_buf[:] = raw
                primary_char.value = raw
                await primary_dev.notify_subscribers(primary_char, raw)
                print(f"[Notify] value={raw!r}", flush=True)
            elif cmd:
                print("Commands: set <text> | sethex <hex> | status | quit", flush=True)


def main() -> None:
    args = parse_args()
    try:
        asyncio.run(run_device(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
