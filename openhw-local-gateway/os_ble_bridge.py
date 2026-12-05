#!/usr/bin/env python3
"""
Cross-OS Built-in Bluetooth Bridge for OpenHW Local Gateway.
Uses OS-native BLE stacks (Linux BlueZ D-Bus, Windows WinRT, macOS CoreBluetooth)
without requiring raw HCI sockets or disabling OS Bluetooth:
  - Central (scan / gatt-read / gatt-write): bleak
  - Peripheral (advertise + GATT server):    bless
"""

import argparse
import asyncio
import json
import signal
import subprocess
import sys


def _has_module(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False


def _normalize_uuid(u: str) -> str:
    u = str(u or "").strip()
    if len(u) == 4:
        return f"0000{u.lower()}-0000-1000-8000-00805f9b34fb"
    return u


async def cmd_scan(timeout: float) -> dict:
    from bleak import BleakScanner

    discovered = await BleakScanner.discover(timeout=timeout, return_adv=True)
    devices = []
    for addr, (dev, adv) in discovered.items():
        uuids = list(getattr(adv, "service_uuids", None) or [])
        devices.append({
            "address": str(getattr(dev, "address", addr)),
            "name": str(getattr(dev, "name", None) or getattr(adv, "local_name", None) or "Unknown"),
            "rssi": int(getattr(adv, "rssi", -70) or -70),
            "serviceUuids": uuids,
        })
    devices.sort(key=lambda d: d["rssi"], reverse=True)
    return {"ok": True, "devices": devices}


async def cmd_read(address: str, char_uuid: str, timeout: float) -> dict:
    from bleak import BleakClient

    target_uuid = _normalize_uuid(char_uuid)
    async with BleakClient(address, timeout=timeout) as client:
        if target_uuid:
            raw = await client.read_gatt_char(target_uuid)
            return {
                "ok": True,
                "address": address,
                "charUuid": char_uuid,
                "hex": raw.hex(),
                "text": raw.decode("utf-8", errors="replace"),
            }
        services = []
        for svc in client.services:
            chars = []
            for ch in svc.characteristics:
                chars.append({
                    "uuid": str(ch.uuid),
                    "properties": list(ch.properties),
                })
            services.append({"uuid": str(svc.uuid), "characteristics": chars})
        return {"ok": True, "address": address, "services": services}


async def cmd_write(address: str, char_uuid: str, value_hex: str, timeout: float) -> dict:
    from bleak import BleakClient

    target_uuid = _normalize_uuid(char_uuid)
    payload = bytes.fromhex(value_hex)
    async with BleakClient(address, timeout=timeout) as client:
        await client.write_gatt_char(target_uuid, payload)
        return {"ok": True, "address": address, "charUuid": char_uuid, "bytes": len(payload)}


async def cmd_advertise(name: str, service_uuid: str, char_uuid: str, value_hex: str) -> None:
    from bless import BlessServer, GATTCharacteristicProperties, GATTAttributePermissions

    svc_uuid = _normalize_uuid(service_uuid or "181A")
    ch_uuid = _normalize_uuid(char_uuid or "2A6E")
    val_bytes = bytes.fromhex(value_hex) if value_hex else b"OpenHW"

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    server = BlessServer(name=name or "OpenHW-BLE", loop=loop)

    def read_request(characteristic, **kwargs):
        return characteristic.value

    def write_request(characteristic, value, **kwargs):
        characteristic.value = value
        print(f"[OS-BLE Advertise] Write to {characteristic.uuid}: {bytes(value).hex()}", flush=True)

    server.read_request_func = read_request
    server.write_request_func = write_request

    await server.add_new_service(svc_uuid)
    char_flags = (
        GATTCharacteristicProperties.read
        | GATTCharacteristicProperties.write
        | GATTCharacteristicProperties.notify
    )
    permissions = GATTAttributePermissions.readable | GATTAttributePermissions.writeable
    await server.add_new_characteristic(svc_uuid, ch_uuid, char_flags, bytearray(val_bytes), permissions)
    await server.start()
    if sys.platform.startswith("linux"):
        for cmd in (["bluetoothctl", "discoverable", "on"], ["bluetoothctl", "pairable", "on"]):
            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            except Exception:
                pass
    print(f"[OS-BLE Advertise] Advertising '{name}' (svc={svc_uuid}, char={ch_uuid})", flush=True)
    try:
        await stop_event.wait()
    finally:
        await server.stop()
        print("[OS-BLE Advertise] Stopped", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenHW OS Built-in BLE Bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("check")

    p_scan = sub.add_parser("scan")
    p_scan.add_argument("--timeout", type=float, default=4.0)

    p_read = sub.add_parser("read")
    p_read.add_argument("--address", required=True)
    p_read.add_argument("--char", default="")
    p_read.add_argument("--timeout", type=float, default=10.0)

    p_write = sub.add_parser("write")
    p_write.add_argument("--address", required=True)
    p_write.add_argument("--char", required=True)
    p_write.add_argument("--hex", required=True)
    p_write.add_argument("--timeout", type=float, default=10.0)

    p_adv = sub.add_parser("advertise")
    p_adv.add_argument("--name", default="OpenHW-BLE")
    p_adv.add_argument("--service", default="181A")
    p_adv.add_argument("--char", default="2A6E")
    p_adv.add_argument("--hex", default="32352E3443")

    args = parser.parse_args()

    if args.cmd == "check":
        print(json.dumps({
            "ok": True,
            "bleak": _has_module("bleak"),
            "bless": _has_module("bless"),
        }))
        return 0

    if args.cmd in ("scan", "read", "write") and not _has_module("bleak"):
        print(json.dumps({"ok": False, "error": "Python package 'bleak' is not installed (pip install bleak)"}))
        return 1

    if args.cmd == "advertise" and not _has_module("bless"):
        print(json.dumps({"ok": False, "error": "Python package 'bless' is not installed (pip install bless)"}))
        return 1

    try:
        if args.cmd == "scan":
            res = asyncio.run(cmd_scan(args.timeout))
            print(json.dumps(res))
            return 0
        if args.cmd == "read":
            res = asyncio.run(cmd_read(args.address, args.char, args.timeout))
            print(json.dumps(res))
            return 0
        if args.cmd == "write":
            res = asyncio.run(cmd_write(args.address, args.char, args.hex, args.timeout))
            print(json.dumps(res))
            return 0
        if args.cmd == "advertise":
            asyncio.run(cmd_advertise(args.name, args.service, args.char, args.hex))
            return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

